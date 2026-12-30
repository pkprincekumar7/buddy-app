"""Withdrawing child_data consent (docs/cognito-auth-plan.md 4.8): `DELETE
/users/me/consents/child_data` (users.app.withdrawal), with Cognito faked at its boundary."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

import pytest
from users_testkit import (
    LOCATION,
    PARENT,
    USERNAME,
    FakeIdentity,
    Running,
    auth_header,
    create_account,
    onboarding,
    running,
)

from users.app import identity as idp
from users.app.consents import CURRENT_VERSIONS
from users.app.store import ACCOUNTS

pytestmark = pytest.mark.live_service

ME = "/api/v1/users/me"
WITHDRAW = f"{ME}/consents/child_data"


def live(mongo_uri: str, test: Callable[[Running, FakeIdentity], Awaitable[None]]) -> None:
    fake = FakeIdentity()

    async def go() -> None:
        async with running(mongo_uri, fake) as r:
            await test(r, fake)

    asyncio.run(go())


async def onboarded(r: Running) -> None:
    await create_account(r)
    response = await r.http.put(
        f"{ME}/onboarding", json=onboarding(), headers=auth_header(onboarded=False)
    )
    assert response.status_code == 200, response.text


async def stored(r: Running) -> dict:
    doc = await r.runtime.db[ACCOUNTS].find_one({"_id": PARENT, "location": LOCATION})
    assert doc is not None
    return doc


def test_withdrawing_child_data_consent_keeps_the_account(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await onboarded(r)
        before = await stored(r)
        fake.calls.clear()
        started = datetime.now(UTC)
        response = await r.http.delete(WITHDRAW, headers=auth_header())
        assert response.status_code == 202
        # Cognito first: from the next refresh the token lacks `onboarded`.
        assert fake.calls[-1] == ("set_onboarded", LOCATION, USERNAME, False)
        account = await stored(r)
        assert account["onboarded_at"] is None
        assert {c["type"] for c in account["consents"]} == {"terms", "privacy"}
        (withdrawal,) = account["consent_withdrawals"]
        assert withdrawal["type"] == "child_data"
        assert withdrawal["version"] == CURRENT_VERSIONS["child_data"]
        assert withdrawal["withdrawn_at"] >= started - timedelta(seconds=1)
        assert account["version"] == before["version"] + 1
        (row,) = await r.runtime.db.outbox.find().to_list(None)
        assert (row["event_type"], row["aggregate_id"], row["version"]) == (
            "user.child_data_withdrawn", PARENT, account["version"],
        )  # fmt: skip
        ms = row["payload"]["withdrawn_at_ms"]
        assert ms == int(withdrawal["withdrawn_at"].timestamp() * 1000)
        # The account and the sign-in stay: back at the first-run step.
        me = await r.http.get(ME, headers=auth_header(onboarded=False))
        assert me.status_code == 200 and me.json()["onboarded"] is False

    live(mongo_uri, test)


def test_withdrawing_is_safe_to_repeat_and_consenting_again_is_the_first_run_step(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await onboarded(r)
        assert (await r.http.delete(WITHDRAW, headers=auth_header())).status_code == 202
        again = await r.http.delete(WITHDRAW, headers=auth_header(onboarded=False))
        assert again.status_code == 202
        assert await r.runtime.db.outbox.count_documents({}) == 1  # one withdrawal, one event
        assert len((await stored(r))["consent_withdrawals"]) == 1
        fake.calls.clear()
        response = await r.http.put(
            f"{ME}/onboarding", json=onboarding(), headers=auth_header(onboarded=False)
        )
        assert response.status_code == 200
        assert ("set_onboarded", LOCATION, USERNAME, True) in fake.calls
        account = await stored(r)
        assert account["onboarded_at"] is not None
        assert {c["type"] for c in account["consents"]} == set(CURRENT_VERSIONS)
        assert len(account["consent_withdrawals"]) == 1  # the evidence stays

    live(mongo_uri, test)


def test_a_cognito_failure_changes_nothing(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await onboarded(r)
        before = await stored(r)
        fake.errors["set_onboarded"] = idp.IdentityUnavailable("down")
        response = await r.http.delete(WITHDRAW, headers=auth_header())
        assert response.status_code == 503
        assert response.json()["detail"]["code"] == "identity_unavailable"
        assert await stored(r) == before
        assert await r.runtime.db.outbox.count_documents({}) == 0

    live(mongo_uri, test)


def test_withdrawing_needs_a_linked_account_that_isnt_being_deleted(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        missing = await r.http.delete(WITHDRAW, headers=auth_header())
        assert missing.status_code == 403
        await create_account(r, deletion={"requested_at": datetime.now(UTC), "expected": [],
                                          "confirmed": [], "cognito_disabled": True})  # fmt: skip
        assert (await r.http.delete(WITHDRAW, headers=auth_header())).status_code == 401
        assert (await r.http.delete(WITHDRAW)).status_code == 401
        assert fake.calls == []

    live(mongo_uri, test)
