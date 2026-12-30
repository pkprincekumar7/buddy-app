"""common.authz: the access policies and the caller they give a route
(docs/cognito-auth-plan.md 4.8, 4.10, 5).

The token checks themselves are common.cognito's (test_cognito.py); these tests use its test
pools. Covered: where the token is read from, the onboarding gate on every policy but
`signed_in_before_onboarding()`, `require_self`'s 404 for anyone else's id (audited), and the
server errors for a route set up wrongly.
"""

import uuid
from typing import Annotated, Any

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from common import authz
from common.audit import AuditEvent, AuditLog
from common.authz import (
    Access,
    Caller,
    require_self,
    signed_in,
    signed_in_before_onboarding,
)
from common.cognito_testing import TestPools
from common.logging import RequestIdMiddleware, user_hash
from common.routers import public

USER = str(uuid.uuid4())
OTHER = str(uuid.uuid4())
POOLS = TestPools()


@pytest.fixture
def events() -> list[AuditEvent]:
    return []


def make_app(events: list[AuditEvent]) -> FastAPI:
    app = FastAPI()
    app.state.authorizer = POOLS.authorizer(AuditLog([events.append]))

    @app.get("/me")
    async def me(caller: Annotated[Caller, Depends(signed_in())]) -> dict[str, Any]:
        return {"user_id": caller.user_id, "location": caller.location}

    @app.get("/first-run")
    async def first_run(
        caller: Annotated[Caller, Depends(signed_in_before_onboarding())],
    ) -> dict[str, Any]:
        return {"onboarded": caller.onboarded}

    @app.get("/users/{user_id}/profile")
    async def profile(
        user_id: str, access: Annotated[Access, Depends(require_self())]
    ) -> dict[str, Any]:
        return {"subject": access.subject_id, "caller": access.caller.user_id}

    @app.get("/health", dependencies=[Depends(public())])
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    return app


@pytest.fixture
def client(events) -> TestClient:
    return TestClient(make_app(events))


def token(uid: str = USER, **options: Any) -> str:
    return POOLS.token(uid, "in", **options)


def cookie(value: str) -> dict[str, str]:
    return {"Cookie": f"access={value}"}


# ── the caller ─────────────────────────────────────────────────────────────────


def test_a_signed_in_caller_reaches_the_route(client, events):
    response = client.get("/me", headers=cookie(token()))
    assert response.json() == {"user_id": USER, "location": "in"}
    assert events == []  # an allowed request isn't audited


def test_a_bearer_header_works_for_mobile(client):
    assert client.get("/me", headers=POOLS.header(USER, "in")).status_code == 200


def test_public_routes_need_no_token(client):
    assert client.get("/health").json() == {"status": "ok"}


@pytest.mark.parametrize(
    "headers",
    [{}, {"Authorization": "Basic abc"}, {"Authorization": "Bearer "}, {"Authorization": "Bearer"}],
)
def test_no_usable_token_is_401(client, headers):
    response = client.get("/me", headers=headers)
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"


def test_the_cookie_wins_over_the_header(client):
    headers = {**cookie(token()), "Authorization": "Bearer not-a-token"}
    assert client.get("/me", headers=headers).status_code == 200


def test_deployed_the_access_cookie_is_the_prefixed_one(client, monkeypatch):
    # AUTH-05: __Host-access outside APP_ENV=local (common.cookies); the bare name
    # a sibling subdomain could plant isn't read at all there.
    monkeypatch.setattr(authz, "ACCESS_COOKIE", "__Host-access")
    headers = {"Cookie": f"__Host-access={token()}"}
    assert client.get("/me", headers=headers).status_code == 200
    assert client.get("/me", headers=cookie(token())).status_code == 401


def test_openapi_declares_how_to_authenticate(client):
    spec = client.get("/openapi.json").json()
    assert set(spec["components"]["securitySchemes"]) == {"APIKeyCookie", "HTTPBearer"}
    assert spec["components"]["securitySchemes"]["APIKeyCookie"]["name"] == "__Host-access"
    assert spec["paths"]["/me"]["get"]["security"]


# ── the onboarding gate (4.8) ──────────────────────────────────────────────────


@pytest.mark.parametrize("path", ["/me", f"/users/{USER}/profile"])
def test_every_policy_but_the_first_run_one_needs_the_first_run_step(client, events, path):
    response = client.get(path, headers=cookie(token(onboarded=False)))
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "onboarding_required"
    [event] = events
    assert (event.actor_id, event.check, event.subject_id, event.status) == (
        USER,
        "signed_in",
        USER,
        403,
    )


def test_the_first_run_policy_takes_a_caller_not_yet_onboarded(client):
    assert client.get("/first-run", headers=cookie(token(onboarded=False))).json() == {
        "onboarded": False
    }


# ── require_self (4.10) ────────────────────────────────────────────────────────


@pytest.mark.parametrize("path_user", [USER, "me"])
def test_the_owner_reaches_their_own_data_unaudited(client, events, path_user):
    response = client.get(f"/users/{path_user}/profile", headers=cookie(token()))
    assert response.json() == {"subject": USER, "caller": USER}
    assert events == []


def test_someone_elses_id_is_404_not_403_and_audited(client, events):
    response = client.get(f"/users/{OTHER}/profile", headers=cookie(token()))
    assert response.status_code == 404
    [event] = events
    assert (event.actor_id, event.check, event.subject_id, event.status, event.route) == (
        USER,
        "self",
        OTHER,
        404,
        "/users/{user_id}/profile",
    )


def test_require_self_on_a_route_without_its_path_parameter_is_a_server_error():
    app = FastAPI()
    app.state.authorizer = POOLS.authorizer()

    @app.get("/profile")
    async def profile(access: Annotated[Access, Depends(require_self())]) -> None:
        return None  # pragma: no cover - never reached

    with pytest.raises(RuntimeError, match="no {user_id} path parameter"):
        TestClient(app).get("/profile", headers=cookie(token()))


def test_a_missing_authorizer_is_a_server_error():
    app = FastAPI()

    @app.get("/me")
    async def me(caller: Annotated[Caller, Depends(signed_in())]) -> None:
        return None  # pragma: no cover - never reached

    with pytest.raises(RuntimeError, match="app.state.authorizer isn't set"):
        TestClient(app).get("/me", headers=cookie(token()))


def test_policies_are_marked():
    assert getattr(signed_in(), authz.POLICY_ATTR) == "signed_in"
    assert getattr(signed_in_before_onboarding(), authz.POLICY_ATTR) == (
        "signed_in_before_onboarding"
    )
    assert getattr(require_self(), authz.POLICY_ATTR) == "require_self"


def test_the_access_line_names_the_signed_in_user_as_a_hash(events, caplog):
    # OBS-04: authenticate leaves the user for common.logging's access line.
    logged = TestClient(RequestIdMiddleware(make_app(events)))
    caplog.set_level("INFO", logger="common.access")
    assert logged.get("/me", headers=cookie(token())).status_code == 200
    (line,) = [r for r in caplog.records if r.name == "common.access"]
    assert line.user == user_hash(USER) != USER
    assert line.route == "/me"
