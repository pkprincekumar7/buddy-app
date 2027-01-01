"""The operator's account commands (docs/cognito-auth-plan.md 4.2, 4.9, 4.10, 6.6):
`users.invite`, `users.lock`, `users.unlock`, `users.delete`, `users.replay_deletions` and
`users.recover_pool`, run in a users task (ECS Exec) or the compose container.

The app has no admin routes (4.10): an operator acts on one account with one of these, in
the account's own region, with the task role's Cognito permissions. Each prints ids, never an
email (backend/CLAUDE.md, logging).
"""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from pymongo.errors import DuplicateKeyError

from common.events.store import Db, ensure_outbox, ensure_tombstones
from common.regions import locations_for_region
from users.app import deletion
from users.app.deletion import Deleter
from users.app.identity import (
    EMAIL_RE,
    AlreadyExists,
    Identity,
    IdentityError,
    InvalidInput,
    region_of,
)
from users.app.ledger import Ledger, LedgerUnavailable
from users.app.runtime import UsersSettings
from users.app.store import (
    ACCOUNTS,
    NOT_BEING_DELETED,
    ensure_accounts,
    ensure_users,
    new_account,
)


class CommandError(Exception):
    """What the operator is told, as `users.<command>: <message>`, with exit status 1."""


# Where Cognito mustn't email the users a recovery invites: SES is in its sandbox there (6.6).
SUPPRESSED_ENVS = frozenset({"local", "dev", "sbx"})


@dataclass
class Context:
    db: Db
    identity: Identity
    # The locations this region serves; None locally, where one stack serves them all.
    served: list[str] | None
    # For the deletion commands (users.app.deletion); None in tests that don't reach them.
    deleter: Deleter | None = None
    app_env: str = "local"


def _deleter(context: Context) -> Deleter:
    if context.deleter is None:
        raise CommandError("account deletion isn't configured here")
    return context.deleter


def _check_location(context: Context, location: str) -> None:
    if not context.identity.has(location):
        raise CommandError(f"no user pool for location {location!r} (USER_POOL_IDS)")
    if context.served is not None and location not in context.served:
        raise CommandError(f"location {location!r} isn't served from this region")


async def invite(context: Context, location: str, email: str, *, suppress: bool) -> str:
    """Make the account record, then the Cognito user (4.2); returns the account's uid.

    The record comes first, so a Cognito user never exists without one (GET /me would refuse
    it, 403 `account_not_linked`). An invitation that stopped part-way (the record has no
    username yet) is finished by running the same command again.
    """
    _check_location(context, location)
    email = email.strip().lower()
    if not EMAIL_RE.fullmatch(email):
        raise CommandError("not an email address")
    accounts = context.db[ACCOUNTS]
    existing = await accounts.find_one({"location": location, "email": email})
    if existing is not None and existing.get("deletion"):
        # Finishing it would make a user the deletion then removes: invite again once it's done.
        raise CommandError("the account with this email is being deleted: try again once it's gone")
    if existing is not None and existing.get("username"):
        raise CommandError("an account in this location already has this email")
    found = await context.identity.find_user(location, email)
    if existing is not None:
        uid = str(existing["_id"])
        if found is not None and found.uid != uid:
            raise CommandError("a user in this location's pool has this email and another uid")
    else:
        if found is not None:
            raise CommandError("a user in this location's pool already has this email")
        uid = str(uuid.uuid4())
        try:
            await accounts.insert_one(new_account(uid, location, email, datetime.now(UTC)))
        except DuplicateKeyError:
            raise CommandError("an account in this location already has this email") from None
    username = (
        found.username
        if found is not None
        else await _create(context, location, email, uid, suppress)
    )
    await _save_username(context, location, uid, username)
    return uid


