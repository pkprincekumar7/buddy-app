"""Which of a child's intros have played (children/app/intros.py): read before an intro
plays, marked once it has played, once per child on any device, owned like the child, and
removed with it."""

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

import httpx
import pytest
from children_testkit import (
    LOCATION,
    OTHER,
    PARENT,
    Running,
    add_child,
    auth_header,
    running,
)

from children import worker
from children.app import intros, lifecycle, main
from children.app.intros import CHILD_INTROS
from children.app.store import CHILDREN
from common.events import Event, write_tombstone
from common.events.testing import sns_envelope

API = "/api/v1/children"


def live(mongo_uri: str, test: Callable[[Running], Awaitable[None]]) -> None:
    async def go() -> None:
        async with running(mongo_uri) as r:
            await test(r)

    asyncio.run(go())


async def _child(r: Running, user: str = PARENT) -> str:
    child_id: str = (await add_child(r, user)).json()["id"]
    return child_id


async def _seen(r: Running, child_id: str, *, user: str = PARENT) -> httpx.Response:
    return await r.http.get(f"{API}/{child_id}/intros", headers=auth_header(user))


async def _mark(r: Running, child_id: str, key: str, *, user: str = PARENT) -> httpx.Response:
    return await r.http.post(f"{API}/{child_id}/intros/{key}", headers=auth_header(user))


def _code(response: httpx.Response) -> str:
    return str(response.json()["detail"]["code"])


# ── the rules, without a database ──────────────────────────────────────────────


def test_seen_is_in_the_keys_order_and_empty_before_the_first():
    assert intros.seen(None) == []
    assert intros.seen({"seen": ["kids_grow", "circles", "grow"]}) == [
        "circles",
        "grow",
        "kids_grow",
    ]
    assert intros.INTRO_KEYS == (
        "circles",
        "grow",
        "transform",
        "kids_grow",
        "kids_transform",
        "discover",
        "kids_discover",
    )


# ── the endpoints ──────────────────────────────────────────────────────────────


@pytest.mark.live_service
def test_none_played_reads_empty_and_writes_nothing(mongo_uri):
    async def test(r: Running) -> None:
        child_id = await _child(r)
        response = await _seen(r, child_id)
        assert response.status_code == 200 and response.json() == {"seen": []}
        assert await r.db[CHILD_INTROS].count_documents({}) == 0

    live(mongo_uri, test)


@pytest.mark.live_service
def test_each_intro_is_marked_once_and_read_back_from_any_device(mongo_uri):
    async def test(r: Running) -> None:
        child_id = await _child(r)
        first = await _mark(r, child_id, "grow")
        assert first.status_code == 200 and first.json() == {"seen": ["grow"]}
        # The same intro again (another device, or a retry): nothing changes.
        assert (await _mark(r, child_id, "grow")).json() == {"seen": ["grow"]}
        assert (await _mark(r, child_id, "circles")).json() == {"seen": ["circles", "grow"]}
        # Another device signs in as the same parent: the same answer.
        assert (await _seen(r, child_id)).json() == {"seen": ["circles", "grow"]}
        doc = await r.db[CHILD_INTROS].find_one({"_id": child_id})
        assert doc is not None
        assert doc["user_id"] == PARENT and doc["location"] == LOCATION
        assert sorted(doc["seen"]) == ["circles", "grow"]
        # Another child's are its own.
        other = await _child(r)
        assert (await _seen(r, other)).json() == {"seen": []}

    live(mongo_uri, test)


@pytest.mark.live_service
def test_marking_an_intro_leaves_the_child_and_its_events_alone(mongo_uri):
    async def test(r: Running) -> None:
        child_id = await _child(r)
        before = await r.db[CHILDREN].find_one({"_id": child_id})
        events = await r.db.outbox.count_documents({})
        await _mark(r, child_id, "kids_transform")
        after = await r.db[CHILDREN].find_one({"_id": child_id})
        assert before is not None and after is not None
        assert after["version"] == before["version"]
        assert after["updated_at"] == before["updated_at"]
        assert await r.db.outbox.count_documents({}) == events  # no child.changed

    live(mongo_uri, test)


@pytest.mark.live_service
def test_an_unknown_intro_is_refused(mongo_uri):
    async def test(r: Running) -> None:
        child_id = await _child(r)
        for key in ("connect", "GROW", "grow;drop", "x" * 41):
            assert (await _mark(r, child_id, key)).status_code == 422
        assert await r.db[CHILD_INTROS].count_documents({}) == 0

    live(mongo_uri, test)


