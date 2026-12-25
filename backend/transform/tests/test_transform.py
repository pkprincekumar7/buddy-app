"""The transform endpoints (build plan 5.4). The plan's checks:
- completion only with a plan **and** the event set;
- Life Pathway cleared on an `age` or `gender` change and on `grow.area_updated`
  (test_transform_worker.py);
- photos `{key, url}` round trip, with keys only under `…/ninety-day-plan/`.
Plus the generations' rules, PATCH validation, the circle rules, races, the internal route
and configuration."""

import asyncio
import json
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from pymongo import MongoClient
from pymongo.errors import OperationFailure
from transform_testkit import (
    ADMIN,
    BUCKET,
    LOCATION,
    OTHER,
    PARENT,
    PLAN_ANSWER,
    TRACKER_ANSWER,
    TRANSFORM_PRIVATE,
    FakeOpenAI,
    Running,
    auth_header,
    claim,
    llm_client,
    progress,
    running,
    service_header,
)

from common import upload_tracking
from common.events import write_tombstone
from common.models import CHILD_ACCESS, GROWTH_INPUTS, JOBS
from common.routers import api_routes, assert_every_route_has_a_policy
from transform.app import generation, main
from transform.app.runtime import Runtime
from transform.app.store import PLANS


def live(mongo_uri: str, test: Callable[[Running], Awaitable[None]], **options: Any) -> None:
    async def go() -> None:
        async with running(mongo_uri, **options) as r:
            await test(r)

    asyncio.run(go())


def _path(child_id: str, rest: str = "") -> str:
    return f"/api/v1/children/{child_id}/transform{rest}"


def _code(response: httpx.Response) -> str:
    return response.json()["detail"]["code"]


async def _patch(r: Running, child: str, **body: Any) -> httpx.Response:
    return await r.save_plan(child, **body)


async def _start(r: Running, child: str, kind: str, **body: Any) -> httpx.Response:
    return await r.http.post(
        _path(child, "/generation"), json={"kind": kind, **body}, headers=auth_header()
    )


async def _generate(r: Running, child: str, kind: str, answer: Any, **body: Any) -> None:
    started = await _start(r, child, kind, **body)
    assert started.status_code == 202, started.text
    outcome = await generation.process(
        r.runtime, llm_client(FakeOpenAI(answers=[answer])), await claim(r.db)
    )
    assert outcome == "completed"


async def _events(r: Running) -> list[tuple[str, int]]:
    rows = await r.db.outbox.find({}).sort("created_at", 1).to_list(None)
    return [(row["event_type"], row["version"]) for row in rows]


def _put_photo(r: Running, key: str, *, size: int = 1024, content_type: str = "image/jpeg") -> None:
    assert r.runtime.uploads is not None
    r.runtime.uploads.client.put_object(
        Bucket=BUCKET, Key=key, Body=b"x" * size, ContentType=content_type
    )


# ── shape ──────────────────────────────────────────────────────────────────────


def test_every_route_declares_a_policy_and_stays_on_its_app():
    assert_every_route_has_a_policy(main.app)
    assert_every_route_has_a_policy(main.internal_app)
    base = "/api/v1/children/{id}/transform"
    public = {r.path for r in api_routes(main.app)}
    assert public == {
        "/health", base, f"{base}/generation", f"{base}/generation/{{job_id}}",
        f"{base}/photos/presign", f"{base}/quests", f"{base}/quests/current",
        f"{base}/quests/log",
    }  # fmt: skip
    internal = {r.path for r in api_routes(main.internal_app)}
    assert internal == {"/internal/ping", "/internal/transform/children/{id}/status"}


def _public(method: str, path: str, **kwargs: Any) -> httpx.Response:
    async def go() -> httpx.Response:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=main.app), base_url="http://t"
        ) as http:
            return await http.request(method, path, **kwargs)

    return asyncio.run(go())


def test_health_and_an_unconfigured_service():
    assert _public("GET", "/health").json() == {"status": "ok", "service": "transform"}
    assert _public("GET", _path(str(uuid.uuid4())), headers=auth_header()).status_code == 503


# ── the plan and its completion ────────────────────────────────────────────────


