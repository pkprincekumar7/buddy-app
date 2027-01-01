"""Withdrawing a consent (docs/cognito-auth-plan.md 4.8): `DELETE
/users/me/consents/child_data` and `/ai_processing` (users.app.withdrawal, docs/compliance.md
C-05), with Cognito faked at its boundary."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any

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
from users.app import withdrawal
from users.app.consents import CURRENT_VERSIONS
from users.app.store import ACCOUNTS

pytestmark = pytest.mark.live_service

ME = "/api/v1/users/me"
WITHDRAW = f"{ME}/consents/child_data"
WITHDRAW_AI = f"{ME}/consents/ai_processing"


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
        assert {c["type"] for c in account["consents"]} == {"terms", "privacy", "ai_processing"}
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


def test_withdrawing_ai_processing_stops_the_ai_and_deletes_nothing(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await onboarded(r)
        before = await stored(r)
        fake.calls.clear()
        started = datetime.now(UTC)
        response = await r.http.delete(WITHDRAW_AI, headers=auth_header())
        assert response.status_code == 202
        # Cognito first, as for child_data: every AI call needs the `onboarded` claim.
        assert fake.calls[0] == ("set_onboarded", LOCATION, USERNAME, False)
        assert fake.calls[-1] == ("set_onboarded", LOCATION, USERNAME, False)
        account = await stored(r)
        assert account["onboarded_at"] is None
        assert {c["type"] for c in account["consents"]} == {"terms", "privacy", "child_data"}
        (withdrawal,) = account["consent_withdrawals"]
        assert withdrawal["type"] == "ai_processing"
        assert withdrawal["version"] == CURRENT_VERSIONS["ai_processing"]
        assert withdrawal["withdrawn_at"] >= started - timedelta(seconds=1)
        assert account["version"] == before["version"] + 1
        # No event: the children and their data stay.
        assert await r.runtime.db.outbox.count_documents({}) == 0
        again = await r.http.delete(WITHDRAW_AI, headers=auth_header(onboarded=False))
        assert again.status_code == 202
        assert len((await stored(r))["consent_withdrawals"]) == 1
        # Giving permission again is the first-run step again, with every consent.
        response = await r.http.put(
            f"{ME}/onboarding", json=onboarding(), headers=auth_header(onboarded=False)
        )
        assert response.status_code == 200
        assert {c["type"] for c in (await stored(r))["consents"]} == set(CURRENT_VERSIONS)

    live(mongo_uri, test)


def test_only_child_data_and_ai_processing_can_be_withdrawn_on_their_own(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await onboarded(r)
        with pytest.raises(ValueError, match="terms"):
            await withdrawal.withdraw(r.runtime, await stored(r), datetime.now(UTC), "terms")
        response = await r.http.delete(f"{ME}/consents/terms", headers=auth_header())
        assert response.status_code == 404  # no route: the terms go with the account only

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


def test_a_withdrawal_racing_the_first_run_step_leaves_the_attribute_false(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await onboarded(r)
        real = fake.set_onboarded

        async def withdrawn_meanwhile(location: str, username: str, onboarded: bool) -> None:
            await real(location, username, onboarded)
            if onboarded:  # the withdrawal's record lands after this write
                await withdrawal.withdraw(r.runtime, await stored(r), datetime.now(UTC))

        fake.set_onboarded = withdrawn_meanwhile
        fake.calls.clear()
        response = await r.http.put(
            f"{ME}/onboarding", json=onboarding(), headers=auth_header(onboarded=True)
        )
        assert response.status_code == 200
        assert response.json()["onboarded"] is False
        assert fake.calls[-1] == ("set_onboarded", LOCATION, USERNAME, False)
        assert (await stored(r))["onboarded_at"] is None

    live(mongo_uri, test)


def test_a_first_run_step_finished_during_a_withdrawal_keeps_the_attribute_true(mongo_uri):
    """The step ran between the withdrawal's record and its last attribute write: that write
    follows the record (onboarded again), so tokens and record agree."""

    async def test(r: Running, fake: FakeIdentity) -> None:
        await onboarded(r)
        real = withdrawal.withdraw

        async def then_the_step(*args: Any, **kwargs: Any) -> bool:
            done = await real(*args, **kwargs)
            response = await r.http.put(
                f"{ME}/onboarding", json=onboarding(), headers=auth_header(onboarded=False)
            )
            assert response.status_code == 200
            return done

        withdrawal.withdraw = then_the_step
        try:
            fake.calls.clear()
            assert (await r.http.delete(WITHDRAW, headers=auth_header())).status_code == 202
        finally:
            withdrawal.withdraw = real
        assert fake.calls[-1] == ("set_onboarded", LOCATION, USERNAME, True)
        assert (await stored(r))["onboarded_at"] is not None

    live(mongo_uri, test)


def test_the_withdrawal_writes_the_attribute_again_after_its_record(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await onboarded(r)
        fake.calls.clear()
        assert (await r.http.delete(WITHDRAW, headers=auth_header())).status_code == 202
        writes = [c for c in fake.calls if c[0] == "set_onboarded"]
        assert writes == [("set_onboarded", LOCATION, USERNAME, False)] * 2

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
