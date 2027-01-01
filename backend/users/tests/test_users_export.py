"""The account export (docs/cognito-auth-plan.md 4.6): `GET /users/me/export` gathers users' own
records, the Cognito record and every service's part (users.app.export), with Cognito faked at
its boundary and the other services' internal APIs answered by a mock transport."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime

import httpx
import jwt
import pytest
from users_testkit import (
    EMAIL,
    LOCATION,
    PARENT,
    USERNAME,
    FakeIdentity,
    Running,
    auth_header,
    create_account,
    create_profile,
    running,
)

from common.deletion import PARTICIPANTS
from common.export import export_path
from common.export_testing import NOT_EXPORTED
from users.app import identity as idp
from users.app.store import ACCOUNTS, USERS

pytestmark = pytest.mark.live_service

EXPORT = "/api/v1/users/me/export"

Handler = Callable[[httpx.Request], httpx.Response]


def _service(request: httpx.Request) -> str:
    return request.headers["host"]


def part(request: httpx.Request) -> httpx.Response:
    """A service's export answer, as common.export's route gives it."""
    service = _service(request)
    body = {
        "service": service,
        "collections": {f"{service}_things": [{"_id": "t1", "user_id": PARENT}]},
        "files": [],
    }
    return httpx.Response(200, json=body)


def live(
    mongo_uri: str,
    test: Callable[[Running, FakeIdentity, list[httpx.Request]], Awaitable[None]],
    handler: Handler = part,
    *,
    identity: bool = True,
) -> None:
    fake = FakeIdentity()
    seen: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return handler(request)

    async def go() -> None:
        peers = httpx.MockTransport(record)
        async with running(mongo_uri, fake if identity else None, peers=peers) as r:
            await test(r, fake, seen)

    asyncio.run(go())


def test_exporting_your_account(mongo_uri):
    async def test(r: Running, fake: FakeIdentity, seen: list[httpx.Request]) -> None:
        await create_account(r)
        await create_profile(r)
        response = await r.http.get(EXPORT, headers=auth_header())
        assert response.status_code == 200, response.text
        today = datetime.now(UTC).strftime("%Y-%m-%d")
        assert response.headers["content-disposition"] == (
            f'attachment; filename="superpower-export-{today}.json"'
        )
        body = response.json()
        assert body["location"] == LOCATION
        assert body["account"]["_id"] == PARENT and body["account"]["email"] == EMAIL
        # How users keeps the record isn't part of the copy.
        assert "schema_version" not in body["account"]
        assert body["profile"]["_id"] == PARENT
        assert body["cognito"]["username"] == USERNAME
        assert body["cognito"]["created_at"] == "2026-12-01T00:00:00Z"
        assert ("export_user", LOCATION, USERNAME) in fake.calls
        # Every service holding user data was asked for this user in this zone, as users.
        assert set(body["services"]) == set(PARTICIPANTS)
        assert body["services"]["grow"]["collections"] == {
            "grow_things": [{"_id": "t1", "user_id": PARENT}]
        }
        assert sorted(_service(q) for q in seen) == sorted(PARTICIPANTS)
        for request in seen:
            assert request.url.path == export_path(LOCATION, PARENT)
            token = request.headers["authorization"].removeprefix("Bearer ")
            claims = jwt.decode(token, options={"verify_signature": False})
            assert claims["sub"] == "users" and claims["aud"] == f"{_service(request)}-internal"
        json.dumps(body)  # one machine-readable document
        # users' own part is its two collections; the rest isn't the user's data.
        names = set(await r.runtime.db.list_collection_names()) - set(NOT_EXPORTED)
        assert names == {ACCOUNTS, USERS}

    live(mongo_uri, test)


def test_exporting_is_allowed_before_the_first_run_step_and_without_a_profile(mongo_uri):
    async def test(r: Running, fake: FakeIdentity, seen: list[httpx.Request]) -> None:
        await create_account(r, username=None)
        response = await r.http.get(EXPORT, headers=auth_header(onboarded=False))
        assert response.status_code == 200, response.text
        assert response.json()["profile"] is None
        # A username users.invite didn't save is found through GetUser, as on the other routes.
        assert ("get_user", LOCATION) in fake.calls
        account = await r.runtime.db[ACCOUNTS].find_one({"_id": PARENT})
        assert account is not None and account["username"] == USERNAME

    live(mongo_uri, test)


def _down(service: str, answer: Callable[[], httpx.Response]) -> Handler:
    def handler(request: httpx.Request) -> httpx.Response:
        return answer() if _service(request) == service else part(request)

    return handler


def _raise(exc: Exception) -> Callable[[], httpx.Response]:
    def answer() -> httpx.Response:
        raise exc

    return answer


@pytest.mark.parametrize(
    "answer",
    [
        _raise(httpx.ConnectError("refused")),  # unreachable, after the retry
        _raise(httpx.ReadTimeout("slow")),
        lambda: httpx.Response(500, json={"detail": "boom"}),
        lambda: httpx.Response(413, json={"detail": {"code": "export_too_large"}}),
        lambda: httpx.Response(200, content=b"not json"),
        lambda: httpx.Response(200, json={"service": "grow"}),  # not a part
        lambda: httpx.Response(
            200, json={"service": "children", "collections": {}, "files": []}
        ),  # another service's answer
    ],
    ids=["unreachable", "timeout", "500", "413", "not-json", "malformed", "wrong-service"],
)
def test_one_service_that_cant_answer_makes_it_a_503_not_a_partial_copy(mongo_uri, answer):
    async def test(r: Running, fake: FakeIdentity, seen: list[httpx.Request]) -> None:
        await create_account(r)
        response = await r.http.get(EXPORT, headers=auth_header())
        assert response.status_code == 503
        assert response.json()["detail"]["code"] == "export_unavailable"
        assert response.headers["retry-after"] == "30"

    live(mongo_uri, test, _down("grow", answer))


def test_an_export_needs_a_linked_account_that_isnt_being_deleted(mongo_uri):
    async def test(r: Running, fake: FakeIdentity, seen: list[httpx.Request]) -> None:
        missing = await r.http.get(EXPORT, headers=auth_header())
        assert missing.status_code == 403
        assert missing.json()["detail"]["code"] == "account_not_linked"
        await create_account(r, deletion={"requested_at": datetime.now(UTC), "expected": [],
                                          "confirmed": [], "cognito_disabled": True})  # fmt: skip
        assert (await r.http.get(EXPORT, headers=auth_header())).status_code == 401
        assert (await r.http.get(EXPORT)).status_code == 401
        assert seen == []

    live(mongo_uri, test)


def test_cognito_refusing_or_absent(mongo_uri):
    async def test(r: Running, fake: FakeIdentity, seen: list[httpx.Request]) -> None:
        await create_account(r)
        fake.errors["export_user"] = idp.UserGone("gone")
        assert (await r.http.get(EXPORT, headers=auth_header())).status_code == 401
        fake.errors["export_user"] = idp.IdentityUnavailable("down")
        down = await r.http.get(EXPORT, headers=auth_header())
        assert down.status_code == 503
        assert down.json()["detail"]["code"] == "identity_unavailable"
        assert seen == []

    live(mongo_uri, test)


def test_without_a_pool_the_export_is_unavailable(mongo_uri):
    async def test(r: Running, fake: FakeIdentity, seen: list[httpx.Request]) -> None:
        await create_account(r)
        response = await r.http.get(EXPORT, headers=auth_header())
        assert response.status_code == 503
        assert response.json()["detail"]["code"] == "identity_unavailable"

    live(mongo_uri, test, identity=False)


def test_the_export_is_rate_limited(mongo_uri):
    async def test(r: Running, fake: FakeIdentity, seen: list[httpx.Request]) -> None:
        await create_account(r)
        for _ in range(3):
            assert (await r.http.get(EXPORT, headers=auth_header())).status_code == 200
        assert (await r.http.get(EXPORT, headers=auth_header())).status_code == 429

    live(mongo_uri, test)
