"""What the children worker does to children (docs/backend-design.md, 10.2, 10.3, 12.4).

**Progress flags (12.4).** Each circle's completion event sets its flag:
`onboarding.conversation_completed` → `conversation`, `discover.completed` → `discover`,
`grow.completed` → `grow`, `transform.completed` → `transform`, `release.completed` →
`release`. **No order check**: events aren't ordered, so `grow.completed` may arrive before
`discover.completed`, and rejecting it would lose it; the circles enforce the order
themselves. A flag is one-way, so a duplicate changes nothing, and only a real change
bumps `version` and publishes one `child.changed` snapshot (7.4).

**The purge (10.2).** A child soft-deleted more than 30 days ago is removed for good: its
avatar objects first (S3 isn't transactional, and deleting again is harmless), then, in
one transaction, the document, a `child:` tombstone and `child.deleted`, all at the child's
**final version** (its last write's + 1), so every circle drops it and nothing can bring it
back.

**Account deletion (10.3).** `user.deletion_requested` deletes every child of the user at
once, without the 30 days: their avatars, then in one transaction the documents, a `child:`
tombstone each, a `user:` tombstone and `user.data_deleted`. It always confirms, even with no
children; a duplicate deletes nothing and confirms again, which users ignores. The circles
hear `user.deletion_requested` themselves, so no `child.deleted` is sent per child.
"""

from __future__ import annotations

import logging
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any

from pymongo import ASCENDING, ReturnDocument
from pymongo.asynchronous.client_session import AsyncClientSession

from children.app import kids, withdrawals
from children.app.intros import CHILD_INTROS
from children.app.kids import KID_ACTIVITY
from children.app.reports import AI_REPORTS
from children.app.runtime import SERVICE, Runtime
from children.app.store import CHILDREN, snapshot
from common import upload_tracking
from common.events import (
    Event,
    ReceivedEvent,
    add_to_outbox,
    delete_child_events,
    delete_user_events,
    is_tombstoned,
    tombstone_key,
    write_guards,
    write_tombstone,
)
from common.telemetry import current_traceparent

# Which flag each completion event sets (12.4). `connect` is set by the visit route
# (main.connect_visit) until a connect service exists.
FLAG_FOR_EVENT: dict[str, str] = {
    "onboarding.conversation_completed": "conversation",
    "discover.completed": "discover",
    "grow.completed": "grow",
    "transform.completed": "transform",
    "release.completed": "release",
}
PURGE_AFTER = timedelta(days=30)
PURGE_BATCH = 100
# A child whose purge failed is skipped this long (purge); the worker's rounds are an hour apart.
PURGE_RETRY_AFTER = timedelta(minutes=30)

_logger = logging.getLogger(__name__)


def _event(
    runtime: Runtime, event_type: str, doc: Mapping[str, Any], version: int, payload: dict[str, Any]
) -> Event:
    return Event.new(
        event_type,
        producer=SERVICE,
        aggregate_id=doc["_id"],
        location=doc["location"],
        version=version,
        region=runtime.settings.aws_region,
        payload=payload,
        traceparent=current_traceparent(),
    )


async def _transaction(runtime: Runtime, write: Any) -> None:
    async with runtime.client.start_session() as session:
        await session.with_transaction(write)


# ── progress flags ─────────────────────────────────────────────────────────────


async def set_progress(runtime: Runtime, received: ReceivedEvent) -> bool:
    """Set the event's flag on its child; publish a snapshot only if it changed it."""
    flag = FLAG_FOR_EVENT[received.event_type]
    child_id, location = received.event.aggregate_id, received.event.location
    changed: dict[str, bool] = {"value": False}

    async def write(session: AsyncClientSession) -> None:
        updated = await runtime.db[CHILDREN].find_one_and_update(
            {"_id": child_id, "location": location, f"progress.{flag}": {"$ne": True}},
            {
                "$set": {f"progress.{flag}": True, "updated_at": datetime.now(UTC)},
                "$inc": {"version": 1},
            },
            return_document=ReturnDocument.AFTER,
            session=session,
        )
        changed["value"] = updated is not None
        if updated is not None:
            await add_to_outbox(
                runtime.db,
                _event(runtime, "child.changed", updated, updated["version"], snapshot(updated)),
                session,
            )

    # Already set, or a child that's gone (purged, or never here): nothing to do.
    await _transaction(runtime, write)
    return changed["value"]