async def seed(context: Context, location: str, email: str, password: str) -> str:
    """A signed-in-ready test user on the local stack (6.3): users.invite's steps with no
    email, then a permanent password, so the dev-only sign-in form (mode 1, Moto's pools) or
    managed login (mode 2, the `local` identity environment's pools) takes it at once.
    Seeding an email again keeps its account and sets the new password, making the Cognito
    user again (same uid) if Moto has lost it in a restart. Local only (APP_ENV=local): no
    deployed environment's pool gets a password set this way."""
    if context.app_env != "local":
        raise CommandError("seeding is for the local stack only (APP_ENV=local)")
    _check_location(context, location)
    email = email.strip().lower()
    existing = await context.db[ACCOUNTS].find_one({"location": location, "email": email})
    if existing is not None and existing.get("username"):
        uid = str(existing["_id"])
        if "deletion" in existing:
            raise CommandError("this account is being deleted")
        found = await context.identity.find_user(location, email)
        if found is not None and found.uid != uid:
            raise CommandError("a user in this location's pool has this email and another uid")
        if found is not None:
            username = found.username
        else:
            onboarded = existing.get("onboarded_at") is not None
            username = await context.identity.create_user(
                location, email, uid, suppress=True, onboarded=onboarded
            )
            if existing.get("locked"):  # as recover_pool does: a lock outlives the pool
                await context.identity.disable(location, username)
            await _save_username(context, location, uid, username, replace=True)
    else:
        uid = await invite(context, location, email, suppress=True)
        account = await _account(context, location, uid)
        username = str(account["username"])
    await context.identity.set_password(location, username, password)
    return uid


async def _create(context: Context, location: str, email: str, uid: str, suppress: bool) -> str:
    try:
        return await context.identity.create_user(location, email, uid, suppress=suppress)
    except (AlreadyExists, InvalidInput):
        # Cognito refused it: nothing was made there, so the record goes too.
        await context.db[ACCOUNTS].delete_one({"_id": uid, "location": location, "username": None})
        raise
    except IdentityError as exc:
        # No answer: the user may exist. The record stays, so a re-run can finish it.
        raise CommandError(
            f"Cognito didn't answer ({type(exc).__name__}): run the same users.invite again "
            "to finish it"
        ) from None


async def _save_username(
    context: Context, location: str, uid: str, username: str, *, replace: bool = False
) -> None:
    """Record the account's Cognito username: only where none is (an invitation), or in
    place of the lost pool's (`replace`, a recovery)."""
    selector: dict[str, Any] = {"_id": uid, "location": location, **NOT_BEING_DELETED}
    if not replace:
        selector["username"] = None
    await context.db[ACCOUNTS].update_one(
        selector, {"$set": {"username": username}, "$inc": {"version": 1}}
    )


async def _account(context: Context, location: str, uid: str) -> dict[str, Any]:
    _check_location(context, location)
    account = await context.db[ACCOUNTS].find_one({"_id": uid, "location": location})
    if account is None:
        raise CommandError(f"no account {uid} in location {location!r}")
    if account.get("deletion"):
        # Its Cognito user is disabled and goes when the deletion finishes; unlocking it
        # would let the user sign in meanwhile.
        raise CommandError(f"account {uid} is being deleted")
    if not account.get("username"):
        # Cognito made the user but the username wasn't saved: find it by email.
        found = await context.identity.find_user(location, account["email"])
        if found is None or found.uid != uid:
            raise CommandError(f"account {uid} has no Cognito user: run users.invite again")
        await _save_username(context, location, uid, found.username)
        account["username"] = found.username
    return account


async def lock(context: Context, location: str, uid: str) -> None:
    """Disable the user and revoke every refresh token (4.10); safe to repeat."""
    account = await _account(context, location, uid)
    await context.identity.disable(location, account["username"])
    await context.identity.sign_out_user_everywhere(location, account["username"])
    await _set_locked(context, location, uid, True)


async def unlock(context: Context, location: str, uid: str) -> None:
    account = await _account(context, location, uid)
    await context.identity.enable(location, account["username"])
    await _set_locked(context, location, uid, False)


async def _set_locked(context: Context, location: str, uid: str, locked: bool) -> None:
    await context.db[ACCOUNTS].update_one(
        {"_id": uid, "location": location, "locked": not locked, **NOT_BEING_DELETED},
        {"$set": {"locked": locked}, "$inc": {"version": 1}},
    )


# ── deletion and recovery (4.9, 6.6) ───────────────────────────────────────────


async def delete(context: Context, location: str, uid: str) -> str:
    """Start the account's deletion (4.9), as `DELETE /users/me` does; safe to repeat. An
    invitation never used is deleted the same way: its services confirm at once."""
    _check_location(context, location)
    account = await context.db[ACCOUNTS].find_one({"_id": uid, "location": location})
    if account is None:
        raise CommandError(f"no account {uid} in location {location!r}")
    if account.get("deletion"):
        return f"already being deleted uid={uid} location={location}"
    try:
        await deletion.start(_deleter(context), account)
    except deletion.DeletionUnavailable as exc:
        raise CommandError(f"the deletion ledger couldn't be written ({exc}): try again") from None
    return f"deletion started uid={uid} location={location}"


