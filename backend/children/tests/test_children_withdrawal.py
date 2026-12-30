"""Withdrawing child_data consent, children's part (docs/cognito-auth-plan.md 4.8):
`user.child_data_withdrawn` purges every child at once, and a token from before it can't add
one (children.app.lifecycle.withdraw_child_data, children.app.withdrawals)."""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any

import pytest
from children_testkit import (
    BUCKET,
    LOCATION,
    OTHER,
    PARENT,
    POOLS,
    Running,
    add_child,
    running,
)

from children import worker
from children.app import lifecycle
from children.app.intros import CHILD_INTROS
from children.app.kids import KID_ACTIVITY, empty
from children.app.store import CHILDREN
from children.app.withdrawals import CONSENT_WITHDRAWALS
from common.events import Event
from common.events.testing import assert_replay_safe, sns_envelope

pytestmark = pytest.mark.live_service


def live(mongo_uri: str, test: Callable[[Running], Awaitable[None]]) -> None:
    async def go() -> None:
        async with running(mongo_uri) as r:
            await test(r)

    asyncio.run(go())


def _withdrawn(r: Running, at_ms: int, user_id: str = PARENT, version: int = 3) -> str:
    event = Event.new(
        "user.child_data_withdrawn", producer="users", aggregate_id=user_id,
        location=LOCATION, version=version, region="ap-south-1",
        payload={"withdrawn_at_ms": at_ms},
    )  # fmt: skip
    return sns_envelope(event, r.layout["topics"]["users"])


def _now_ms() -> int:
    return int(time.time() * 1000)


def test_withdrawing_purges_every_child_at_once_and_keeps_the_account(mongo_uri):
    async def test(r: Running) -> None:
        a = (await add_child(r, name="A")).json()
        b = (await add_child(r, name="B")).json()
        assert (
            await r.http.delete(f"/api/v1/children/{b['id']}", headers=_header())
        ).status_code == 204
        await r.db[KID_ACTIVITY].insert_one(empty(a["id"], PARENT, LOCATION, datetime.now(UTC)))
        theirs = (await add_child(r, OTHER, name="Theirs")).json()
        key = f"uploads/{LOCATION}/{a['id']}/avatar/{uuid.uuid4()}.jpg"
        r.runtime.uploads.client.put_object(
            Bucket=BUCKET, Key=key, Body=b"x", ContentType="image/jpeg"
        )
        await r.db.outbox.delete_many({})
        at = _now_ms()
        consumer = worker.build_consumer(r.runtime)
        assert (await consumer.handle_body(_withdrawn(r, at))).value == "handled"
        # Live and soft-deleted children alike, with what hangs off them, and their photos.
        assert await r.db[CHILDREN].count_documents({"user_id": PARENT}) == 0
        assert await r.db[KID_ACTIVITY].count_documents({"user_id": PARENT}) == 0
        assert await r.db[CHILD_INTROS].count_documents({"user_id": PARENT}) == 0
        assert r.runtime.uploads.client.list_objects_v2(Bucket=BUCKET).get("KeyCount") == 0
        assert await r.db[CHILDREN].find_one({"_id": theirs["id"]}) is not None
        # Each child as the purge removes one: a tombstone and child.deleted for the circles.
        stones = {t["_id"] for t in await r.db.tombstones.find({}).to_list(None)}
        assert stones == {f"child:{a['id']}", f"child:{b['id']}"}  # no user tombstone
        deleted = await r.db.outbox.find({"event_type": "child.deleted"}).to_list(None)
        assert sorted(e["aggregate_id"] for e in deleted) == sorted([a["id"], b["id"]])
        assert all(e["payload"] == {"user_id": PARENT} for e in deleted)
        assert await r.db.outbox.count_documents({"event_type": "user.data_deleted"}) == 0
        marker = await r.db[CONSENT_WITHDRAWALS].find_one({"_id": PARENT})
        assert marker is not None and marker["withdrawn_at_ms"] == at
        # Safe to repeat; an older redelivery doesn't move the time back.
        await consumer.handle_body(_withdrawn(r, at - 10_000))
        marker = await r.db[CONSENT_WITHDRAWALS].find_one({"_id": PARENT})
        assert marker is not None and marker["withdrawn_at_ms"] == at
        assert await r.db.outbox.count_documents({"event_type": "child.deleted"}) == 2

    live(mongo_uri, test)


def _header(uid: str = PARENT, **claims: Any) -> dict[str, str]:
    return POOLS.header(uid, LOCATION, onboarded=True, **claims)


