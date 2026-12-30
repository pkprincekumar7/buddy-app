"""Account deletion (docs/cognito-auth-plan.md 4.9), run by users for `DELETE /users/me`,
`python -m users.delete` and `users.replay_deletions`.

**Start** (`start`):
1. the ledger entry (users.app.ledger), outside MongoDB, so a restored backup can't bring
   the account back. Nothing has started if it fails, so the request can be repeated;
2. one transaction in the user's zone: the account's `deletion` record (who must confirm)
   and the `user.deletion_requested` outbox row. From here the deletion has started;
3. Cognito: `AdminDisableUser` and `AdminUserGlobalSignOut`, so no new sign-in and no
   refresh. Access tokens already issued last up to 5 minutes, and every service refuses
   their writes once it has written the user's tombstone. Done after the commit, so a
   Cognito failure can't leave a disabled user whose deletion never started (they couldn't
   sign in to ask again); the worker's sweep retries it.

**Confirmations** (`confirm`, the worker): each `user.data_deleted` adds the service it came
from **as its topic says** (`ReceivedEvent.source_service`), never anything in its payload,
so one service can't confirm for another.

**Finish** (`finish`), once every expected service has confirmed: `AdminDeleteUser` first
(skipped if the user or the pool is gone), then one transaction: the profile, the user's
rows in the outbox, a `user:` tombstone and the account record. A finish that stopped
part-way still has the record, so the worker's sweep runs it again.

**Sweep** (`sweep`, the worker, every 10 minutes): retries step 3 and a finish that stopped,
and logs `users.deletion.stuck` for a deletion older than 24 hours that a service hasn't
confirmed (a CloudWatch log metric filter alarms on it).

Ids only in the logs: never the email.
"""

from __future__ import annotations

import contextlib
import logging
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from pymongo import ReturnDocument
from pymongo.asynchronous.client_session import AsyncClientSession

from common.events import (
    Event,
    ReceivedEvent,
    add_to_outbox,
    delete_user_events,
    tombstone_key,
    write_tombstone,
)
from common.events.store import Db
from common.telemetry import current_traceparent
from users.app.identity import Identity, IdentityError, UserGone, region_of
from users.app.ledger import Ledger, LedgerUnavailable
from users.app.runtime import SERVICE, Runtime
from users.app.store import ACCOUNTS, USERS

STUCK_AFTER = timedelta(hours=24)

_logger = logging.getLogger(__name__)


class DeletionUnavailable(Exception):
    """The ledger couldn't be written: nothing has started, try again."""


@dataclass
class Deleter:
    """What a deletion needs, from the service's runtime or a command's settings."""

    client: Any  # the MongoClient, for transactions
    db: Db
    identity: Identity | None
    ledger: Ledger | None
    participants: Sequence[str]
    region: str  # this task's AWS region, on each event

    @classmethod
    def from_runtime(cls, runtime: Runtime) -> Deleter:
        return cls(
            client=runtime.client,
            db=runtime.db,
            identity=runtime.identity,
            ledger=runtime.ledger,
            participants=runtime.settings.participants,
            region=runtime.settings.aws_region,
        )

    def _pool_region(self, location: str) -> str | None:
        if self.identity is None or not self.identity.has(location):
            return None
        return region_of(self.identity.pool_id(location))


def _key(account: dict[str, Any]) -> dict[str, Any]:
    return {"_id": account["_id"], "location": account["location"]}


async def start(
    deleter: Deleter, account: dict[str, Any], *, ledger: bool = True
) -> dict[str, Any]:
    """Steps 1–3 for the account; returns it as updated. Safe to repeat: an account whose
    deletion has started is returned as it is. `ledger=False` for a replay, whose entry is
    already in the ledger."""
    if account.get("deletion"):
        return account
    uid, location = account["_id"], account["location"]
    now = datetime.now(UTC)
    if ledger:
        region = deleter._pool_region(location)
        if region is None or deleter.ledger is None:
            raise DeletionUnavailable(f"no user pool or ledger for location {location!r}")
        try:
            await deleter.ledger.record(region, location, uid, now)
        except LedgerUnavailable as exc:
            raise DeletionUnavailable(str(exc)) from exc
    result: dict[str, Any] = {}

    async def write(session: AsyncClientSession) -> None:
        updated = await deleter.db[ACCOUNTS].find_one_and_update(
            {**_key(account), "deletion": {"$exists": False}},
            {
                "$set": {
                    "deletion": {
                        "requested_at": now,
                        "expected": list(deleter.participants),
                        "confirmed": [],
                        "cognito_disabled": False,
                    }
                },
                "$inc": {"version": 1},
            },
            return_document=ReturnDocument.AFTER,
            session=session,
        )
        if updated is None:  # another request started it first
            result["account"] = await deleter.db[ACCOUNTS].find_one(_key(account), session=session)
            return
        event = Event.new(
            "user.deletion_requested",
            producer=SERVICE,
            aggregate_id=uid,
            location=location,
            # What every service's tombstone of this user records (7.4).
            version=updated["version"],
            region=deleter.region,
            traceparent=current_traceparent(),
        )
        await add_to_outbox(deleter.db, event, session)
        result["account"] = updated
        result["started"] = True

    async with deleter.client.start_session() as session:
        await session.with_transaction(write)
    updated = result["account"]
    if result.get("started"):
        _logger.info("user.deletion_requested id=%s location=%s", uid, location)
        try:
            updated = await disable(deleter, updated)
        except IdentityError as exc:
            # Started all the same: the sweep retries it.
            _logger.warning(
                "deletion: cognito disable failed id=%s", uid,
                extra={"error_type": type(exc).__name__},
            )  # fmt: skip
    return dict(updated) if updated is not None else account