@pytest.mark.live_service
def test_only_the_childs_parent_reads_or_marks_them(mongo_uri):
    async def test(r: Running) -> None:
        child_id = await _child(r)
        await _mark(r, child_id, "grow")
        for response in (
            await _seen(r, child_id, user=OTHER),
            await _mark(r, child_id, "transform", user=OTHER),
        ):
            assert response.status_code == 404 and _code(response) == "child_not_found"
        early = auth_header(onboarded=False)
        for response in (
            await r.http.get(f"{API}/{child_id}/intros", headers=early),
            await r.http.post(f"{API}/{child_id}/intros/transform", headers=early),
        ):
            assert response.status_code == 403 and _code(response) == "onboarding_required"
        assert (await _seen(r, child_id)).json() == {"seen": ["grow"]}
        missing = "00000000-0000-4000-8000-000000000000"
        assert (await _seen(r, missing)).status_code == 404

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_deleted_child_has_none_and_takes_no_more(mongo_uri):
    async def test(r: Running) -> None:
        child_id = await _child(r)
        await r.http.delete(f"{API}/{child_id}", headers=auth_header())
        assert (await _seen(r, child_id)).status_code == 404
        assert (await _mark(r, child_id, "grow")).status_code == 404
        assert await r.db[CHILD_INTROS].count_documents({}) == 0

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_mark_racing_the_childs_deletion_brings_nothing_back(mongo_uri, monkeypatch):
    # Read the child, then its deletion commits (the tombstone) before the mark's write:
    # the mark is refused, and no intros document outlives the child.
    async def test(r: Running) -> None:
        child_id = await _child(r)
        real = main._owned
        raced: list[bool] = []

        async def deleted_meanwhile(*args: Any, **kwargs: Any) -> Any:
            found = await real(*args, **kwargs)
            if not raced:
                raced.append(True)
                await write_tombstone(r.db, f"child:{child_id}", location=LOCATION, version=9)
            return found

        monkeypatch.setattr(main, "_owned", deleted_meanwhile)
        response = await _mark(r, child_id, "grow")
        assert raced and response.status_code == 404
        assert await r.db[CHILD_INTROS].count_documents({}) == 0

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_mark_racing_a_soft_delete_is_refused(mongo_uri, monkeypatch):
    # Start Again (DELETE) commits between the mark's read and its write: no tombstone yet,
    # but the child is deleted, so the mark is refused too.
    async def test(r: Running) -> None:
        child_id = await _child(r)
        real = main._owned

        async def deleted_meanwhile(*args: Any, **kwargs: Any) -> Any:
            found = await real(*args, **kwargs)
            await r.db[CHILDREN].update_one({"_id": child_id}, {"$set": {"is_deleted": True}})
            return found

        monkeypatch.setattr(main, "_owned", deleted_meanwhile)
        response = await _mark(r, child_id, "grow")
        assert response.status_code == 404 and _code(response) == "child_not_found"
        assert await r.db[CHILD_INTROS].count_documents({}) == 0

    live(mongo_uri, test)


# ── removal with the child ─────────────────────────────────────────────────────


@pytest.mark.live_service
def test_the_intros_go_with_the_purged_child(mongo_uri):
    async def test(r: Running) -> None:
        child_id, kept = await _child(r), await _child(r)
        for c in (child_id, kept):
            await _mark(r, c, "grow")
        await r.http.delete(f"{API}/{child_id}", headers=auth_header())
        doc = await r.db[CHILDREN].find_one({"_id": child_id})
        assert await lifecycle.purge_one(r.runtime, doc)
        assert await r.db[CHILD_INTROS].find_one({"_id": child_id}) is None
        assert await r.db[CHILD_INTROS].find_one({"_id": kept}) is not None

    live(mongo_uri, test)


@pytest.mark.live_service
def test_account_deletion_removes_every_childs_intros(mongo_uri):
    async def test(r: Running) -> None:
        mine = [await _child(r), await _child(r)]
        theirs = await _child(r, OTHER)
        for c in mine:
            await _mark(r, c, "circles")
        await _mark(r, theirs, "circles", user=OTHER)
        event = Event.new(
            "user.deletion_requested", producer="users", aggregate_id=PARENT,
            location=LOCATION, version=2, region="ap-south-1",
        )  # fmt: skip
        body = sns_envelope(event, r.layout["topics"]["users"])
        assert (await worker.build_consumer(r.runtime).handle_body(body)).value == "handled"
        assert await r.db[CHILD_INTROS].count_documents({"user_id": PARENT}) == 0
        assert await r.db[CHILD_INTROS].find_one({"_id": theirs}) is not None

    live(mongo_uri, test)