# ── child view, from grow and transform ───────────────────────────────────────

# What a child-view event from another service counts as here: Grow done once a world is
# played (grow.world_played), Transform done and the quest's star once one is logged
# (transform.quest_logged). The run and the log are kept by grow and transform, which publish
# these in the same transaction, so the child's progress can't disagree with them.
CHILD_VIEW_EVENTS: dict[str, kids.Circle] = {
    "grow.world_played": "grow",
    "transform.quest_logged": "transform",
}


async def record_child_view(runtime: Runtime, received: ReceivedEvent) -> bool:
    """Apply a child-view event to the child's activity; True if it changed it.

    Safe to run twice: the world joins a set and the quest's star is an award given once. It
    changes nothing for a child that's gone (deleted or purged). It's applied whether or not
    the event's circle is open in child view yet: grow and transform already accepted the
    run or log, and events from their two topics arrive in any order, so a quest can land
    before the world that opens Transform; dropping it would lose the quest's star for good."""
    circle = CHILD_VIEW_EVENTS[received.event_type]
    child_id, location = received.event.aggregate_id, received.event.location
    payload = received.event.payload
    changed: dict[str, bool] = {"value": False}

    async def write(session: AsyncClientSession) -> None:
        db = runtime.db
        child = await db[CHILDREN].find_one(
            {"_id": child_id, "location": location, "is_deleted": False}, session=session
        )
        if child is None:
            return
        # As the kids events do: behind the account's and the child's guards, so a deletion
        # in flight and this write conflict and one runs again.
        stones = [tombstone_key("user", child["user_id"]), tombstone_key("child", child_id)]
        await write_guards(db, stones, location=location, session=session)
        if await is_tombstoned(db, stones, session, location=location):
            return
        now = datetime.now(UTC)
        await kids.ensure_doc(db, child, now, session)
        if circle == "grow":
            result = await db[KID_ACTIVITY].update_one(
                # Not again for a world already there: a redelivery changes nothing.
                {"_id": child_id, "location": location, "worlds_done": {"$ne": payload["world"]}},
                {
                    "$addToSet": {"worlds_done": payload["world"]},
                    "$set": {"updated_at": now},
                    "$inc": {"version": 1},
                },
                session=session,
            )
            changed["value"] = result.modified_count == 1
        else:
            key = f"quest:{payload['interest']}:{payload['quest']}"
            changed["value"] = await kids.give_award(db, child, key, now, session=session)

    await _transaction(runtime, write)
    return changed["value"]


# ── the purge ──────────────────────────────────────────────────────────────────


async def _delete_avatars(runtime: Runtime, docs: Sequence[Mapping[str, Any]]) -> None:
    if runtime.uploads is None:
        return
    for doc in docs:
        await runtime.uploads.delete_child(doc["location"], doc["_id"], "avatar")


async def _forget_child(
    runtime: Runtime, doc: Mapping[str, Any], session: AsyncClientSession
) -> None:
    """In the transaction that removed the child document: everything else of the child's, its
    tombstone and `child.deleted`, which every circle deletes that child's data on."""
    final = doc["version"] + 1
    await upload_tracking.forget_children(
        runtime.db, [doc["_id"]], location=doc["location"], session=session
    )
    # What the child did in child view goes with them (docs/child-view-build-plan.md, 2.1).
    await runtime.db[KID_ACTIVITY].delete_one(
        {"_id": doc["_id"], "location": doc["location"]}, session=session
    )
    # And which of their intros have played (children/app/intros.py).
    await runtime.db[CHILD_INTROS].delete_one(
        {"_id": doc["_id"], "location": doc["location"]}, session=session
    )
    # And the parent's reports of their AI content (children/app/reports.py).
    await runtime.db[AI_REPORTS].delete_many(
        {"child_id": doc["_id"], "location": doc["location"]}, session=session
    )
    # Its earlier snapshots (names, progress) go with it; child.deleted stays.
    await delete_child_events(
        runtime.db, location=doc["location"], child_id=doc["_id"], session=session
    )
    await write_tombstone(
        runtime.db, tombstone_key("child", doc["_id"]), location=doc["location"],
        version=final, session=session,
    )  # fmt: skip
    await add_to_outbox(
        runtime.db,
        _event(runtime, "child.deleted", doc, final, {"user_id": doc["user_id"]}),
        session,
    )


