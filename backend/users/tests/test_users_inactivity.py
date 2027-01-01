"""Inactive accounts (docs/cognito-auth-plan.md decision 11): the warning after WARN_AFTER and the
deletion after DELETE_AFTER (users.app.inactivity), SES faked at its boundary (and Moto's for the
mailer itself), Cognito faked, Moto's S3 for the deletion ledger."""

from __future__ import annotations

import asyncio
import dataclasses
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import boto3
import pytest
from moto import mock_aws
from users_testkit import (
    EMAIL,
    LEDGER_BUCKET,
    LOCATION,
    OTHER,
    PARENT,
    REGION,
    FakeIdentity,
    FakeMailer,
    Running,
    auth_header,
    create_account,
    running,
)

from users import worker
from users.app import inactivity
from users.app.deletion import Deleter
from users.app.inactivity import DELETE_AFTER, MIN_NOTICE, WARN_AFTER
from users.app.mailer import Mailer, MailUnavailable
from users.app.store import ACCOUNTS

NOW = datetime(2026, 12, 28, 9, 0, tzinfo=UTC)
THIRD = "7b1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d"
FOURTH = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f"


def live(mongo_uri: str, test: Callable[[Running, Deleter, FakeMailer], Awaitable[None]]) -> None:
    mailer = FakeMailer()

    async def go() -> None:
        async with running(mongo_uri, FakeIdentity(), mailer=mailer) as r:
            await test(r, Deleter.from_runtime(r.runtime), mailer)

    asyncio.run(go())


async def stored(r: Running, uid: str = PARENT) -> dict[str, Any] | None:
    found: dict[str, Any] | None = await r.runtime.db[ACCOUNTS].find_one({"_id": uid})
    return found


def ledger_keys() -> list[str]:
    s3 = boto3.client("s3", region_name=REGION)
    return [o["Key"] for o in s3.list_objects_v2(Bucket=LEDGER_BUCKET).get("Contents", [])]


@pytest.mark.live_service
def test_an_account_unused_for_23_months_is_warned_once(mongo_uri):
    async def test(r: Running, deleter: Deleter, mailer: FakeMailer) -> None:
        idle = NOW - WARN_AFTER - timedelta(days=1)
        await create_account(r, last_seen_at=idle)
        await create_account(r, OTHER, email="recent@example.com",
                             last_seen_at=NOW - WARN_AFTER + timedelta(days=10))  # fmt: skip
        # Invited and never seen: counted from the invitation.
        await create_account(r, THIRD, email="never@example.com", invited_at=idle)
        # Locked (a restriction, Article 18): left alone.
        await create_account(r, FOURTH, email="locked@example.com", locked=True,
                             last_seen_at=idle)  # fmt: skip
        counts = await inactivity.run(deleter, mailer, [LOCATION, "us"], now=NOW)
        assert counts == {"warned": 2, "deleted": 0}
        assert sorted(to for _, to, _, _ in mailer.sent) == [EMAIL, "never@example.com"]
        region, _, subject, text = mailer.sent[0]
        assert region == REGION and subject == inactivity.SUBJECT
        assert f"{NOW + MIN_NOTICE:%d %B %Y}" in text
        account = await stored(r)
        assert account is not None and account["inactivity_warned_at"] == NOW
        recent = await stored(r, OTHER)
        assert recent is not None and recent.get("inactivity_warned_at") is None
        # Once per idle spell.
        assert await inactivity.run(deleter, mailer, [LOCATION], now=NOW + timedelta(days=1)) == {
            "warned": 0, "deleted": 0,
        }  # fmt: skip
        assert len(mailer.sent) == 2

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_warned_account_unused_for_24_months_is_deleted_after_the_notice(mongo_uri):
    async def test(r: Running, deleter: Deleter, mailer: FakeMailer) -> None:
        long_idle = NOW - DELETE_AFTER - timedelta(days=60)
        # Warned 10 days ago: the notice hasn't run out, however long it's been idle.
        await create_account(
            r, last_seen_at=long_idle, inactivity_warned_at=NOW - timedelta(days=10)
        )
        assert await inactivity.delete(deleter, LOCATION, NOW) == 0
        later = NOW + MIN_NOTICE
        assert await inactivity.run(deleter, mailer, [LOCATION], now=later) == {
            "warned": 0, "deleted": 1,
        }  # fmt: skip
        account = await stored(r)
        assert account is not None and account["inactive_deletion_at"] == later
        assert account["deletion"]["expected"]  # the usual deletion (4.9)
        assert ledger_keys() == [f"deletions/{LOCATION}/{PARENT}"]
        assert mailer.sent == []  # warned before; nothing more is sent
        # Started once: a later pass finds nothing.
        assert await inactivity.delete(deleter, LOCATION, later + timedelta(hours=1)) == 0

    live(mongo_uri, test)


