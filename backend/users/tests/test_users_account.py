"""users' account routes (docs/cognito-auth-plan.md 4.4, 4.7, 4.8): `GET /me`, the first-run
step, the email change, sign out everywhere and the email-code MFA, with Cognito faked at its
boundary."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from users_testkit import (
    EMAIL,
    LOCATION,
    OTHER,
    PARENT,
    TOTP_SECRET,
    USERNAME,
    FakeIdentity,
    Running,
    auth_header,
    create_account,
    create_profile,
    onboarding,
    running,
)

from common.authz import Caller
from common.events import tombstone_key, write_tombstone
from users.app import identity as idp
from users.app import main
from users.app.consents import CURRENT_VERSIONS
from users.app.store import ACCOUNTS, USERS

pytestmark = pytest.mark.live_service

ME = "/api/v1/users/me"
NEW = auth_header(onboarded=False)


def live(
    mongo_uri: str,
    test: Callable[[Running, FakeIdentity], Awaitable[None]],
    *,
    identity: bool = True,
) -> None:
    fake = FakeIdentity()

    async def go() -> None:
        async with running(mongo_uri, fake if identity else None) as r:
            await test(r, fake)

    asyncio.run(go())


async def account(r: Running, uid: str = PARENT) -> dict[str, Any]:
    doc = await r.runtime.db[ACCOUNTS].find_one({"_id": uid, "location": LOCATION})
    assert doc is not None
    return doc


# ── GET /me ────────────────────────────────────────────────────────────────────


def test_me_before_the_first_run_step(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        response = await r.http.get(ME, headers=NEW)
        assert response.status_code == 200
        assert response.json() == {
            "id": PARENT,
            "location": LOCATION,
            "email": EMAIL,
            "onboarded": False,
            "country_code": None,
            "consents": [],
            "consent_versions": CURRENT_VERSIONS,
            "profile": None,
            "preferences": None,
        }
        assert (await account(r))["last_seen_at"] is not None

    live(mongo_uri, test)


def test_me_without_an_account_record_is_not_linked(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        response = await r.http.get(ME, headers=NEW)
        assert response.status_code == 403
        assert response.json()["detail"]["code"] == "account_not_linked"
        assert (await r.http.get(ME)).status_code == 401

    live(mongo_uri, test)


def test_me_records_last_seen_once_a_day(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        recent = datetime.now(UTC) - timedelta(hours=2)
        old = datetime.now(UTC) - timedelta(days=2)
        await create_account(r, last_seen_at=recent)
        await r.http.get(ME, headers=NEW)
        assert abs((await account(r))["last_seen_at"] - recent) < timedelta(seconds=1)
        await r.runtime.db[ACCOUNTS].update_one({"_id": PARENT}, {"$set": {"last_seen_at": old}})
        await r.http.get(ME, headers=NEW)
        assert (await account(r))["last_seen_at"] > recent

    live(mongo_uri, test)


def test_me_follows_cognitos_verified_email(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        fake.email, fake.email_verified = "New@Example.com", False
        assert (await r.http.get(ME, headers=NEW)).json()["email"] == EMAIL
        fake.email_verified = True
        assert (await r.http.get(ME, headers=NEW)).json()["email"] == "new@example.com"
        stored = await account(r)
        assert stored["email"] == "new@example.com" and stored["version"] == 2

    live(mongo_uri, test)


def test_me_keeps_the_email_another_account_holds(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        await create_account(r, OTHER, email="taken@example.com")
        fake.email = "taken@example.com"
        assert (await r.http.get(ME, headers=NEW)).json()["email"] == EMAIL

    live(mongo_uri, test)


def test_me_when_cognito_refuses_the_token_or_cant_answer(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        fake.errors["get_user"] = idp.NotAuthorized("NotAuthorizedException")
        assert (await r.http.get(ME, headers=NEW)).status_code == 401
        fake.errors["get_user"] = idp.UserGone("UserNotFoundException")
        assert (await r.http.get(ME, headers=NEW)).status_code == 401
        # Unreachable: the app still starts, with the stored email.
        fake.errors["get_user"] = idp.IdentityUnavailable("boom")
        response = await r.http.get(ME, headers=NEW)
        assert response.status_code == 200 and response.json()["email"] == EMAIL

    live(mongo_uri, test)


def test_me_without_cognito_configured_shows_the_stored_record(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        assert (await r.http.get(ME, headers=NEW)).json()["email"] == EMAIL

    live(mongo_uri, test, identity=False)


# ── the first-run step ─────────────────────────────────────────────────────────


def test_the_first_run_step_creates_the_profile_and_sets_the_attribute(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        response = await r.http.put(f"{ME}/onboarding", json=onboarding(), headers=NEW)
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["onboarded"] is True and body["country_code"] == "IN"
        assert body["profile"]["first_name"] == "Jane"
        assert body["preferences"] == {"tts_enabled": True}
        assert {c["type"]: c["version"] for c in body["consents"]} == CURRENT_VERSIONS
        stored = await account(r)
        assert stored["onboarded_at"] is not None and stored["adult_confirmed_at"] is not None
        assert fake.calls[-1] == ("set_onboarded", LOCATION, USERNAME, True)
        # With the new token's claim, the gated routes open.
        profile = await r.http.get(f"/api/v1/users/{PARENT}/profile", headers=auth_header())
        assert profile.status_code == 200

    live(mongo_uri, test)


def test_the_first_run_step_is_safe_to_repeat(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        first = await r.http.put(f"{ME}/onboarding", json=onboarding(), headers=NEW)
        again = await r.http.put(
            f"{ME}/onboarding", json=onboarding(first_name="Other"), headers=NEW
        )
        assert again.status_code == 200
        assert again.json()["profile"]["first_name"] == "Jane"
        assert again.json()["consents"] == first.json()["consents"]
        assert [c[0] for c in fake.calls].count("set_onboarded") == 2

    live(mongo_uri, test)


def test_the_first_run_step_keeps_an_existing_profile(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        await create_profile(r, first_name="Existing")
        response = await r.http.put(f"{ME}/onboarding", json=onboarding(), headers=NEW)
        assert response.json()["profile"]["first_name"] == "Existing"

    live(mongo_uri, test)


@pytest.mark.parametrize(
    ("changes", "status", "code"),
    [
        ({"country_code": "RU"}, 403, "country_not_supported"),
        ({"country_code": "FR"}, 422, "country_not_in_location"),
        ({"consents": [{"type": "terms", "version": CURRENT_VERSIONS["terms"]}]}, 422,
         "consents_required"),
        ({"consents": [{"type": "terms", "version": CURRENT_VERSIONS["terms"]}] * 3}, 422,
         "consents_required"),
        ({"consents": [{"type": t, "version": "2000-01-01"} for t in CURRENT_VERSIONS]}, 409,
         "consent_outdated"),
    ],
)  # fmt: skip
def test_the_first_run_step_refuses(mongo_uri, changes, status, code):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        response = await r.http.put(f"{ME}/onboarding", json=onboarding(**changes), headers=NEW)
        assert response.status_code == status
        assert response.json()["detail"]["code"] == code
        assert (await account(r))["onboarded_at"] is None
        assert await r.runtime.db[USERS].count_documents({}) == 0

    live(mongo_uri, test)


def test_the_first_run_step_validates_its_body(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        for body in (
            onboarding(adult_and_guardian=False),
            onboarding(country_code="in"),
            onboarding(extra="x"),
            onboarding(first_name=""),
        ):
            response = await r.http.put(f"{ME}/onboarding", json=body, headers=NEW)
            assert response.status_code == 422

    live(mongo_uri, test)


def test_the_first_run_step_retries_the_attribute_after_cognito_fails(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        fake.errors["set_onboarded"] = idp.IdentityUnavailable("boom")
        failed = await r.http.put(f"{ME}/onboarding", json=onboarding(), headers=NEW)
        assert failed.status_code == 503
        assert failed.json()["detail"]["code"] == "identity_unavailable"
        assert (await account(r))["onboarded_at"] is not None  # the record is kept
        del fake.errors["set_onboarded"]
        retried = await r.http.put(f"{ME}/onboarding", json=onboarding(), headers=NEW)
        assert retried.status_code == 200

    live(mongo_uri, test)


def test_the_first_run_step_finds_a_missing_username(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r, username=None)
        response = await r.http.put(f"{ME}/onboarding", json=onboarding(), headers=NEW)
        assert response.status_code == 200
        assert (await account(r))["username"] == USERNAME
        assert fake.calls[-1] == ("set_onboarded", LOCATION, USERNAME, True)

    live(mongo_uri, test)


def test_the_first_run_step_refuses_a_deleted_account(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        await write_tombstone(
            r.runtime.db, tombstone_key("user", PARENT), location=LOCATION, version=1
        )
        response = await r.http.put(f"{ME}/onboarding", json=onboarding(), headers=NEW)
        assert response.status_code == 401
        assert await r.runtime.db[USERS].count_documents({}) == 0

    live(mongo_uri, test)


def test_the_first_run_step_needs_cognito(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        response = await r.http.put(f"{ME}/onboarding", json=onboarding(), headers=NEW)
        assert response.status_code == 503 and response.headers["retry-after"] == "5"

    live(mongo_uri, test, identity=False)


def test_a_first_run_step_that_lost_a_race_shows_the_winners_record(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        # Another request set onboarded_at between this one's read and its write.
        await create_account(r, onboarded_at=datetime.now(UTC), country_code="IN")
        caller = Caller(PARENT, LOCATION, 0, onboarded=False)
        body = main.OnboardingIn.model_validate(onboarding(country_code="IN"))
        stored = await main._onboard(r.runtime, caller, body)
        assert stored["consents"] == []  # the winner's, not this request's

    live(mongo_uri, test)


# ── the sign-in email ──────────────────────────────────────────────────────────


def test_changing_the_email_asks_cognito_for_a_code(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        response = await r.http.post(f"{ME}/email", json={"email": "New@Example.com"}, headers=NEW)
        assert response.status_code == 202
        assert fake.calls[-1] == ("change_email", LOCATION, "new@example.com")
        assert (await account(r))["email"] == EMAIL  # until it's verified

    live(mongo_uri, test)


@pytest.mark.parametrize(
    ("error", "status", "code"),
    [
        (idp.AlreadyExists("AliasExistsException"), 409, "email_in_use"),
        (idp.InvalidInput("InvalidParameterException"), 422, "invalid_email"),
        (idp.TooManyRequests("LimitExceededException"), 429, None),
        (idp.NotAuthorized("NotAuthorizedException"), 401, None),
        (idp.IdentityUnavailable("boom"), 503, "identity_unavailable"),
    ],
)
def test_changing_the_email_when_cognito_refuses(mongo_uri, error, status, code):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        fake.errors["change_email"] = error
        response = await r.http.post(f"{ME}/email", json={"email": "n@example.com"}, headers=NEW)
        assert response.status_code == status
        if code:
            assert response.json()["detail"]["code"] == code

    live(mongo_uri, test)


def test_changing_to_something_that_isnt_an_email(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        response = await r.http.post(f"{ME}/email", json={"email": "not an email"}, headers=NEW)
        assert response.status_code == 422
        assert response.json()["detail"]["code"] == "invalid_email"
        assert fake.calls == []

    live(mongo_uri, test)


def test_verifying_the_new_email_makes_it_the_records(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        fake.email = "new@example.com"
        response = await r.http.post(f"{ME}/email/verify", json={"code": "123456"}, headers=NEW)
        assert response.status_code == 200 and response.json() == {"email": "new@example.com"}
        assert ("verify_email", LOCATION, "123456") in fake.calls
        assert (await account(r))["email"] == "new@example.com"

    live(mongo_uri, test)


def test_verifying_keeps_the_old_email_while_cognito_hasnt_verified(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        fake.email, fake.email_verified = "new@example.com", False
        response = await r.http.post(f"{ME}/email/verify", json={"code": "123456"}, headers=NEW)
        assert response.json() == {"email": EMAIL}

    live(mongo_uri, test)


@pytest.mark.parametrize(
    ("error", "status", "code"),
    [
        (idp.InvalidCode("CodeMismatchException"), 422, "invalid_code"),
        (idp.CodeExpired("ExpiredCodeException"), 422, "code_expired"),
        (idp.TooManyRequests("TooManyFailedAttemptsException"), 429, None),
        (idp.IdentityUnavailable("boom"), 503, "identity_unavailable"),
    ],
)
def test_verifying_when_cognito_refuses(mongo_uri, error, status, code):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        fake.errors["verify_email"] = error
        response = await r.http.post(f"{ME}/email/verify", json={"code": "123456"}, headers=NEW)
        assert response.status_code == status
        if code:
            assert response.json()["detail"]["code"] == code

    live(mongo_uri, test)


def test_a_verification_code_is_six_digits(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        for code in ("12345", "abcdef", "1234567"):
            response = await r.http.post(f"{ME}/email/verify", json={"code": code}, headers=NEW)
            assert response.status_code == 422

    live(mongo_uri, test)


# ── sign out everywhere ────────────────────────────────────────────────────────


def test_signing_out_everywhere(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        response = await r.http.post(f"{ME}/signout-everywhere", headers=NEW)
        assert response.status_code == 204
        assert fake.calls == [("sign_out_user_everywhere", LOCATION, USERNAME)]
        fake.errors["sign_out_user_everywhere"] = idp.NotAuthorized("NotAuthorizedException")
        assert (await r.http.post(f"{ME}/signout-everywhere", headers=NEW)).status_code == 401

    live(mongo_uri, test)


# ── MFA (phase 3) ──────────────────────────────────────────────────────────────


def test_reading_and_setting_email_mfa(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        response = await r.http.get(f"{ME}/mfa", headers=NEW)
        assert response.status_code == 200 and response.json() == {"email": False, "totp": False}
        response = await r.http.put(f"{ME}/mfa", json={"email": True}, headers=NEW)
        assert response.status_code == 200 and response.json() == {"email": True, "totp": False}
        assert (await r.http.get(f"{ME}/mfa", headers=NEW)).json() == {"email": True, "totp": False}
        # The authenticator app stays as it is.
        fake.totp_mfa = True
        assert (await r.http.put(f"{ME}/mfa", json={"email": False}, headers=NEW)).json() == {
            "email": False,
            "totp": True,
        }
        assert fake.calls == [
            ("get_mfa", LOCATION, USERNAME),
            ("get_mfa", LOCATION, USERNAME),
            ("set_mfa", LOCATION, USERNAME, True, False),
            ("get_mfa", LOCATION, USERNAME),
            ("get_mfa", LOCATION, USERNAME),
            ("set_mfa", LOCATION, USERNAME, False, True),
        ]
        for body in ({}, {"email": "yes"}, {"email": True, "totp": True}):
            response = await r.http.put(f"{ME}/mfa", json=body, headers=NEW)
            assert response.status_code == 422, body
        fake.errors["set_mfa"] = idp.TooManyRequests("LimitExceededException")
        assert (await r.http.put(f"{ME}/mfa", json={"email": True}, headers=NEW)).status_code == 429
        fake.errors["get_mfa"] = idp.IdentityUnavailable("InternalErrorException")
        assert (await r.http.get(f"{ME}/mfa", headers=NEW)).status_code == 503

    live(mongo_uri, test)


def test_mfa_finds_the_username_when_the_account_has_none(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r, username=None)
        response = await r.http.put(f"{ME}/mfa", json={"email": True}, headers=NEW)
        assert response.status_code == 200
        assert fake.calls == [
            ("get_user", LOCATION),
            ("get_mfa", LOCATION, USERNAME),
            ("set_mfa", LOCATION, USERNAME, True, False),
        ]
        stored = await r.runtime.db[ACCOUNTS].find_one({"_id": PARENT})
        assert stored is not None and stored["username"] == USERNAME

    live(mongo_uri, test)


def test_adding_and_removing_an_authenticator_app(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r)
        fake.email_mfa = True
        response = await r.http.post(f"{ME}/mfa/totp", headers=NEW)
        assert response.status_code == 200
        assert response.json() == {
            "secret": TOTP_SECRET,
            "uri": f"otpauth://totp/Superpower%3Ajane%40example.com?secret={TOTP_SECRET}"
            "&issuer=Superpower",
        }
        response = await r.http.post(f"{ME}/mfa/totp/verify", json={"code": "123456"}, headers=NEW)
        assert response.status_code == 200 and response.json() == {"email": True, "totp": True}
        assert (await r.http.get(f"{ME}/mfa", headers=NEW)).json() == {"email": True, "totp": True}
        response = await r.http.delete(f"{ME}/mfa/totp", headers=NEW)
        assert response.status_code == 200 and response.json() == {"email": True, "totp": False}
        assert fake.calls == [
            ("get_mfa", LOCATION, USERNAME),
            ("start_totp", LOCATION),
            ("verify_totp", LOCATION, "123456"),
            ("get_mfa", LOCATION, USERNAME),
            ("set_mfa", LOCATION, USERNAME, True, True),
            ("get_mfa", LOCATION, USERNAME),
            ("get_mfa", LOCATION, USERNAME),
            ("set_mfa", LOCATION, USERNAME, True, False),
        ]
        # With the app on, a new setup would replace its secret: refused.
        fake.totp_mfa = True
        fake.calls.clear()
        response = await r.http.post(f"{ME}/mfa/totp", headers=NEW)
        assert response.status_code == 409
        assert response.json()["detail"]["code"] == "totp_already_on"
        assert fake.calls == [("get_mfa", LOCATION, USERNAME)]  # no new secret

    live(mongo_uri, test)


def test_the_authenticator_apps_code_is_checked(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        await create_account(r, username=None)
        verify = f"{ME}/mfa/totp/verify"
        response = await r.http.post(verify, json={"code": "123456"}, headers=NEW)
        assert response.status_code == 409
        assert response.json()["detail"]["code"] == "totp_not_started"
        for body in ({}, {"code": "12345"}, {"code": "abcdef"}, {"code": "123456", "x": 1}):
            assert (await r.http.post(verify, json=body, headers=NEW)).status_code == 422, body
        await r.http.post(f"{ME}/mfa/totp", headers=NEW)
        fake.errors["verify_totp"] = idp.InvalidCode("EnableSoftwareTokenMFAException")
        response = await r.http.post(verify, json={"code": "123456"}, headers=NEW)
        assert response.status_code == 422
        assert response.json()["detail"]["code"] == "invalid_code"
        fake.errors["verify_totp"] = idp.TooManyRequests("TooManyFailedAttemptsException")
        assert (await r.http.post(verify, json={"code": "123456"}, headers=NEW)).status_code == 429
        fake.errors["verify_totp"] = idp.NotAuthorized("NotAuthorizedException")
        assert (await r.http.post(verify, json={"code": "123456"}, headers=NEW)).status_code == 401
        del fake.errors["verify_totp"]
        # No stored username: found with GetUser, after the code is checked.
        response = await r.http.post(verify, json={"code": "123456"}, headers=NEW)
        assert response.status_code == 200 and response.json() == {"email": False, "totp": True}
        assert ("get_user", LOCATION) in fake.calls
        fake.totp_mfa = False
        fake.errors["start_totp"] = idp.IdentityUnavailable("InternalErrorException")
        assert (await r.http.post(f"{ME}/mfa/totp", headers=NEW)).status_code == 503
        fake.errors["set_mfa"] = idp.TooManyRequests("LimitExceededException")
        assert (await r.http.delete(f"{ME}/mfa/totp", headers=NEW)).status_code == 429

    live(mongo_uri, test)


def test_account_routes_need_the_record_and_cognito(mongo_uri):
    async def test(r: Running, fake: FakeIdentity) -> None:
        for method, path, body in (
            ("POST", f"{ME}/email", {"email": "n@example.com"}),
            ("POST", f"{ME}/email/verify", {"code": "123456"}),
            ("POST", f"{ME}/signout-everywhere", None),
            ("GET", f"{ME}/mfa", None),
            ("PUT", f"{ME}/mfa", {"email": True}),
            ("POST", f"{ME}/mfa/totp", None),
            ("POST", f"{ME}/mfa/totp/verify", {"code": "123456"}),
            ("DELETE", f"{ME}/mfa/totp", None),
            ("PUT", f"{ME}/onboarding", onboarding()),
        ):
            response = await r.http.request(method, path, json=body, headers=NEW)
            assert response.status_code == 403, path
            assert response.json()["detail"]["code"] == "account_not_linked"
        # Another location's caller: no pool for it here, so Cognito is unavailable.
        other = auth_header(location="us", onboarded=False)
        response = await r.http.post(f"{ME}/signout-everywhere", headers=other)
        assert response.status_code == 503

    live(mongo_uri, test)
