"""Parents' reports of AI content (children/app/reports.py, docs/compliance.md C-22): stored
with the child's keys and the circle that wrote it, owned like the child, removed with it, and
read back by the operator's review (children.ai_reports)."""

import asyncio
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from children_testkit import LOCATION, OTHER, PARENT, Running, add_child, auth_header, running

from children import ai_reports, worker
from children.app import lifecycle, main, reports
from children.app.reports import AI_REPORTS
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


async def _report(r: Running, child_id: str, *, user: str = PARENT, **body: Any) -> httpx.Response:
    sent = {"section": "observations", "reason": "inaccurate", **body}
    return await r.http.post(f"{API}/{child_id}/ai-reports", json=sent, headers=auth_header(user))


def test_every_section_has_its_circle():
    assert set(reports.CIRCLE_OF) == set(reports.SECTIONS)
    assert set(reports.CIRCLE_OF.values()) == {"discover", "grow", "transform", "release"}


@pytest.mark.live_service
def test_a_report_keeps_where_and_why_and_no_text(mongo_uri):
    async def test(r: Running) -> None:
        child_id = await _child(r)
        response = await _report(
            r, child_id, section="growth_recommendations", reason="harmful", area_id="focus"
        )
        assert response.status_code == 201
        doc = await r.db[AI_REPORTS].find_one({"_id": response.json()["id"]})
        assert doc is not None
        assert {k: doc[k] for k in ("user_id", "location", "child_id", "circle", "section")} == {
            "user_id": PARENT, "location": LOCATION, "child_id": child_id, "circle": "grow",
            "section": "growth_recommendations",
        }  # fmt: skip
        assert (doc["area_id"], doc["item"], doc["reason"]) == ("focus", None, "harmful")
        # The child itself is untouched: no version bump, no child.changed.
        child = await r.db[CHILDREN].find_one({"_id": child_id})
        assert child is not None and child["version"] == 1

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_report_is_refused_with_an_unknown_section_reason_or_field(mongo_uri):
    async def test(r: Running) -> None:
        child_id = await _child(r)
        for body in ({"section": "chat"}, {"reason": "boring"}, {"text": "the content"}):
            assert (await _report(r, child_id, **body)).status_code == 422
        assert (await _report(r, child_id, item="x" * 101)).status_code == 422
        assert await r.db[AI_REPORTS].count_documents({}) == 0

    live(mongo_uri, test)


@pytest.mark.live_service
def test_only_the_childs_parent_reports_and_not_a_deleted_child(mongo_uri):
    async def test(r: Running) -> None:
        child_id = await _child(r)
        assert (await _report(r, child_id, user=OTHER)).status_code == 404
        await r.http.delete(f"{API}/{child_id}", headers=auth_header())
        assert (await _report(r, child_id)).status_code == 404
        assert await r.db[AI_REPORTS].count_documents({}) == 0

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_report_racing_the_childs_deletion_is_refused(mongo_uri, monkeypatch):
    async def test(r: Running) -> None:
        child_id = await _child(r)
        real = main._owned

        async def deleted_meanwhile(*args: Any, **kwargs: Any) -> Any:
            found = await real(*args, **kwargs)
            await write_tombstone(r.db, f"child:{child_id}", location=LOCATION, version=9)
            return found

        monkeypatch.setattr(main, "_owned", deleted_meanwhile)
        assert (await _report(r, child_id)).status_code == 404
        assert await r.db[AI_REPORTS].count_documents({}) == 0

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_report_racing_a_soft_delete_is_refused(mongo_uri, monkeypatch):
    async def test(r: Running) -> None:
        child_id = await _child(r)
        real = main._owned

        async def deleted_meanwhile(*args: Any, **kwargs: Any) -> Any:
            found = await real(*args, **kwargs)
            await r.db[CHILDREN].update_one({"_id": child_id}, {"$set": {"is_deleted": True}})
            return found

        monkeypatch.setattr(main, "_owned", deleted_meanwhile)
        assert (await _report(r, child_id)).status_code == 404
        assert await r.db[AI_REPORTS].count_documents({}) == 0

    live(mongo_uri, test)