@pytest.mark.live_service
def test_coming_back_clears_the_warning(mongo_uri):
    async def test(r: Running, deleter: Deleter, mailer: FakeMailer) -> None:
        idle = datetime.now(UTC) - DELETE_AFTER - timedelta(days=1)
        warned = datetime.now(UTC) - MIN_NOTICE - timedelta(days=1)
        await create_account(r, last_seen_at=idle, inactivity_warned_at=warned)
        assert (await r.http.get("/api/v1/users/me", headers=auth_header())).status_code == 200
        account = await stored(r)
        assert account is not None and account["inactivity_warned_at"] is None
        assert account["last_seen_at"] > idle
        assert await inactivity.run(deleter, mailer, [LOCATION]) == {"warned": 0, "deleted": 0}

    live(mongo_uri, test)


@pytest.mark.live_service
def test_an_account_back_since_the_read_isnt_deleted(mongo_uri, monkeypatch):
    async def test(r: Running, deleter: Deleter, mailer: FakeMailer) -> None:
        idle = NOW - DELETE_AFTER - timedelta(days=1)
        await create_account(r, last_seen_at=idle, inactivity_warned_at=NOW - MIN_NOTICE)
        accounts = r.runtime.db[ACCOUNTS]
        real_find = accounts.find

        def find_then_come_back(*args: Any, **kwargs: Any) -> Any:
            cursor = real_find(*args, **kwargs)
            real_to_list = cursor.to_list

            async def to_list(length: int | None = None) -> list[dict[str, Any]]:
                found = await real_to_list(length)
                # The parent opens the app just after the rule read the account.
                await accounts.update_one({"_id": PARENT}, {"$set": {"last_seen_at": NOW}})
                return found

            cursor.to_list = to_list
            return cursor

        class Db:
            def __getitem__(self, name: str) -> Any:
                if name == ACCOUNTS:
                    proxy = type("Accounts", (), {})()
                    proxy.find = find_then_come_back
                    proxy.find_one_and_update = accounts.find_one_and_update
                    return proxy
                return r.runtime.db[name]

        racing = dataclasses.replace(deleter, db=Db())  # type: ignore[arg-type]
        assert await inactivity.delete(racing, LOCATION, NOW) == 0
        account = await stored(r)
        assert account is not None
        assert "inactive_deletion_at" not in account and "deletion" not in account
        assert ledger_keys() == []

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_decided_deletion_is_retried_and_a_failed_warning_sent_again(mongo_uri):
    async def test(r: Running, deleter: Deleter, mailer: FakeMailer) -> None:
        idle = NOW - DELETE_AFTER - timedelta(days=1)
        await create_account(r, last_seen_at=idle, inactivity_warned_at=NOW - MIN_NOTICE)
        await create_account(r, OTHER, email="other@example.com", last_seen_at=idle)
        no_ledger = dataclasses.replace(deleter, ledger=None)
        mailer.fail = True
        assert await inactivity.run(no_ledger, mailer, [LOCATION], now=NOW) == {
            "warned": 0, "deleted": 0,
        }  # fmt: skip
        account = await stored(r)
        assert account is not None and account["inactive_deletion_at"] == NOW
        assert "deletion" not in account
        other = await stored(r, OTHER)
        assert other is not None and other.get("inactivity_warned_at") is None
        # Decided stays decided: even back now, the next pass starts it.
        await r.runtime.db[ACCOUNTS].update_one({"_id": PARENT}, {"$set": {"last_seen_at": NOW}})
        mailer.fail = False
        later = NOW + timedelta(hours=1)
        assert await inactivity.run(deleter, mailer, [LOCATION], now=later) == {
            "warned": 1, "deleted": 1,
        }  # fmt: skip
        account = await stored(r)
        assert account is not None and "deletion" in account

    live(mongo_uri, test)


@pytest.mark.live_service
def test_without_a_mailer_nothing_is_warned_or_deleted(mongo_uri):
    async def test(r: Running, deleter: Deleter, mailer: FakeMailer) -> None:
        idle = NOW - DELETE_AFTER - timedelta(days=60)
        await create_account(r, last_seen_at=idle, inactivity_warned_at=NOW - MIN_NOTICE)
        assert await inactivity.run(deleter, None, [LOCATION], now=NOW) == {
            "warned": 0, "deleted": 0,
        }  # fmt: skip
        account = await stored(r)
        assert account is not None and "deletion" not in account

    live(mongo_uri, test)