async def _cognito_user(deleter: Deleter, account: dict[str, Any]) -> tuple[Identity, str] | None:
    """The pool and the account's Cognito username (or the pool user found by email with its
    uid); None when there's no such user (never invited, already deleted, or no pool)."""
    identity = deleter.identity
    if identity is None or not identity.has(account["location"]):
        return None
    if account.get("username"):
        return identity, str(account["username"])
    found = await identity.find_user(account["location"], account["email"])
    if found is None or found.uid != account["_id"]:
        return None
    return identity, found.username


async def disable(deleter: Deleter, account: dict[str, Any]) -> dict[str, Any]:
    """Step 3: no new sign-in, every refresh token revoked. Safe to repeat."""
    if user := await _cognito_user(deleter, account):
        identity, username = user
        try:
            await identity.disable(account["location"], username)
            await identity.sign_out_user_everywhere(account["location"], username)
        except UserGone:
            pass
    updated = await deleter.db[ACCOUNTS].find_one_and_update(
        {**_key(account), "deletion": {"$exists": True}},
        {"$set": {"deletion.cognito_disabled": True}},
        return_document=ReturnDocument.AFTER,
    )
    return dict(updated) if updated is not None else account


async def confirm(deleter: Deleter, received: ReceivedEvent) -> bool:
    """Record one `user.data_deleted`; finish when every expected service has. True if this
    confirmation finished the deletion."""
    uid, location = received.event.aggregate_id, received.event.location
    source = received.source_service
    account = await deleter.db[ACCOUNTS].find_one_and_update(
        {"_id": uid, "location": location, "deletion": {"$exists": True}},
        {"$addToSet": {"deletion.confirmed": source}},
        return_document=ReturnDocument.AFTER,
    )
    if account is None:
        # A redelivery after the deletion finished, or a confirmation for nothing here.
        _logger.info("user.data_deleted.late id=%s from=%s", uid, source)
        return False
    _logger.info("user.data_deleted id=%s from=%s", uid, source)
    if not _all_confirmed(account):
        return False
    try:
        await finish(deleter, account)
    except IdentityError as exc:
        # The confirmation is recorded; the sweep finishes it once Cognito answers. Raising
        # would only retry the message into the DLQ.
        _logger.warning(
            "deletion: cognito delete failed id=%s", uid,
            extra={"error_type": type(exc).__name__},
        )  # fmt: skip
        return False
    return True


def _all_confirmed(account: dict[str, Any]) -> bool:
    deletion = account["deletion"]
    return set(deletion["expected"]) <= set(deletion["confirmed"])


async def finish(deleter: Deleter, account: dict[str, Any]) -> None:
    """The Cognito user, then users' own records, last (4.9). Safe to repeat."""
    uid, location = account["_id"], account["location"]
    if user := await _cognito_user(deleter, account):
        identity, username = user
        with contextlib.suppress(UserGone):
            await identity.delete_user(location, username)

    async def write(session: AsyncClientSession) -> None:
        await deleter.db[USERS].delete_one({"_id": uid, "location": location}, session=session)
        await write_tombstone(
            deleter.db,
            tombstone_key("user", uid),
            location=location,
            version=account["version"],
            session=session,
        )
        await delete_user_events(deleter.db, location=location, user_id=uid, session=session)
        await deleter.db[ACCOUNTS].delete_one({"_id": uid, "location": location}, session=session)

    async with deleter.client.start_session() as session:
        await session.with_transaction(write)
    _logger.info("user.deleted id=%s location=%s", uid, location)


async def sweep(deleter: Deleter, locations: list[str] | None) -> int:
    """Each open deletion of this region's locations: retry the Cognito step and a finish
    that stopped, and log the ones stuck for 24 hours. Returns how many are stuck."""
    selector: dict[str, Any] = {"deletion": {"$exists": True}}
    if locations is not None:
        selector["location"] = {"$in": locations}
    stuck = 0
    cutoff = datetime.now(UTC) - STUCK_AFTER
    async for account in deleter.db[ACCOUNTS].find(selector):
        try:
            if not account["deletion"]["cognito_disabled"]:
                account = await disable(deleter, account)
            if _all_confirmed(account):
                await finish(deleter, account)
                continue
        except IdentityError as exc:
            _logger.warning(
                "deletion: cognito step failed id=%s", account["_id"],
                extra={"error_type": type(exc).__name__},
            )  # fmt: skip
        except Exception:
            # One account's failure (a transaction that keeps conflicting, say) mustn't stop
            # the sweep reaching the others; it's retried on the next one.
            _logger.exception("deletion: sweep step failed id=%s", account["_id"])
        if account["deletion"]["requested_at"] < cutoff:
            stuck += 1
            missing = sorted(
                set(account["deletion"]["expected"]) - set(account["deletion"]["confirmed"])
            )
            _logger.error(
                "users.deletion.stuck id=%s since=%s waiting_for=%s",
                account["_id"],
                account["deletion"]["requested_at"].isoformat(),
                ",".join(missing) or "cognito",
            )
    return stuck