async def purge_one(runtime: Runtime, doc: Mapping[str, Any]) -> bool:
    """Remove one soft-deleted child for good; False if it changed since it was read."""
    await _delete_avatars(runtime, [doc])
    done = {"purged": False}

    async def write(session: AsyncClientSession) -> None:
        removed = await runtime.db[CHILDREN].delete_one(
            # Exactly as read: a child restored meanwhile isn't purged.
            {
                "_id": doc["_id"],
                "location": doc["location"],
                "version": doc["version"],
                "is_deleted": True,
            },
            session=session,
        )
        done["purged"] = removed.deleted_count == 1
        if done["purged"]:
            await _forget_child(runtime, doc, session)

    await _transaction(runtime, write)
    if done["purged"]:
        _logger.info("children.purged id=%s location=%s", doc["_id"], doc["location"])
    return done["purged"]


async def purge(runtime: Runtime, locations: list[str] | None) -> int:
    """Remove one batch of children deleted more than 30 days ago; returns how many.

    Oldest first. A child that fails (S3 kept some of its photos: DeleteFailed, or anything
    else) is logged and left for later; the others in the batch still go. It's then skipped
    for PURGE_RETRY_AFTER, shorter than the worker's hour between rounds: the rest of this
    round's batches move past it, and the next round tries it again. Without that, enough
    children failing for good would fill every oldest-first batch and starve the rest."""
    now = datetime.now(UTC)
    retry_at = runtime.purge_retry_at
    for child_id in [cid for cid, when in retry_at.items() if when <= now]:
        del retry_at[child_id]
    selector: dict[str, Any] = {
        "is_deleted": True,
        "deleted_at": {"$lt": now - PURGE_AFTER},
    }
    if retry_at:
        selector["_id"] = {"$nin": list(retry_at)}
    if locations is not None:
        selector["location"] = {"$in": locations}
    docs = (
        await runtime.db[CHILDREN]
        .find(selector)
        .sort("deleted_at", ASCENDING)
        .limit(PURGE_BATCH)
        .to_list(None)
    )
    purged = 0
    for doc in docs:
        try:
            purged += await purge_one(runtime, doc)
        except Exception as exc:
            # Ids only: the exception's text names the S3 prefix, nothing about the family.
            _logger.warning(
                "children.purge_failed id=%s location=%s error=%s; retrying later",
                doc["_id"], doc["location"], type(exc).__name__,
            )  # fmt: skip
            retry_at[doc["_id"]] = now + PURGE_RETRY_AFTER
    return purged


# ── consent withdrawal ─────────────────────────────────────────────────────────