@pytest.mark.live_service
def test_the_reports_go_with_the_purged_child(mongo_uri):
    async def test(r: Running) -> None:
        child_id, kept = await _child(r), await _child(r)
        for c in (child_id, child_id, kept):
            assert (await _report(r, c)).status_code == 201
        await r.http.delete(f"{API}/{child_id}", headers=auth_header())
        doc = await r.db[CHILDREN].find_one({"_id": child_id})
        assert await lifecycle.purge_one(r.runtime, doc)
        assert await r.db[AI_REPORTS].count_documents({"child_id": child_id}) == 0
        assert await r.db[AI_REPORTS].count_documents({"child_id": kept}) == 1

    live(mongo_uri, test)


@pytest.mark.live_service
def test_account_deletion_removes_every_report(mongo_uri):
    async def test(r: Running) -> None:
        mine, theirs = await _child(r), await _child(r, OTHER)
        await _report(r, mine)
        await _report(r, theirs, user=OTHER)
        event = Event.new(
            "user.deletion_requested", producer="users", aggregate_id=PARENT,
            location=LOCATION, version=2, region="ap-south-1",
        )  # fmt: skip
        body = sns_envelope(event, r.layout["topics"]["users"])
        assert (await worker.build_consumer(r.runtime).handle_body(body)).value == "handled"
        assert await r.db[AI_REPORTS].count_documents({"user_id": PARENT}) == 0
        assert await r.db[AI_REPORTS].count_documents({"user_id": OTHER}) == 1

    live(mongo_uri, test)


@pytest.mark.live_service
def test_the_review_counts_and_lists_ids_only(mongo_uri):
    async def test(r: Running) -> None:
        since = datetime.now(UTC) - timedelta(days=1)
        assert await ai_reports.summary(r.db, LOCATION, since) == (
            f"no reports in {LOCATION} since {since:%Y-%m-%d}"
        )
        child_id = await _child(r)
        await _report(r, child_id, item="obs-1")
        await _report(r, child_id, section="personality_profile", reason="offensive")
        text = await ai_reports.summary(r.db, LOCATION, since)
        assert text.startswith(f"2 reports in {LOCATION}")
        assert (
            "  observations inaccurate: 1" in text and "  personality_profile offensive: 1" in text
        )
        assert f"child={child_id} observations area=- item=obs-1 inaccurate" in text
        assert (
            await ai_reports.summary(r.db, "eu", since)
            == f"no reports in eu since {since:%Y-%m-%d}"
        )

    live(mongo_uri, test)


@pytest.mark.parametrize("argv", [["nowhere"], [LOCATION, "--days", "0"]])
def test_the_review_refuses_an_unknown_location_or_span(argv, capsys):
    # A typo would otherwise read as a quiet week.
    with pytest.raises(SystemExit):
        ai_reports.main(argv, environ={})
    assert "error:" in capsys.readouterr().err


def test_the_review_needs_the_database(capsys):
    assert ai_reports.main([LOCATION], environ={}) == 1
    assert "set MONGODB_URI" in capsys.readouterr().out


@pytest.mark.live_service
def test_the_review_runs_against_the_services_database(mongo_uri, capsys):
    async def test(r: Running) -> None:
        await _report(r, await _child(r))
        environ = {
            "MONGODB_URI": mongo_uri, "MONGODB_DB_NAME": r.runtime.settings.mongodb_db_name,
            "AWS_REGION": "ap-south-1", "APP_ENV": "local",
        }  # fmt: skip
        # In a thread, as the command runs its own event loop (asyncio.run), like a task.
        code = await asyncio.to_thread(ai_reports.main, [LOCATION, "--days", "1"], environ)
        assert code == 0

    live(mongo_uri, test)
    assert capsys.readouterr().out.startswith(f"1 reports in {LOCATION}")