def test_a_token_from_before_the_withdrawal_cant_add_a_child(mongo_uri):
    async def test(r: Running) -> None:
        issued = int(time.time())
        consumer = worker.build_consumer(r.runtime)
        await consumer.handle_body(_withdrawn(r, (issued + 1) * 1000))
        body = {"name": "After"}
        old = await r.http.post("/api/v1/children", json=body, headers=_header(iat=issued))
        assert old.status_code == 403
        assert old.json()["detail"]["code"] == "onboarding_required"
        # Consented again: the new token is newer than the withdrawal.
        new = await r.http.post("/api/v1/children", json=body, headers=_header(iat=issued + 2))
        assert new.status_code == 201
        # Another parent isn't affected.
        assert (await add_child(r, OTHER, name="Theirs")).status_code == 201

    live(mongo_uri, test)


def test_a_child_added_during_the_withdrawal_goes_too(mongo_uri, monkeypatch):
    async def test(r: Running) -> None:
        await add_child(r, name="First")
        late: dict[str, str] = {}
        real = lifecycle._delete_avatars

        async def and_one_more(runtime: Any, docs: Any) -> None:
            if not late:
                late["id"] = (await add_child(r, name="Late")).json()["id"]
            await real(runtime, docs)

        monkeypatch.setattr(lifecycle, "_delete_avatars", and_one_more)
        await worker.build_consumer(r.runtime).handle_body(_withdrawn(r, _now_ms()))
        assert await r.db[CHILDREN].count_documents({"user_id": PARENT}) == 0
        assert await r.db.tombstones.find_one({"_id": f"child:{late['id']}"}) is not None

    live(mongo_uri, test)


def test_a_late_withdrawal_keeps_a_child_added_after_consenting_again(mongo_uri):
    async def test(r: Running) -> None:
        issued = int(time.time())
        old = await r.http.post(
            "/api/v1/children", json={"name": "Before"}, headers=_header(iat=issued - 10)
        )
        # Consented again and added a child before the event was handled (a redrive, say).
        new = await r.http.post(
            "/api/v1/children", json={"name": "After"}, headers=_header(iat=issued + 5)
        )
        assert old.status_code == new.status_code == 201
        at = issued * 1000
        consumer = worker.build_consumer(r.runtime)
        assert (await consumer.handle_body(_withdrawn(r, at))).value == "handled"
        left = await r.db[CHILDREN].find({"user_id": PARENT}).to_list(None)
        assert [doc["_id"] for doc in left] == [new.json()["id"]]
        assert left[0]["token_iat_ms"] == (issued + 5) * 1000
        stones = {t["_id"] for t in await r.db.tombstones.find({}).to_list(None)}
        assert stones == {f"child:{old.json()['id']}"}

    live(mongo_uri, test)


def test_a_withdrawal_after_the_account_deletion_does_nothing(mongo_uri):
    async def test(r: Running) -> None:
        await add_child(r, name="A")
        consumer = worker.build_consumer(r.runtime)
        deletion = Event.new(
            "user.deletion_requested", producer="users", aggregate_id=PARENT,
            location=LOCATION, version=4, region="ap-south-1",
        )  # fmt: skip
        await consumer.handle_body(sns_envelope(deletion, r.layout["topics"]["users"]))
        assert (await consumer.handle_body(_withdrawn(r, _now_ms()))).value == "handled"
        assert await r.db[CONSENT_WITHDRAWALS].count_documents({}) == 0
        assert await r.db[CHILDREN].count_documents({"user_id": PARENT}) == 0

    live(mongo_uri, test)


def test_account_deletion_removes_the_withdrawal_marker(mongo_uri):
    async def test(r: Running) -> None:
        consumer = worker.build_consumer(r.runtime)
        await consumer.handle_body(_withdrawn(r, _now_ms()))
        deletion = Event.new(
            "user.deletion_requested", producer="users", aggregate_id=PARENT,
            location=LOCATION, version=4, region="ap-south-1",
        )  # fmt: skip
        await consumer.handle_body(sns_envelope(deletion, r.layout["topics"]["users"]))
        assert await r.db[CONSENT_WITHDRAWALS].count_documents({}) == 0

    live(mongo_uri, test)


def test_the_withdrawal_is_replay_safe(mongo_uri):
    async def test(r: Running) -> None:
        await add_child(r, name="A")
        consumer = worker.build_consumer(r.runtime)
        body = _withdrawn(r, _now_ms())

        async def handle() -> None:
            await consumer.handle_body(body)

        async def state() -> Any:
            # The marker's expiry moves on each delivery; what it records doesn't.
            return (
                await r.db[CHILDREN].count_documents({}),
                sorted(t["_id"] for t in await r.db.tombstones.find({}).to_list(None)),
                await r.db.outbox.count_documents({}),
                (await r.db[CONSENT_WITHDRAWALS].find_one({"_id": PARENT}) or {}).get(
                    "withdrawn_at_ms"
                ),
            )

        await assert_replay_safe(handle, state)

    live(mongo_uri, test)