async def withdraw_child_data(runtime: Runtime, received: ReceivedEvent) -> int:
    """`user.child_data_withdrawn` (4.8): every child added under the withdrawn consent, live or
    deleted, goes now, each as the 30-day purge removes one, and the withdrawal is kept so a
    token from before it can't add a child (children.app.withdrawals). The account stays, so no
    user tombstone. Safe to run twice. Returns how many children it removed.

    Only the children the withdrawal covers: those created by a token issued at or before it
    (`token_iat_ms`, which a child created before the withdrawal always has too). An event
    handled late (a worker down, a redrive from the dead-letter queue) mustn't remove a child
    the parent added after consenting again. For an account being deleted it does nothing:
    the deletion removes the children, and no marker is left behind for a deleted user."""
    event = received.event
    user_id, location = event.aggregate_id, event.location
    withdrawn_at_ms = int(event.payload["withdrawn_at_ms"])
    selector = {
        "location": location,
        "user_id": user_id,
        "token_iat_ms": {"$lte": withdrawn_at_ms},
    }
    # Avatars first (S3 isn't transactional; a crash after it leaves the documents to retry).
    before = await runtime.db[CHILDREN].find(selector).to_list(None)
    await _delete_avatars(runtime, before)
    known = {doc["_id"] for doc in before}
    removed: dict[str, int] = {"children": 0}

    async def write(session: AsyncClientSession) -> None:
        # Behind the user's guard, so a child being created at the same time either
        # committed (and is read below) or runs again and meets the withdrawal.
        stone = [tombstone_key("user", user_id)]
        await write_guards(runtime.db, stone, location=location, session=session)
        if await is_tombstoned(runtime.db, stone, session, location=location):
            return
        await withdrawals.record(
            runtime.db, user_id, location, withdrawn_at_ms, datetime.now(UTC), session
        )
        docs = await runtime.db[CHILDREN].find(selector, session=session).to_list(None)
        # A child added since the read above: its avatars before the commit (as delete_user).
        await _delete_avatars(runtime, [doc for doc in docs if doc["_id"] not in known])
        for doc in docs:
            await runtime.db[CHILDREN].delete_one(
                {"_id": doc["_id"], "location": location}, session=session
            )
            await _forget_child(runtime, doc, session)
        removed["children"] = len(docs)

    await _transaction(runtime, write)
    _logger.info("children.child_data_withdrawn id=%s children=%d", user_id, removed["children"])
    return removed["children"]


# ── account deletion ───────────────────────────────────────────────────────────


async def delete_user(runtime: Runtime, received: ReceivedEvent) -> int:
    """Every child of the account, then the confirmation; returns how many were deleted."""
    event = received.event
    user_id, location = event.aggregate_id, event.location
    selector = {"location": location, "user_id": user_id}
    # Avatars first (S3 isn't transactional; a crash after it leaves the documents to retry).
    before = await runtime.db[CHILDREN].find(selector).to_list(None)
    await _delete_avatars(runtime, before)
    known = {doc["_id"] for doc in before}
    deleted: dict[str, list[dict[str, Any]]] = {}
    confirmation = Event.new(
        "user.data_deleted",
        producer=SERVICE,
        aggregate_id=user_id,
        location=location,
        version=event.version,
        region=runtime.settings.aws_region,
        traceparent=current_traceparent(),
    )

    async def write(session: AsyncClientSession) -> None:
        # Read again in the transaction: a child added since the read above is deleted and
        # tombstoned too (review). The user's guard makes a create racing this conflict.
        docs = await runtime.db[CHILDREN].find(selector, session=session).to_list(None)
        deleted["docs"] = docs
        # A child created between the read above and this one: its avatars before the
        # commit, not after. If S3 refuses (DeleteFailed), nothing commits and the
        # redelivered message finds the child again; after the commit no read would.
        await _delete_avatars(runtime, [doc for doc in docs if doc["_id"] not in known])
        child_ids = [doc["_id"] for doc in docs]
        await runtime.db[CHILDREN].delete_many(selector, session=session)
        await runtime.db[KID_ACTIVITY].delete_many(selector, session=session)
        await runtime.db[CHILD_INTROS].delete_many(selector, session=session)
        await runtime.db[AI_REPORTS].delete_many(selector, session=session)
        await runtime.db[withdrawals.CONSENT_WITHDRAWALS].delete_one(
            {"_id": user_id, "location": location}, session=session
        )
        await upload_tracking.forget_children(
            runtime.db, child_ids, location=location, session=session
        )
        for doc in docs:
            await write_tombstone(
                runtime.db, tombstone_key("child", doc["_id"]), location=location,
                version=doc["version"] + 1, session=session,
            )  # fmt: skip
        await write_tombstone(
            runtime.db, tombstone_key("user", user_id), location=location,
            version=event.version, session=session,
        )  # fmt: skip
        await delete_user_events(
            runtime.db, location=location, user_id=user_id, child_ids=child_ids, session=session
        )
        await add_to_outbox(runtime.db, confirmation, session)

    await _transaction(runtime, write)
    docs = deleted["docs"]
    _logger.info("children.user_deleted id=%s children=%d", user_id, len(docs))
    return len(docs)