@pytest.mark.live_service
def test_the_worker_runs_the_rule_and_survives_a_failing_pass(mongo_uri, monkeypatch):
    async def test(r: Running, deleter: Deleter, mailer: FakeMailer) -> None:
        await create_account(r, last_seen_at=datetime.now(UTC) - WARN_AFTER - timedelta(days=1))
        stop = asyncio.Event()
        calls: list[list[str]] = []
        real_run = inactivity.run

        async def flaky(d: Deleter, m: Mailer | None, locations: list[str]) -> dict[str, int]:
            calls.append(locations)
            if len(calls) == 1:
                raise RuntimeError("Mongo away")
            stop.set()
            return await real_run(d, m, locations)

        monkeypatch.setattr(worker.inactivity, "run", flaky)
        await asyncio.wait_for(worker.inactivity_rule(r.runtime, stop, interval=0.01), 5)
        # Locally, every location the pools serve.
        assert calls == [["in", "eu"], ["in", "eu"]]
        assert [to for _, to, _, _ in mailer.sent] == [EMAIL]

    live(mongo_uri, test)


# ── the mailer, against Moto's SES ─────────────────────────────────────────────


def test_the_mailer_sends_from_the_regions_ses(fake_aws_credentials):
    with mock_aws():
        ses = boto3.client("sesv2", region_name="eu-west-1")
        ses.create_email_identity(EmailIdentity="example.com")
        ses.create_configuration_set(ConfigurationSetName="superpower-test-cognito")
        mailer = Mailer(
            "Superpower <no-reply@example.com>", configuration_set="superpower-test-cognito"
        )
        asyncio.run(mailer.send("eu-west-1", "jane@example.com", "Subject", "Text"))
        sent = boto3.client("ses", region_name="eu-west-1").get_send_statistics()
        assert sum(p["DeliveryAttempts"] for p in sent["SendDataPoints"]) == 1
        # Another region has no verified identity: SES refuses.
        with pytest.raises(MailUnavailable):
            asyncio.run(mailer.send("ap-south-1", "jane@example.com", "Subject", "Text"))


def test_a_mailer_needs_a_sender():
    with pytest.raises(ValueError, match="MAIL_FROM"):
        Mailer("")


def test_the_mailer_keeps_a_client_per_region_and_the_local_endpoint():
    made: list[tuple[str, dict[str, Any]]] = []
    sent: list[dict[str, Any]] = []

    class Client:
        def send_email(self, **message: Any) -> None:
            sent.append(message)

    def factory(service: str, **options: Any) -> Client:
        made.append((service, options))
        return Client()

    mailer = Mailer("a@example.com", endpoint_url="http://moto:5000", client_factory=factory)

    async def go() -> None:
        await mailer.send("eu-west-1", "x@example.com", "S", "T")
        await mailer.send("eu-west-1", "y@example.com", "S", "T")

    asyncio.run(go())
    assert made == [("sesv2", {"region_name": "eu-west-1", "endpoint_url": "http://moto:5000"})]
    assert [m["Destination"]["ToAddresses"] for m in sent] == [["x@example.com"], ["y@example.com"]]
    assert "ConfigurationSetName" not in sent[0]  # none given


@pytest.mark.live_service
def test_one_accounts_failure_doesnt_stop_the_others(mongo_uri, monkeypatch):
    async def test(r: Running, deleter: Deleter, mailer: FakeMailer) -> None:
        idle = NOW - DELETE_AFTER - timedelta(days=1)
        for uid, email in ((PARENT, EMAIL), (OTHER, "other@example.com")):
            await create_account(r, uid, email=email, last_seen_at=idle,
                                 inactivity_warned_at=NOW - MIN_NOTICE)  # fmt: skip
        for uid, email in ((THIRD, "third@example.com"), (FOURTH, "fourth@example.com")):
            await create_account(r, uid, email=email, last_seen_at=NOW - WARN_AFTER)
        real_start = inactivity.deletion.start
        real_send = mailer.send

        async def start(d: Deleter, account: dict[str, Any], **kw: Any) -> dict[str, Any]:
            if account["_id"] == PARENT:
                raise RuntimeError("the transaction keeps conflicting")
            return await real_start(d, account, **kw)

        async def send(region: str, to: str, subject: str, text: str) -> None:
            if to == "third@example.com":
                raise RuntimeError("unexpected")
            await real_send(region, to, subject, text)

        monkeypatch.setattr(inactivity.deletion, "start", start)
        monkeypatch.setattr(mailer, "send", send)
        assert await inactivity.run(deleter, mailer, [LOCATION], now=NOW) == {
            "warned": 1, "deleted": 1,
        }  # fmt: skip
        failed, done = await stored(r, PARENT), await stored(r, OTHER)
        assert failed is not None and "deletion" not in failed
        assert failed["inactive_deletion_at"] == NOW  # decided: retried on the next pass
        assert done is not None and "deletion" in done
        third, fourth = await stored(r, THIRD), await stored(r, FOURTH)
        assert third is not None and third.get("inactivity_warned_at") is None
        assert fourth is not None and fourth["inactivity_warned_at"] == NOW

    live(mongo_uri, test)