@pytest.mark.live_service
def test_an_empty_transform_lists_the_completed_areas(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        body = (await r.http.get(_path(child), headers=auth_header())).json()
        assert body["areas"] == [{
            "area_id": "self_care", "area_name": "Self Care", "recommendations": None,
            "ai_three_month_recommendations": [{"title": "Start a routine", "detail": "Every night."}],
            "life_pathway_milestones": None, "life_pathway_generating": False,
        }]  # fmt: skip
        assert body["plan"] is None and body["event_set"] is False and body["generating"] == []
        assert body["applied"] == {} and body["photos"] == {} and body["completed_at"] is None

    live(mongo_uri, test)


@pytest.mark.live_service
def test_completion_needs_the_plan_and_the_event_whichever_comes_last(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        assert (await _patch(r, child, ask="She loves skateboarding")).status_code == 200
        started = await _start(r, child, "plan")
        assert started.status_code == 202
        again = await _start(r, child, "plan")
        assert again.status_code == 200 and again.json()["job_id"] == started.json()["job_id"]
        assert (await r.http.get(_path(child), headers=auth_header())).json()["generating"] == [
            "plan"
        ]
        await generation.process(
            r.runtime, llm_client(FakeOpenAI(answers=[PLAN_ANSWER])), await claim(r.db)
        )
        body = (await r.http.get(_path(child), headers=auth_header())).json()
        assert body["plan"] == PLAN_ANSWER and body["completed_at"] is None
        # The event without a date doesn't complete it; with one, it does.
        await _patch(r, child, event_name="Park show", event_set=True)
        assert await _events(r) == []
        done = await _patch(r, child, event_date="2027-01-20")
        assert done.json()["event_date"] == "2027-01-20" and done.json()["completed_at"]
        doc = await r.db[PLANS].find_one({"_id": child})
        assert await _events(r) == [("transform.completed", doc["version"])]
        # Clearing the event later doesn't undo it, and nothing is published again.
        undone = await _patch(r, child, event_set=False, event_date=None)
        assert undone.json()["completed_at"] == done.json()["completed_at"]
        assert len(await _events(r)) == 1

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_plan_finished_after_the_event_completes_transform_itself(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        await _patch(
            r,
            child,
            ask="Skateboarding",
            event_name="Show",
            event_date="2027-02-01",
            event_set=True,
        )
        assert await _events(r) == []  # no plan yet
        await _generate(r, child, "plan", PLAN_ANSWER)
        assert [event for event, _ in await _events(r)] == ["transform.completed"]
        # The tracker, for the event; a retargeted event clears it.
        await _generate(r, child, "event_tracker", TRACKER_ANSWER)
        assert (await r.http.get(_path(child), headers=auth_header())).json()[
            "track_steps"
        ] == TRACKER_ANSWER
        # An over-long step is clipped, not a reason to fail the job (found by the e2e).
        long = {
            "steps": [
                {**s, "body": "Practise it every day. " * 20} for s in TRACKER_ANSWER["steps"]
            ]
        }
        await _generate(r, child, "event_tracker", long)
        steps = (await r.http.get(_path(child), headers=auth_header())).json()["track_steps"][
            "steps"
        ]
        assert all(len(s["body"]) <= 160 and s["body"].endswith("…") for s in steps)
        cleared = await _patch(r, child, event_name="New show", clear_track_steps=True)
        assert cleared.json()["track_steps"] is None and cleared.json()["event_name"] == "New show"

    live(mongo_uri, test)


@pytest.mark.live_service
def test_each_generation_needs_what_it_builds_on(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        no_ask = await _start(r, child, "plan")
        assert no_ask.status_code == 409 and _code(no_ask) == "needs_ask"
        no_plan = await _start(r, child, "event_tracker")
        assert no_plan.status_code == 409 and _code(no_plan) == "needs_plan"
        await _patch(r, child, ask="Skateboarding")
        await _generate(r, child, "plan", PLAN_ANSWER)
        no_event = await _start(r, child, "event_tracker")
        assert no_event.status_code == 409 and _code(no_event) == "needs_event"
        no_area = await _start(r, child, "life_pathway")
        assert no_area.status_code == 422 and _code(no_area) == "area_id_required"
        not_done = await _start(r, child, "life_pathway", area_id="creativity")
        assert not_done.status_code == 409 and _code(not_done) == "needs_completed_area"
        # grow answers with a malformed area: unavailable, never a 500 (review).
        r.owners.odd.add("grow")
        odd = await _start(r, child, "life_pathway", area_id="creativity")
        assert odd.status_code == 503 and _code(odd) == "grow_unavailable"
        r.owners.odd.discard("grow")

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_life_pathway_per_area_with_a_read_through_of_new_areas(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        started = await _start(r, child, "life_pathway", area_id="self_care")
        assert started.status_code == 202
        (area,) = (await r.http.get(_path(child), headers=auth_header())).json()["areas"]
        assert area["life_pathway_generating"] is True
        await generation.process(r.runtime, llm_client(), await claim(r.db))
        (area,) = (await r.http.get(_path(child), headers=auth_header())).json()["areas"]
        assert set(area["life_pathway_milestones"]) == {"y1", "y2", "y3", "y5", "y8", "y10"}
        assert area["life_pathway_milestones"]["y1"]["title"] == "Year 0 title"
        # An area grow completed a moment ago, before its event reached transform.
        r.owners.complete_area(child, "creativity", version=3)
        fresh = await _start(r, child, "life_pathway", area_id="creativity")
        assert fresh.status_code == 202
        copy = await r.db[GROWTH_INPUTS].find_one({"area_id": "creativity"})
        assert (
            copy["version"] == 3
            and (await r.db[JOBS].find_one({"_id": fresh.json()["job_id"]}))["input_version"] == 3
        )
        # Someone else's area is never copied.
        r.owners.complete_area(child, "social_skills", user_id=OTHER)
        theirs = await _start(r, child, "life_pathway", area_id="social_skills")
        assert theirs.status_code == 409

    live(mongo_uri, test)


@pytest.mark.live_service
def test_starts_count_against_the_hourly_llm_limit_and_report_failures(mongo_uri, monkeypatch):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        await _patch(r, child, ask="Skateboarding")
        assert (await _start(r, child, "plan")).status_code == 202
        limited = await _start(r, child, "life_pathway", area_id="self_care")
        assert limited.status_code == 429 and _code(limited) == "llm_limit"

    live(mongo_uri, test, llm_hourly_limit=1)


@pytest.mark.live_service
def test_generation_failures_are_reported(mongo_uri, monkeypatch):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        await _patch(r, child, ask="Skateboarding")
        real = generation.start

        async def broken(*args: Any, **kwargs: Any) -> Any:
            raise OperationFailure("primary stepped down")

        monkeypatch.setattr(generation, "start", broken)
        down = await _start(r, child, "plan")
        assert down.status_code == 503 and _code(down) == "generation_unavailable"

        async def lost(*args: Any, **kwargs: Any) -> tuple[str, bool]:
            job_id, _ = await real(*args, **kwargs)
            return job_id, False  # another request's start got there first

        monkeypatch.setattr(generation, "start", lost)
        assert (await _start(r, child, "plan")).status_code == 200
        monkeypatch.setattr(generation, "start", real)
        deleted = await r.ready_child()
        await _patch(r, deleted, ask="x")
        await r.db.tombstones.insert_one(
            {
                "_id": f"user:{PARENT}",
                "location": LOCATION,
                "version": 2,
                "deleted_at": datetime.now(UTC),
            }
        )
        assert (await _start(r, deleted, "plan")).status_code == 404

    live(mongo_uri, test)


@pytest.mark.live_service
def test_another_childs_job_is_not_found(mongo_uri):
    async def test(r: Running) -> None:
        mine, other = await r.ready_child(), await r.ready_child()
        job = (await _start(r, other, "life_pathway", area_id="self_care")).json()
        response = await r.http.get(
            _path(mine, f"/generation/{job['job_id']}"), headers=auth_header()
        )
        assert response.status_code == 404 and _code(response) == "job_not_found"
        found = await r.http.get(
            _path(other, f"/generation/{job['job_id']}"), headers=auth_header()
        )
        assert found.json()["kind"] == "life_pathway" and found.json()["status"] == "pending"

    live(mongo_uri, test)


# ── PATCH ──────────────────────────────────────────────────────────────────────


@pytest.mark.live_service
@pytest.mark.parametrize(
    "body",
    [
        {"plan": {}},  # generated: transform's jobs only
        {"track_steps": {}},
        {"life_pathway": {}},
        {"applied": {"bad key!": True}},
        {"event_date": "next tuesday"},
        {"act_counts": {"a": "3"}},  # strict: no coercion
        {"ask": "x" * 2001},
        {"act_inputs": {f"k{n}": "x" * 1000 for n in range(70)}},  # over 64 KB
    ],
)
def test_invalid_patches_are_422(mongo_uri, body):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        assert (await _patch(r, child, **body)).status_code == 422
        assert await r.db[PLANS].count_documents({}) == 0

    live(mongo_uri, test)


@pytest.mark.live_service
def test_the_whole_plan_stays_under_64_kb(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        await _patch(r, child, act_inputs={f"a{n}": "x" * 1000 for n in range(40)})
        response = await _patch(r, child, track_inputs={f"t{n}": "y" * 1000 for n in range(40)})
        assert response.status_code == 422 and _code(response) == "plan_too_large"

    live(mongo_uri, test)


@pytest.mark.live_service
def test_photos_round_trip_as_keys_and_urls(mongo_uri, monkeypatch, caplog):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        presigned = await r.http.post(
            _path(child, "/photos/presign"),
            json={"field_key": "act:01:sketch", "content_type": "image/png"},
            headers=auth_header(),
        )
        key = presigned.json()["photo_key"]
        pending = r.db[upload_tracking.PENDING_UPLOADS]
        assert await pending.find_one({"_id": key}) is not None  # until it's saved (review)
        assert key.startswith(f"uploads/{LOCATION}/{child}/ninety-day-plan/") and key.endswith(
            ".png"
        )
        assert presigned.json()["upload_url"] and presigned.json()["photo_url"]
        assert presigned.json()["upload_fields"]["key"] == key  # a form upload (APP-07)
        not_yet = await _patch(r, child, photos={"act:01:sketch": [key]})
        assert not_yet.status_code == 422 and _code(not_yet) == "photo_not_uploaded"
        _put_photo(r, key, content_type="image/png")
        saved = await _patch(r, child, photos={"act:01:sketch": [key]}, applied={"tip-1": True})
        (photo,) = saved.json()["photos"]["act:01:sketch"]
        assert photo["key"] == key and "X-Amz" in photo["url"]
        assert await pending.find_one({"_id": key}) is None
        # Another field's photo keeps the first; replacing a field's list deletes the old one.
        second = f"uploads/{LOCATION}/{child}/ninety-day-plan/{uuid.uuid4()}.jpg"
        _put_photo(r, second)
        await _patch(r, child, photos={"ideas": [second]})
        third = f"uploads/{LOCATION}/{child}/ninety-day-plan/{uuid.uuid4()}.jpg"
        _put_photo(r, third)
        replaced = await _patch(r, child, photos={"act:01:sketch": [third]})
        assert {f: [p["key"] for p in ps] for f, ps in replaced.json()["photos"].items()} == {
            "act:01:sketch": [third], "ideas": [second],
        }  # fmt: skip
        listed = r.runtime.uploads.client.list_objects_v2(Bucket=BUCKET)
        assert key not in {o["Key"] for o in listed["Contents"]}
        # Moving a photo to another field keeps it (review: it used to be deleted).
        moved = await _patch(r, child, photos={"act:01:sketch": [], "moved": [third]})
        assert [p["key"] for p in moved.json()["photos"]["moved"]] == [third]
        listed = r.runtime.uploads.client.list_objects_v2(Bucket=BUCKET)
        assert third in {o["Key"] for o in listed["Contents"]}
        # Keys only under this child's plan-photo prefix, at most 5 MB.
        for bad in (
            f"uploads/{LOCATION}/{child}/avatar/{uuid.uuid4()}.jpg",
            f"uploads/{LOCATION}/{uuid.uuid4()}/ninety-day-plan/{uuid.uuid4()}.jpg",
            "https://example.com/x.jpg",
        ):
            refused = await _patch(r, child, photos={"x": [bad]})
            assert refused.status_code == 422 and _code(refused) == "invalid_photo_key"
        big = f"uploads/{LOCATION}/{child}/ninety-day-plan/{uuid.uuid4()}.jpg"
        _put_photo(r, big, size=5 * 1024 * 1024 + 1)
        assert _code(await _patch(r, child, photos={"x": [big]})) == "photo_too_large"
        # A failed delete of a replaced photo is logged, not raised.

        async def failing(key: str) -> None:
            raise RuntimeError("s3 down")

        monkeypatch.setattr(r.runtime.uploads, "delete", failing)
        assert (await _patch(r, child, photos={"ideas": []})).status_code == 200
        # ... and stays tracked, due at once, so the worker's sweep deletes it later.
        row = await pending.find_one({"_id": second, "child_id": child})
        assert row is not None and row["sweep_after"] <= datetime.now(UTC)

    with caplog.at_level("WARNING", logger="common.upload_tracking"):
        live(mongo_uri, test)
    assert "a replaced photo wasn't deleted; the sweep retries" in caplog.text


@pytest.mark.live_service
def test_a_crash_after_the_commit_leaves_the_replaced_photo_to_the_sweep(mongo_uri, monkeypatch):
    # The replaced photo used to be tracked only once its delete failed, so a crash between
    # the commit and the delete left it in S3 for good (review).
    async def test(r: Running) -> None:
        child = await r.ready_child()
        old = f"uploads/{LOCATION}/{child}/ninety-day-plan/{uuid.uuid4()}.jpg"
        _put_photo(r, old)
        assert (await _patch(r, child, photos={"x": [old]})).status_code == 200

        async def crashed(*args: Any, **kwargs: Any) -> bool:
            return False  # the process died before the delete ran

        monkeypatch.setattr(upload_tracking, "delete_now", crashed)
        assert (await _patch(r, child, photos={"x": []})).status_code == 200
        pending = r.db[upload_tracking.PENDING_UPLOADS]
        row = await pending.find_one({"_id": old, "location": LOCATION})
        assert row is not None and row["sweep_after"] <= datetime.now(UTC)
        assert r.runtime.uploads is not None
        assert await upload_tracking.sweep(r.db, r.runtime.uploads, [LOCATION]) == 1
        listed = r.runtime.uploads.client.list_objects_v2(Bucket=BUCKET)
        assert old not in {o["Key"] for o in listed.get("Contents", [])}
        assert await pending.find_one({"_id": old}) is None

    live(mongo_uri, test)


@pytest.mark.live_service
def test_presign_refusals(mongo_uri, monkeypatch):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        body = {"field_key": "ideas", "content_type": "image/png"}
        bad_type = await r.http.post(
            _path(child, "/photos/presign"), json={**body, "content_type": "image/svg+xml"},
            headers=auth_header(),
        )  # fmt: skip
        assert bad_type.status_code == 415 and _code(bad_type) == "unsupported_image_type"
        assert (
            await r.http.post(
                _path(child, "/photos/presign"),
                json={**body, "field_key": "../x"},
                headers=auth_header(),
            )
        ).status_code == 422

        async def failing(*args: Any) -> str:
            raise RuntimeError("s3 down")

        monkeypatch.setattr(r.runtime.uploads, "presign_post", failing)
        failed = await r.http.post(
            _path(child, "/photos/presign"), json=body, headers=auth_header()
        )
        assert failed.status_code == 502 and _code(failed) == "upload_url_failed"

    live(mongo_uri, test)


@pytest.mark.live_service
def test_without_an_uploads_bucket_photos_are_503(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        presign = await r.http.post(
            _path(child, "/photos/presign"), json={"field_key": "x", "content_type": "image/png"},
            headers=auth_header(),
        )  # fmt: skip
        assert presign.status_code == 503 and _code(presign) == "uploads_not_configured"
        key = f"uploads/{LOCATION}/{child}/ninety-day-plan/{uuid.uuid4()}.jpg"
        assert (await _patch(r, child, photos={"x": [key]})).status_code == 503
        assert (await _patch(r, child, photos={"x": []})).status_code == 200  # nothing to check
        await r.db[PLANS].update_one({"_id": child}, {"$set": {"photos": {"x": [key]}}})
        body = (await r.http.get(_path(child), headers=auth_header())).json()
        assert body["photos"] == {"x": [{"key": key, "url": None}]}

    live(mongo_uri, test, uploads=False)


# ── access ─────────────────────────────────────────────────────────────────────


@pytest.mark.live_service
def test_a_locked_copy_is_confirmed_with_grow_before_refusing(mongo_uri):
    async def test(r: Running) -> None:
        child = r.owners.add_child()
        await r.copy(child, progress=progress(profile=True, conversation=True, discover=True))
        locked = await r.http.get(_path(child), headers=auth_header())
        assert locked.status_code == 403 and _code(locked) == "circle_locked"
        r.owners.complete_area(child)
        assert (await r.http.get(_path(child), headers=auth_header())).status_code == 200
        copy = await r.db[CHILD_ACCESS].find_one({"_id": child})
        assert copy["confirmed"] == {"grow": True}
        for kind in ("down", "broken", "odd"):
            other = r.owners.add_child()
            await r.copy(other, progress=progress(profile=True))
            getattr(r.owners, kind).add("grow")
            response = await r.http.get(_path(other), headers=auth_header())
            assert response.status_code == 503 and _code(response) == "grow_unavailable"
            getattr(r.owners, kind).discard("grow")

    live(mongo_uri, test)


@pytest.mark.live_service
def test_someone_elses_child_is_not_found_and_admins_only_read(mongo_uri):
    async def test(r: Running) -> None:
        theirs = r.owners.add_child(user_id=OTHER)
        await r.copy(theirs, user_id=OTHER)
        for method, rest, body in (
            ("GET", "", None), ("PATCH", "", {"ask": "x", "version": 0}),
            ("POST", "/generation", {"kind": "plan"}),
            ("POST", "/photos/presign", {"field_key": "x", "content_type": "image/png"}),
        ):  # fmt: skip
            response = await r.http.request(
                method, _path(theirs, rest), json=body, headers=auth_header()
            )
            assert response.status_code == 404 and _code(response) == "child_not_found"
        unknown = await r.http.get(_path(str(uuid.uuid4())), headers=auth_header())
        assert unknown.status_code == 404
        child = await r.ready_child(progress=progress(profile=True))  # no unlock check for admins
        admin = auth_header(ADMIN)
        no_location = await r.http.get(_path(child), headers=admin)
        assert no_location.status_code == 422 and _code(no_location) == "location_required"
        read = await r.http.get(_path(child), params={"location": LOCATION}, headers=admin)
        assert read.status_code == 200 and read.json()["areas"][0]["area_id"] == "self_care"
        unknown = _path(str(uuid.uuid4()))
        missing = await r.http.get(unknown, params={"location": LOCATION}, headers=admin)
        assert missing.status_code == 404
        # Refused reads are audited too: a probe for ids or locations leaves a trace.
        audited = [(e.subject_id, e.outcome, e.status) for e in r.audit if e.privileged]
        assert audited == [(None, "denied", 422), (PARENT, "allowed", 200), (None, "denied", 404)]
        assert (
            await r.http.patch(_path(child), json={"ask": "x", "version": 0}, headers=admin)
        ).status_code == 404

    live(mongo_uri, test)


# ── races ──────────────────────────────────────────────────────────────────────


@pytest.mark.live_service
def test_a_save_needs_the_version_it_was_made_on(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        missing = await r.http.patch(_path(child), json={"ask": "x"}, headers=auth_header())
        assert missing.status_code == 422
        assert (await r.http.get(_path(child), headers=auth_header())).json()["version"] == 0
        first = await _patch(r, child, version=0, ask="x")
        assert first.status_code == 200 and first.json()["version"] == 1
        again = await _patch(r, child, version=0, ask="y")  # the first save's base, again
        assert again.status_code == 409 and _code(again) == "plan_changed"
        assert (await _patch(r, child, version=1, ask="y")).json()["version"] == 2

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_first_save_still_applies_after_a_job_made_the_plan(mongo_uri):
    # The Life Pathway page starts its jobs as it opens, after StartJourneyModal has read
    # the plan (version 0, none yet): the job's new document mustn't make that save stale.
    async def test(r: Running) -> None:
        child = await r.ready_child()
        assert (await r.http.get(_path(child), headers=auth_header())).json()["version"] == 0
        started = await _start(r, child, "life_pathway", area_id="self_care")
        assert started.status_code == 202
        assert (await r.http.get(_path(child), headers=auth_header())).json()["version"] == 0
        first = await _patch(r, child, version=0, ask="Building things")
        assert first.status_code == 200, first.text
        assert first.json()["version"] == 1 and first.json()["ask"] == "Building things"
        again = await _patch(r, child, version=0, ask="y")  # the first save's base, again
        assert again.status_code == 409 and _code(again) == "plan_changed"
        assert await generation.process(r.runtime, llm_client(), await claim(r.db)) == "completed"
        assert (await _patch(r, child, version=1, ask="y")).json()["version"] == 2

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_job_finishes_on_a_plan_it_made_and_leaves_it_unsaved(mongo_uri):
    # The job's document is at version 0 (the validator's minimum): writing its result
    # mustn't be refused, nor count as the parent's save.
    async def test(r: Running) -> None:
        child = await r.ready_child()
        assert (await _start(r, child, "life_pathway", area_id="self_care")).status_code == 202
        assert await generation.process(r.runtime, llm_client(), await claim(r.db)) == "completed"
        view = (await r.http.get(_path(child), headers=auth_header())).json()
        (area,) = view["areas"]
        assert view["version"] == 0 and area["life_pathway_generating"] is False
        assert set(area["life_pathway_milestones"]) == {"y1", "y2", "y3", "y5", "y8", "y10"}
        stored = await r.db[PLANS].find_one({"_id": child})
        assert stored["version"] == 0 and "ask" not in stored
        first = await _patch(r, child, version=0, ask="Building things")
        assert first.status_code == 200 and first.json()["version"] == 1
        (area,) = first.json()["areas"]
        assert area["life_pathway_milestones"]["y1"]["title"] == "Year 0 title"  # kept

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_save_that_loses_mid_update_is_a_409_and_changes_nothing(mongo_uri, monkeypatch):
    # Both saves passed the version check on the plan a job made (version 0); the other
    # one's update lands first, so this one's version-conditional update finds nothing.
    async def test(r: Running) -> None:
        child = await r.ready_child()
        assert (await _start(r, child, "life_pathway", area_id="self_care")).status_code == 202
        real = main.is_tombstoned
        mongo: MongoClient[dict[str, Any]] = MongoClient(mongo_uri)
        raced: list[bool] = []

        async def other_save_first(*args: Any, **kwargs: Any) -> bool:
            if not raced:
                raced.append(True)
                mongo[r.db.name][PLANS].update_one(
                    {"_id": child, "version": 0},
                    {"$set": {"ask": "Theirs"}, "$inc": {"version": 1}},
                )
            return await real(*args, **kwargs)

        monkeypatch.setattr(main, "is_tombstoned", other_save_first)
        lost = await _patch(r, child, version=0, ask="Mine", applied={"a": True})
        mongo.close()
        assert raced and lost.status_code == 409 and _code(lost) == "plan_changed"
        stored = await r.db[PLANS].find_one({"_id": child})
        assert stored["version"] == 1 and stored["ask"] == "Theirs" and "applied" not in stored

    live(mongo_uri, test)


@pytest.mark.live_service
def test_two_devices_saving_at_once_lose_nothing(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        photo = f"uploads/{LOCATION}/{child}/ninety-day-plan/{uuid.uuid4()}.jpg"
        _put_photo(r, photo)
        base = (await _patch(r, child, applied={"a": True}, photos={"act:1": [photo]})).json()
        # Device A adds a photo and ticks an activity, on the version both devices read.
        newer = f"uploads/{LOCATION}/{child}/ninety-day-plan/{uuid.uuid4()}.jpg"
        _put_photo(r, newer)
        a = await _patch(
            r, child, version=base["version"], applied={"a": True, "b": True},
            photos={"act:1": [photo, newer]},
        )  # fmt: skip
        assert a.status_code == 200
        # Device B, still on that version, clears the field and unticks: refused whole.
        b = await _patch(r, child, version=base["version"], applied={}, photos={"act:1": []})
        assert b.status_code == 409 and _code(b) == "plan_changed"
        view = (await r.http.get(_path(child), headers=auth_header())).json()
        assert view["applied"] == {"a": True, "b": True} and view["version"] == a.json()["version"]
        assert [p["key"] for p in view["photos"]["act:1"]] == [photo, newer]
        listed = r.runtime.uploads.client.list_objects_v2(Bucket=BUCKET)
        assert {photo, newer} <= {o["Key"] for o in listed["Contents"]}  # nothing deleted
        # B reloads and saves again on the new version: only what B removed goes.
        redone = await _patch(r, child, version=view["version"], photos={"act:1": [newer]})
        assert redone.status_code == 200
        listed = r.runtime.uploads.client.list_objects_v2(Bucket=BUCKET)
        keys = {o["Key"] for o in listed["Contents"]}
        assert newer in keys and photo not in keys

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_save_returns_its_own_version_when_another_commits_right_after(mongo_uri, monkeypatch):
    # The response was read again after the commit, so another device's save landing in
    # between gave this app its version without its edits; the app's next save (whole
    # maps, on that version) then silently undid them (review).
    async def test(r: Running) -> None:
        child = await r.ready_child()
        photo = f"uploads/{LOCATION}/{child}/ninety-day-plan/{uuid.uuid4()}.jpg"
        _put_photo(r, photo)
        base = (await _patch(r, child, applied={"a": True}, photos={"x": [photo]})).json()
        assert r.runtime.uploads is not None
        real = r.runtime.uploads.delete
        mongo: MongoClient[dict[str, Any]] = MongoClient(mongo_uri)

        async def other_save_meanwhile(key: str) -> None:
            # After this save committed, while it deletes the photo it removed.
            mongo[r.db.name][PLANS].update_one(
                {"_id": child}, {"$set": {"applied": {"other": True}}, "$inc": {"version": 1}}
            )
            await real(key)

        monkeypatch.setattr(r.runtime.uploads, "delete", other_save_meanwhile)
        saved = await _patch(
            r, child, version=base["version"], applied={"a": True, "b": True}, photos={"x": []}
        )
        mongo.close()
        assert saved.status_code == 200
        assert saved.json()["version"] == base["version"] + 1
        assert saved.json()["applied"] == {"a": True, "b": True}
        monkeypatch.setattr(r.runtime.uploads, "delete", real)
        # So the app's next save, on that version, is refused instead of undoing the other.
        again = await _patch(r, child, version=saved.json()["version"], applied={})
        assert again.status_code == 409 and _code(again) == "plan_changed"
        stored = await r.db[PLANS].find_one({"_id": child})
        assert stored["applied"] == {"other": True}

    live(mongo_uri, test)


@pytest.mark.live_service
def test_two_first_saves_at_once_make_one_plan_and_a_409(mongo_uri, monkeypatch):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        real = main.is_tombstoned
        mongo: MongoClient[dict[str, Any]] = MongoClient(mongo_uri)
        raced: list[bool] = []

        async def other_save_first(*args: Any, **kwargs: Any) -> bool:
            if not raced:
                raced.append(True)
                from transform.app.store import new_plan

                mongo[r.db.name][PLANS].insert_one(
                    new_plan(child, PARENT, LOCATION, datetime.now(UTC))
                )
            return await real(*args, **kwargs)

        monkeypatch.setattr(main, "is_tombstoned", other_save_first)
        saved = await _patch(r, child, version=0, ask="Skateboarding")
        mongo.close()
        assert saved.status_code == 409 and _code(saved) == "plan_changed"
        assert await r.db[PLANS].count_documents({}) == 1
        assert "ask" not in await r.db[PLANS].find_one({})

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_first_save_conflicts_with_a_deletion_in_flight(mongo_uri, monkeypatch):
    # A first save checked "not deleted" without touching the guards, so a deletion
    # committing meanwhile didn't conflict and the insert brought the plan back.
    async def test(r: Running) -> None:
        child = await r.ready_child()
        real = main.is_tombstoned
        conflicts: list[OperationFailure] = []

        async def deleted_meanwhile(*args: Any, **kwargs: Any) -> bool:
            if not conflicts:
                async with r.runtime.client.start_session() as deleting:
                    try:
                        async with await deleting.start_transaction():
                            await write_tombstone(
                                r.db, f"child:{child}", location=LOCATION, version=9,
                                session=deleting,
                            )  # fmt: skip
                    except OperationFailure as exc:
                        conflicts.append(exc)
            return await real(*args, **kwargs)

        monkeypatch.setattr(main, "is_tombstoned", deleted_meanwhile)
        assert (await _patch(r, child, version=0, ask="x")).status_code == 200
        (conflict,) = conflicts
        assert conflict.has_error_label("TransientTransactionError")
        # The deletion, run again after the save, then wins: every later save is 404.
        await write_tombstone(r.db, f"child:{child}", location=LOCATION, version=9)
        assert (await _patch(r, child, version=1, ask="y")).status_code == 404

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_new_ask_or_event_ends_the_generation_building_from_the_old_one(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        await _patch(r, child, ask="Skateboarding")
        job = (await _start(r, child, "plan")).json()["job_id"]
        claimed = await claim(r.db)
        # The same ask again changes nothing the plan is built from.
        await _patch(r, child, ask="Skateboarding", applied={"a": True})
        assert (await r.db[JOBS].find_one({"_id": job}))["status"] == "processing"
        await _patch(r, child, ask="Drawing")
        ended = await r.db[JOBS].find_one({"_id": job})
        assert ended["status"] == "failed" and ended["error"] == "superseded: its inputs changed"
        llm = llm_client(FakeOpenAI(answers=[PLAN_ANSWER]))
        assert await generation.process(r.runtime, llm, claimed) == "dropped"
        doc = await r.db[PLANS].find_one({"_id": child})
        assert "plan" not in doc and doc["active_jobs"] == {}
        # A new start builds from the new ask.
        await _generate(r, child, "plan", PLAN_ANSWER)
        await _patch(r, child, event_name="Show", event_date="2027-01-01", event_set=True)
        tracker = (await _start(r, child, "event_tracker")).json()["job_id"]
        claimed = await claim(r.db)
        await _patch(r, child, event_date="2027-02-01")
        assert (await r.db[JOBS].find_one({"_id": tracker}))["error"] == (
            "superseded: its inputs changed"
        )
        llm = llm_client(FakeOpenAI(answers=[TRACKER_ANSWER]))
        assert await generation.process(r.runtime, llm, claimed) == "dropped"
        assert "track_steps" not in await r.db[PLANS].find_one({"_id": child})

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_deletion_meanwhile_is_404(mongo_uri, monkeypatch):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        await _patch(r, child, ask="x")

        async def deleted(*args: Any, **kwargs: Any) -> bool:
            return True

        monkeypatch.setattr(main, "is_tombstoned", deleted)
        assert (await _patch(r, child, version=1, ask="z")).status_code == 404

    live(mongo_uri, test)


# ── the internal route ─────────────────────────────────────────────────────────


@pytest.mark.live_service
def test_release_confirms_transform(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        status = f"/internal/transform/children/{child}/status"
        params = {"location": LOCATION}
        assert (await r.internal.get(status, params=params, headers=service_header())).json() == {
            "completed": False
        }
        await _patch(r, child, ask="x", event_name="Show", event_date="2027-01-01", event_set=True)
        await _generate(r, child, "plan", PLAN_ANSWER)
        assert (await r.internal.get(status, params=params, headers=service_header())).json() == {
            "completed": True
        }
        assert (
            await r.internal.get(status, params=params, headers=service_header("grow"))
        ).status_code == 403
        assert (await r.internal.get(status, params=params)).status_code == 401
        assert (await r.internal.get("/internal/ping")).json()["service"] == "transform"

    live(mongo_uri, test)


# ── limits and configuration ───────────────────────────────────────────────────


@pytest.mark.live_service
def test_starting_is_limited_to_10_a_minute(mongo_uri):
    async def test(r: Running) -> None:
        child = await r.ready_child()
        statuses = [
            (await _start(r, child, "life_pathway", area_id="self_care")).status_code
            for _ in range(11)
        ]
        assert statuses[0] == 202 and statuses[-1] == 429 and statuses.count(429) == 1

    live(mongo_uri, test)


def test_no_cloudwatch_means_no_job_metrics():
    main._start_reporting(SimpleNamespace(cloudwatch=None))  # type: ignore[arg-type]
    assert main._reporting is None
    asyncio.run(main._stop_reporting())


def _env(**extra: str) -> dict[str, str]:
    from transform_testkit import JWT_PUBLIC, KID

    return {
        "APP_ENV": "local",  # pinned: from_env also reads the process environment
        "MONGODB_DB_NAME": "x",
        "JWT_PUBLIC_KEYS": json.dumps({KID: JWT_PUBLIC}),
        "INTERNAL_SIGNING_KID": "t1",
        "INTERNAL_SIGNING_KEY": TRANSFORM_PRIVATE,
        "INTERNAL_PUBLIC_KEYS": "{}",
        **extra,
    }


def test_from_env_builds_every_part(fake_aws_credentials, monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    for name in ("REDIS_URL", "AWS_ENDPOINT_URL", "UPLOADS_BUCKET_NAME"):
        monkeypatch.delenv(name, raising=False)
    plain = Runtime.from_env(_env(MONGODB_URI="mongodb://x"))
    assert plain.settings.service_name == "transform" and plain.uploads is None
    assert plain.locations() is None  # local: every location
    asyncio.run(plain.aclose())
    deployed = Runtime.from_env(_env(MONGODB_URI="mongodb://x", APP_ENV="dev"))
    assert "in" in (deployed.locations() or [])
    asyncio.run(deployed.aclose())
    with_photos = Runtime.from_env(
        _env(
            MONGODB_URI="mongodb://x",
            UPLOADS_BUCKET_NAME=BUCKET,
            AWS_ENDPOINT_URL="http://localhost:5050",
        )
    )
    assert with_photos.uploads is not None and with_photos.uploads.config.bucket == BUCKET
    asyncio.run(with_photos.aclose())


@pytest.mark.live_service
def test_the_lifespan_shares_one_runtime_and_reports_job_metrics(
    mongo_uri, monkeypatch, fake_aws_credentials
):
    db_name = f"transform_env_{uuid.uuid4().hex[:8]}"
    env = _env(
        MONGODB_URI=mongo_uri, MONGODB_DB_NAME=db_name, AWS_ENDPOINT_URL="http://127.0.0.1:9"
    )
    for key, value in env.items():
        monkeypatch.setenv(key, value)

    async def run() -> None:
        async with (
            main.app.router.lifespan_context(main.app),
            main.internal_app.router.lifespan_context(main.internal_app),
        ):
            assert main.app.state.runtime is main.internal_app.state.runtime is not None
            assert main._reporting is not None
        assert main.app.state.runtime is None and main._reporting is None
        from pymongo import AsyncMongoClient

        from common.mongo import MongoClient

        client: AsyncMongoClient[dict[str, Any]] = MongoClient(mongo_uri)
        assert {"plans", "jobs", "child_access", "personality_inputs", "growth_inputs"} <= set(
            await client[db_name].list_collection_names()
        )
        await client.drop_database(db_name)
        await client.close()

    asyncio.run(run())
    monkeypatch.delenv("MONGODB_URI")

    async def unconfigured() -> None:
        async with main.app.router.lifespan_context(main.app):
            assert main.app.state.runtime is None

    asyncio.run(unconfigured())


@pytest.mark.live_service
def test_missing_copies_are_read_through(mongo_uri):
    async def test(r: Running) -> None:
        # No child_access yet: children is asked once, and the answer kept.
        child = r.owners.add_child(version=4)
        r.owners.complete_area(child)
        assert (await r.http.get(_path(child), headers=auth_header())).status_code == 200
        assert (await r.db[CHILD_ACCESS].find_one({"_id": child}))["version"] == 4
        # A purged child is not found without asking.
        purged = r.owners.add_child()
        await r.db.tombstones.insert_one(
            {
                "_id": f"child:{purged}",
                "location": LOCATION,
                "version": 3,
                "deleted_at": datetime.now(UTC),
            }
        )
        calls = len(r.owners.calls)
        assert (await r.http.get(_path(purged), headers=auth_header())).status_code == 404
        assert len(r.owners.calls) == calls
        # The personality, read through from discover when a start needs it.
        await r.area(child)
        await r.save_plan(child, ask="x")
        missing = await _start(r, child, "plan")
        assert missing.status_code == 503 and _code(missing) == "discover_unavailable"
        r.owners.personality(child, version=3)
        assert (await _start(r, child, "plan")).status_code == 202
        copy = await r.db["personality_inputs"].find_one({"_id": child})
        assert copy["version"] == 3 and copy["traits"]["dominant_style"] == "Thinker"
        theirs = r.owners.add_child()
        await r.copy(theirs)
        await r.area(theirs)
        await r.save_plan(theirs, ask="x")
        r.owners.personality(theirs, user_id=OTHER)
        assert (await _start(r, theirs, "plan")).status_code == 503  # never someone else's

    live(mongo_uri, test)


@pytest.mark.live_service
@pytest.mark.parametrize("bad", ["abc%3Flocation%3Devil%26x%3D", "abc%23", "not-a-uuid"])
def test_a_child_id_must_be_a_uuid(mongo_uri, bad):
    # Found by the Phase 5-6 review: `%3F` decodes into the id, which went into the
    # internal call's URL and could rewrite its query.
    async def test(r: Running) -> None:
        response = await r.http.get(_path(bad), headers=auth_header())
        assert response.status_code == 422

    live(mongo_uri, test)


class _SwitchOff:
    """The kill switch, turned off (common.generation.switch)."""

    async def enabled(self) -> bool:
        return False


@pytest.mark.live_service
def test_a_paused_switch_refuses_new_generations(mongo_uri):
    """JOB-03: with the kill switch off, a start is 503 generation_paused, before the
    hourly limit is touched."""

    async def test(r: Running) -> None:
        r.runtime.switch = _SwitchOff()
        child = await r.ready_child()
        await _patch(r, child, ask="Skateboarding")
        paused = await _start(r, child, "plan")
        assert paused.status_code == 503 and _code(paused) == "generation_paused"

    live(mongo_uri, test)
