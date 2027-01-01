"""Account deletion (docs/cognito-auth-plan.md 4.9): `DELETE /users/me`, the ledger, the
deletion record and its event, the Cognito steps, the confirmations, the finish and the
sweep (users.app.deletion), with Cognito faked at its boundary and Moto's S3 for the ledger."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import boto3
import pytest
from users_testkit import (
    EMAIL,
    LEDGER_BUCKET,
    LOCATION,
    OTHER,
    PARENT,
    REGION,
    USERNAME,
    FakeIdentity,
    Running,
    auth_header,
    create_account,
    create_profile,
    running,
)

from common.deletion import PARTICIPANTS
from common.events import ReceivedEvent
from common.events.testing import (
    example_event,
    seed_user_outbox,
    seeded_outbox_left,
    sns_envelope,
)
from users import worker
from users.app import deletion
from users.app import identity as idp
from users.app.deletion import Deleter
from users.app.identity import PoolUser
from users.app.ledger import Ledger
from users.app.store import ACCOUNTS, USERS

pytestmark = pytest.mark.live_service

ME = "/api/v1/users/me"
CONFIRM = {"confirm_email": EMAIL}


def live(
    mongo_uri: str,
    test: Callable[[Running, FakeIdentity], Awaitable[None]],
    *,
    identity: bool = True,
    ledger: bool = True,
) -> None:
    fake = FakeIdentity()

    async def go() -> None:
        async with running(mongo_uri, fake if identity else None, ledger=ledger) as r:
            await test(r, fake)

    asyncio.run(go())


async def stored(r: Running, uid: str = PARENT) -> dict[str, Any] | None:
    return await r.runtime.db[ACCOUNTS].find_one({"_id": uid, "location": LOCATION})


def confirmation(r: Running, service: str, uid: str = PARENT, version: int = 2) -> ReceivedEvent:
    """A `user.data_deleted` as it arrives from `service`'s topic, answering the request at
    `version` (a deletion started on a new account is at 2)."""
    event = example_event(
        "user.data_deleted", producer=service, aggregate_id=uid, location=LOCATION, version=version
    )
    consumer = worker.build_consumer(r.runtime)
    return consumer.check(sns_envelope(event, r.layout["topics"][service]))


def ledger_keys() -> list[str]:
    s3 = boto3.client("s3", region_name=REGION)
    return [o["Key"] for o in s3.list_objects_v2(Bucket=LEDGER_BUCKET).get("Contents", [])]


# ── starting a deletion ────────────────────────────────────────────────────────


def test_deleting_your_account(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        await create_profile(r)
        response = await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        assert response.status_code == 202
        account = await stored(r)
        assert account is not None and account["version"] == 2
        record = account["deletion"]
        assert record["expected"] == list(PARTICIPANTS) and record["confirmed"] == []
        assert record["cognito_disabled"] is True
        assert fake.calls == [
            ("disable", LOCATION, USERNAME),
            ("sign_out_user_everywhere", LOCATION, USERNAME),
        ]
        rows = await r.runtime.db.outbox.find().to_list(None)
        assert [(x["event_type"], x["aggregate_id"], x["version"]) for x in rows] == [
            ("user.deletion_requested", PARENT, 2)
        ]
        assert rows[0]["region"] == REGION
        assert ledger_keys() == [f"deletions/{LOCATION}/{PARENT}"]
        # Signed out of the account routes at once; the profile goes last.
        assert (await r.http.get(ME, headers=auth_header())).status_code == 401
        assert await r.runtime.db[USERS].count_documents({}) == 1

    live(mongo_uri, test)


def test_deleting_is_safe_to_repeat_and_allowed_before_the_first_run_step(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        headers = auth_header(onboarded=False)
        assert (
            await r.http.request("DELETE", ME, json=CONFIRM, headers=headers)
        ).status_code == 202
        assert (
            await r.http.request("DELETE", ME, json=CONFIRM, headers=headers)
        ).status_code == 202
        assert await r.runtime.db.outbox.count_documents({}) == 1
        assert len([c for c in fake.calls if c[0] == "disable"]) == 1

    live(mongo_uri, test)


def test_deleting_needs_your_email_typed_again(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        wrong = await r.http.request(
            "DELETE", ME, json={"confirm_email": "other@example.com"}, headers=auth_header()
        )
        assert wrong.status_code == 400
        assert wrong.json()["detail"]["code"] == "confirmation_mismatch"
        missing = await r.http.request("DELETE", ME, json={}, headers=auth_header())
        assert missing.status_code == 422
        account = await stored(r)
        assert account is not None and "deletion" not in account
        # Case doesn't matter: the stored email is lower-case.
        upper = {"confirm_email": EMAIL.upper()}
        assert (
            await r.http.request("DELETE", ME, json=upper, headers=auth_header())
        ).status_code == 202

    live(mongo_uri, test)


def test_the_sweep_carries_on_past_an_account_that_fails(mongo_uri, monkeypatch):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        await create_account(r, OTHER, email="other@example.com")
        deleter = Deleter.from_runtime(r.runtime)
        for uid in (PARENT, OTHER):
            account = await stored(r, uid)
            assert account is not None
            await deletion.start(deleter, account)
            await r.runtime.db[ACCOUNTS].update_one(
                {"_id": uid}, {"$set": {"deletion.confirmed": list(PARTICIPANTS)}}
            )
        real_finish = deletion.finish

        async def flaky(d: Deleter, account: dict[str, Any]) -> None:
            if account["_id"] == PARENT:
                raise RuntimeError("transaction keeps conflicting")
            await real_finish(d, account)

        monkeypatch.setattr(deletion, "finish", flaky)
        assert await deletion.sweep(deleter, None) == 0
        assert await stored(r, PARENT) is not None
        assert await stored(r, OTHER) is None

    live(mongo_uri, test)


def test_deleting_without_an_account_record(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        response = await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        assert response.status_code == 403
        assert response.json()["detail"]["code"] == "account_not_linked"

    live(mongo_uri, test)


@pytest.mark.parametrize("missing", ["ledger", "identity", "bucket"])
def test_deleting_needs_the_ledger(mongo_uri, missing):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        if missing == "bucket":
            r.runtime.ledger = Ledger({REGION: "no-such-bucket"})
        response = await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        assert response.status_code == 503 and response.headers["retry-after"] == "5"
        assert response.json()["detail"]["code"] == "deletion_unavailable"
        account = await stored(r)
        assert account is not None and "deletion" not in account
        assert await r.runtime.db.outbox.count_documents({}) == 0

    live(mongo_uri, test, ledger=missing != "ledger", identity=missing != "identity")


@pytest.mark.parametrize("username", [USERNAME, None])
def test_a_user_deleted_in_cognito_has_the_account_deleted(mongo_uri, username):
    """DeleteUser with the person's own token (4.7): the next GET /me starts the deletion,
    once an admin call agrees the user is gone."""

    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r, username=username)
        fake.errors["get_user"] = idp.UserGone("UserNotFoundException")
        fake.errors["export_user"] = idp.UserGone("UserNotFoundException")
        fake.found = None
        assert (await r.http.get(ME, headers=auth_header())).status_code == 401
        account = await stored(r)
        assert account is not None and account["deletion"]["expected"] == list(PARTICIPANTS)
        rows = await r.runtime.db.outbox.find().to_list(None)
        assert [(x["event_type"], x["version"]) for x in rows] == [("user.deletion_requested", 2)]
        assert ledger_keys() == [f"deletions/{LOCATION}/{PARENT}"]

    live(mongo_uri, test)


@pytest.mark.parametrize("still_there", ["by_username", "by_email"])
def test_a_user_cognito_still_holds_isnt_deleted_on_get_users_word(mongo_uri, still_there):
    async def test(r: Running, fake: FakeIdentity) -> None:
        by_email = still_there == "by_email"
        await create_account(r, username=None if by_email else USERNAME)
        fake.errors["get_user"] = idp.UserGone("UserNotFoundException")
        fake.found = PoolUser(username=USERNAME, uid=PARENT)
        assert (await r.http.get(ME, headers=auth_header())).status_code == 401
        account = await stored(r)
        assert account is not None and "deletion" not in account
        assert await r.runtime.db.outbox.count_documents({}) == 0

    live(mongo_uri, test)


@pytest.mark.parametrize("failing", ["cognito", "ledger"])
def test_a_deletion_that_cant_start_on_get_me_is_logged(mongo_uri, caplog, failing):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        fake.errors["get_user"] = idp.UserGone("UserNotFoundException")
        fake.errors["export_user"] = (
            idp.IdentityUnavailable("boom")
            if failing == "cognito"
            else idp.UserGone("UserNotFoundException")
        )
        if failing == "ledger":
            r.runtime.ledger = Ledger({REGION: "no-such-bucket"})
        with caplog.at_level(logging.WARNING, logger="users.app.main"):
            assert (await r.http.get(ME, headers=auth_header())).status_code == 401
        account = await stored(r)
        assert account is not None and "deletion" not in account
        assert any("users.deletion.not_started" in m for m in caplog.messages)

    live(mongo_uri, test)


def test_nothing_moves_the_version_of_an_account_being_deleted(mongo_uri):
    """A request or command that read the account before its deletion started can't bump
    the version after: every confirmation would then count as late (deletion.confirm)."""

    async def test(r: Running, fake: FakeIdentity) -> None:
        from users.app import commands
        from users.app import main as users_main

        await create_account(r, username=None)
        before = await stored(r)
        assert before is not None
        assert (
            await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        ).status_code == 202
        started = await stored(r)
        assert started is not None
        await users_main._follow_email(r.runtime, before, "new@example.com")
        assert r.runtime.identity is not None
        context = commands.Context(r.runtime.db, r.runtime.identity, None)
        await commands._save_username(context, LOCATION, PARENT, "someone")
        await commands._set_locked(context, LOCATION, PARENT, True)
        after = await stored(r)
        assert after is not None
        assert after["version"] == started["version"]
        assert after["email"] == EMAIL and after["username"] is None and not after["locked"]

    live(mongo_uri, test)


def test_a_cognito_failure_doesnt_stop_the_deletion(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        fake.errors["disable"] = idp.IdentityUnavailable("boom")
        assert (
            await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        ).status_code == 202
        account = await stored(r)
        assert account is not None and account["deletion"]["cognito_disabled"] is False
        # The sweep retries it.
        del fake.errors["disable"]
        assert await deletion.sweep(Deleter.from_runtime(r.runtime), None) == 0
        account = await stored(r)
        assert account is not None and account["deletion"]["cognito_disabled"] is True

    live(mongo_uri, test)


def test_a_user_already_gone_from_cognito_is_disabled_by_definition(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        fake.errors["disable"] = idp.UserGone("UserNotFoundException")
        assert (
            await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        ).status_code == 202
        account = await stored(r)
        assert account is not None and account["deletion"]["cognito_disabled"] is True

    live(mongo_uri, test)


def test_a_missing_username_is_found_by_email_and_uid(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r, username=None)
        await create_account(r, OTHER, email="other@example.com", username=None)
        deleter = Deleter.from_runtime(r.runtime)
        fake.found = PoolUser("found-user", PARENT)
        account = await stored(r)
        assert account is not None
        await deletion.start(deleter, account)
        assert ("disable", LOCATION, "found-user") in fake.calls
        # A pool user with another uid isn't this account's: nothing is disabled.
        fake.calls.clear()
        other = await stored(r, OTHER)
        assert other is not None
        await deletion.start(deleter, other)
        assert [c[0] for c in fake.calls] == ["find_user"]

    live(mongo_uri, test)


def test_a_start_that_lost_a_race_returns_the_winners_record(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        account = await stored(r)
        assert account is not None
        deleter = Deleter.from_runtime(r.runtime)
        await deletion.start(deleter, dict(account))
        # The same account as read before the first start: it finds the deletion begun.
        again = await deletion.start(deleter, dict(account))
        assert again["deletion"]["expected"] == list(PARTICIPANTS)
        assert await r.runtime.db.outbox.count_documents({}) == 1

    live(mongo_uri, test)


def test_a_replay_start_writes_no_ledger_entry(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        account = await stored(r)
        assert account is not None
        await deletion.start(Deleter.from_runtime(r.runtime), account, ledger=False)
        assert ledger_keys() == []
        assert await r.runtime.db.outbox.count_documents({}) == 1

    live(mongo_uri, test)


def test_a_restart_cognito_refuses_is_retried_by_the_sweep(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        account = await stored(r)
        assert account is not None
        deleter = Deleter.from_runtime(r.runtime)
        started = await deletion.start(deleter, account)
        fake.errors["disable"] = idp.IdentityUnavailable("boom")
        again = await deletion.restart(deleter, started)
        assert again["deletion"]["cognito_disabled"] is False
        assert await r.runtime.db.outbox.count_documents({}) == 2
        del fake.errors["disable"]
        assert await deletion.sweep(deleter, None) == 0
        account = await stored(r)
        assert account is not None and account["deletion"]["cognito_disabled"] is True

    live(mongo_uri, test)


# ── confirmations and the finish ───────────────────────────────────────────────


def test_every_confirmation_then_the_account_goes_last(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        await create_profile(r)
        await create_account(r, OTHER, email="other@example.com")
        await create_profile(r, OTHER)
        await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        await seed_user_outbox(r.runtime.db, user_id=PARENT, child_id=None, other_user_id=OTHER)
        deleter = Deleter.from_runtime(r.runtime)
        *first, last = PARTICIPANTS
        for service in first:
            assert await deletion.confirm(deleter, confirmation(r, service)) is False
        assert await stored(r) is not None
        # A repeat changes nothing.
        assert await deletion.confirm(deleter, confirmation(r, first[0])) is False
        assert await deletion.confirm(deleter, confirmation(r, last)) is True

        assert fake.calls[-1] == ("delete_user", LOCATION, USERNAME)
        assert await stored(r) is None
        assert await r.runtime.db[USERS].find_one({"_id": PARENT}) is None
        assert await stored(r, OTHER) is not None
        assert await r.runtime.db[USERS].find_one({"_id": OTHER}) is not None
        tombstone = await r.runtime.db.tombstones.find_one({"_id": f"user:{PARENT}"})
        assert tombstone is not None and tombstone["version"] == 2
        assert await seeded_outbox_left(r.runtime.db) == {"other"}
        # A late confirmation is only logged.
        assert await deletion.confirm(deleter, confirmation(r, last)) is False

    live(mongo_uri, test)


def test_a_confirmation_from_before_a_restart_doesnt_count(mongo_uri):
    """After restart (an Atlas restore caught the deletion part-way), only the confirmations of
    the request sent again count: one left from before (a redrive, a slow queue) is dropped."""

    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        await create_profile(r)
        await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        deleter = Deleter.from_runtime(r.runtime)
        account = await stored(r)
        assert account is not None and account["version"] == 2
        restarted = await deletion.restart(deleter, account)
        assert restarted["version"] == 3

        for service in PARTICIPANTS:
            assert await deletion.confirm(deleter, confirmation(r, service, version=2)) is False
        account = await stored(r)
        assert account is not None and account["deletion"]["confirmed"] == []

        *first, last = PARTICIPANTS
        for service in first:
            assert await deletion.confirm(deleter, confirmation(r, service, version=3)) is False
        assert await deletion.confirm(deleter, confirmation(r, last, version=3)) is True
        assert await stored(r) is None

    live(mongo_uri, test)


def test_a_finish_after_cognito_already_lost_the_user(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        fake.errors["delete_user"] = idp.UserGone("UserNotFoundException")
        deleter = Deleter.from_runtime(r.runtime)
        for service in PARTICIPANTS:
            await deletion.confirm(deleter, confirmation(r, service))
        assert await stored(r) is None

    live(mongo_uri, test)


def test_a_finish_without_a_pool_skips_cognito(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        account = await stored(r)
        assert account is not None
        deleter = Deleter.from_runtime(r.runtime)
        await deletion.start(deleter, account, ledger=False)
        deleter.identity = None  # the pool was lost (6.6)
        for service in PARTICIPANTS:
            await deletion.confirm(deleter, confirmation(r, service))
        assert await stored(r) is None
        assert "delete_user" not in [c[0] for c in fake.calls]

    live(mongo_uri, test)


def test_a_finish_cognito_refuses_is_retried_by_the_sweep(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        fake.errors["delete_user"] = idp.IdentityUnavailable("boom")
        deleter = Deleter.from_runtime(r.runtime)
        *first, last = PARTICIPANTS
        for service in first:
            await deletion.confirm(deleter, confirmation(r, service))
        # Recorded, not raised: a retry would only take the message to the DLQ.
        assert await deletion.confirm(deleter, confirmation(r, last)) is False
        account = await stored(r)
        assert account is not None  # kept, so it can be finished
        assert last in account["deletion"]["confirmed"]
        assert await deletion.sweep(deleter, None) == 0  # failed again: not stuck yet
        del fake.errors["delete_user"]
        await deletion.sweep(deleter, None)
        assert await stored(r) is None

    live(mongo_uri, test)


# ── the sweep ──────────────────────────────────────────────────────────────────


def test_the_sweep_reports_a_deletion_stuck_for_a_day(mongo_uri, caplog):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        await create_account(r, OTHER, email="other@example.com")
        deleter = Deleter.from_runtime(r.runtime)
        for uid in (PARENT, OTHER):
            account = await stored(r, uid)
            assert account is not None
            await deletion.start(deleter, account)
        old = datetime.now(UTC) - timedelta(hours=25)
        await r.runtime.db[ACCOUNTS].update_one(
            {"_id": PARENT},
            {"$set": {"deletion.requested_at": old, "deletion.confirmed": ["children"]}},
        )
        with caplog.at_level(logging.ERROR, logger="users.app.deletion"):
            assert await deletion.sweep(deleter, [LOCATION]) == 1
        [line] = [m for m in caplog.messages if "users.deletion.stuck" in m]
        assert PARENT in line and "children" not in line.split("waiting_for=")[1]
        # Another region's locations aren't this sweep's.
        assert await deletion.sweep(deleter, ["eu"]) == 0

    live(mongo_uri, test)


def test_a_stuck_deletion_waiting_only_on_cognito(mongo_uri, caplog):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        await r.runtime.db[ACCOUNTS].update_one(
            {"_id": PARENT},
            {
                "$set": {
                    "deletion.requested_at": datetime.now(UTC) - timedelta(days=2),
                    "deletion.confirmed": list(PARTICIPANTS),
                }
            },
        )
        fake.errors["delete_user"] = idp.IdentityUnavailable("boom")
        with caplog.at_level(logging.ERROR, logger="users.app.deletion"):
            assert await deletion.sweep(Deleter.from_runtime(r.runtime), None) == 1
        assert any("waiting_for=cognito" in m for m in caplog.messages)

    live(mongo_uri, test)


def test_the_ledger_lists_every_entry_across_pages():
    pages = [
        {
            "Contents": [{"Key": "deletions/in/a"}],
            "IsTruncated": True,
            "NextContinuationToken": "t",
        },
        {"Contents": [{"Key": "deletions/in/b"}], "IsTruncated": False},
    ]
    sent: list[dict[str, Any]] = []

    class Client:
        def list_objects_v2(self, **kwargs: Any) -> dict[str, Any]:
            sent.append(kwargs)
            return pages[len(sent) - 1]

    ledger = Ledger(
        {REGION: "b"}, endpoint_url="http://moto:5000", client_factory=lambda *a, **k: Client()
    )
    assert asyncio.run(ledger.uids(REGION, "in")) == ["a", "b"]
    assert sent[1]["ContinuationToken"] == "t"
    assert not ledger.has("eu-west-1")
    with pytest.raises(Exception, match="no deletion ledger bucket"):
        asyncio.run(ledger.uids("eu-west-1", "eu"))


def test_the_email_stays_out_of_the_logs(mongo_uri, caplog):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        # The service's own loggers (pymongo's DEBUG lines echo documents, and aren't on in
        # any environment).
        with caplog.at_level(logging.DEBUG, logger="users"):
            await r.http.request("DELETE", ME, json=CONFIRM, headers=auth_header())
        assert caplog.records and EMAIL not in caplog.text

    live(mongo_uri, test)