async def replay_deletions(context: Context, location: str) -> str:
    """After an Atlas restore (4.9): start again the deletion of every account the ledger
    holds that the restore brought back, whether the restored record shows it as not yet
    deleted or as being deleted (its confirmations may predate data the restore brought back
    elsewhere). Run it before anything else serves the location."""
    _check_location(context, location)
    deleter = _deleter(context)
    region = region_of(context.identity.pool_id(location))
    if deleter.ledger is None or not deleter.ledger.has(region):
        raise CommandError(f"no deletion ledger bucket for {region} (DELETION_LEDGER_BUCKETS)")
    try:
        uids = await deleter.ledger.uids(region, location)
    except LedgerUnavailable as exc:
        raise CommandError(f"the deletion ledger couldn't be read ({exc})") from None
    replayed = restarted = gone = 0
    for uid in uids:
        account = await context.db[ACCOUNTS].find_one({"_id": uid, "location": location})
        if account is None:
            gone += 1
        elif account.get("deletion"):
            await deletion.restart(deleter, account)
            restarted += 1
        else:
            # The ledger already has its entry; the Cognito user is gone or disabled anyway.
            await deletion.start(deleter, account, ledger=False)
            replayed += 1
    return f"replayed={replayed} restarted={restarted} already_gone={gone} location={location}"


async def recover_pool(context: Context, location: str, *, per_second: float) -> str:
    """Rebuild a lost pool from the account records (6.6): every account not being deleted
    gets a Cognito user again, with its own `custom:uid`, `custom:onboarded` if it had done
    the first-run step, and disabled if it was locked. Safe to re-run: a user already there
    with the account's uid is kept."""
    _check_location(context, location)
    suppress = context.app_env in SUPPRESSED_ENVS
    created = kept = 0
    conflicts: list[str] = []
    accounts = context.db[ACCOUNTS].find({"location": location, "deletion": {"$exists": False}})
    async for account in accounts:
        uid = account["_id"]
        found = await context.identity.find_user(location, account["email"])
        if found is not None and found.uid != uid:
            conflicts.append(uid)
            continue
        if found is not None:
            username = found.username
            kept += 1
        else:
            username = await context.identity.create_user(
                location, account["email"], uid,
                suppress=suppress, onboarded=account.get("onboarded_at") is not None,
            )  # fmt: skip
            created += 1
        if account.get("locked"):
            await context.identity.disable(location, username)
        await _save_username(context, location, uid, username, replace=True)
        # Within Cognito's AdminCreateUser and SES's sending rates.
        await asyncio.sleep(1 / per_second)
    summary = f"created={created} kept={kept} location={location}"
    if conflicts:
        summary += f" conflicts={','.join(conflicts)} (a pool user with the email has another uid)"
    return summary


def run(
    name: str,
    action: Callable[[Context], Awaitable[str]],
    environ: Mapping[str, str],
) -> int:
    """Build the context from the service's own settings, run `action`, print its result."""
    if not environ.get("MONGODB_URI"):
        print(f"users.{name}: set MONGODB_URI (run it in a users task or container)")
        return 1
    settings = UsersSettings.model_validate(dict(environ))

    async def go() -> str:
        client = settings.mongo_client()
        try:
            db = client[settings.mongodb_db_name]
            # What a deletion writes: the profile, the account, the outbox and tombstones.
            for ensure in (ensure_users, ensure_accounts, ensure_outbox, ensure_tombstones):
                await ensure(db)
            served = (
                None
                if settings.app_env == "local"
                else locations_for_region(settings.aws_region, settings.app_env)
            )
            identity = Identity(settings.user_pool_ids, endpoint_url=settings.identity_endpoint)
            deleter = Deleter(
                client=client,
                db=db,
                identity=identity,
                ledger=Ledger(
                    settings.deletion_ledger_buckets, endpoint_url=settings.identity_endpoint
                ),
                participants=settings.participants,
                region=settings.aws_region,
            )
            return await action(Context(db, identity, served, deleter, settings.app_env))
        finally:
            await client.close()

    try:
        print(f"users.{name}: {asyncio.run(go())}")
    except CommandError as exc:
        print(f"users.{name}: {exc}")
        return 1
    except IdentityError as exc:
        print(f"users.{name}: Cognito refused ({type(exc).__name__}: {exc})")
        return 1
    return 0
