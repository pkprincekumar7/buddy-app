"""common.cognito: Cognito access tokens, the pools' JWKS and the onboarding gate.

docs/cognito-auth-plan.md, section 5 (what a service checks), 5.3 (the `uid` claim) and 4.8
(`onboarded`, decision 10). Every rejection is covered: the pool, the key, the signature, the
token type, the client, the `uid`, the `onboarded` claim, and the fail-closed 503 when a pool's
keys can't be read.
"""

import asyncio
import json
import time
import uuid
from typing import Annotated, Any

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from jwt.algorithms import RSAAlgorithm

from common.audit import AuditEvent, AuditLog
from common.authz import Access, Caller, require_self, signed_in, signed_in_before_onboarding
from common.cognito import (
    CognitoAuthorizer,
    CognitoConfig,
    JwksCache,
    JwksUnavailable,
    Pool,
)

REGION = "ap-south-1"
ISS_IN = f"https://cognito-idp.{REGION}.amazonaws.com/{REGION}_AbC123"
ISS_ME = f"https://cognito-idp.{REGION}.amazonaws.com/{REGION}_Me456"
CLIENT = "webclient123"
KID = "kid-1"
UID = str(uuid.uuid4())

PRIVATE = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_PRIVATE = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def jwk(key: Any = PRIVATE, kid: str = KID, alg: str = "RS256") -> dict[str, Any]:
    data = RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    return {**data, "kid": kid, "alg": alg, "use": "sig"}


POOL_IN = Pool("in", ISS_IN, ISS_IN + "/.well-known/jwks.json")
POOL_ME = Pool("me", ISS_ME, ISS_ME + "/.well-known/jwks.json")
CONFIG = CognitoConfig(pools=(POOL_IN, POOL_ME), client_ids=frozenset({CLIENT}))


class Jwks:
    """A fake of the pools' JWKS endpoints: counts fetches, can fail."""

    def __init__(self, keys: dict[str, list[dict[str, Any]]] | None = None) -> None:
        self.keys = (
            keys if keys is not None else {POOL_IN.jwks_url: [jwk()], POOL_ME.jwks_url: [jwk()]}
        )
        self.fetches: list[str] = []
        self.status = 200

    def handler(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        self.fetches.append(url)
        if self.status != 200:
            return httpx.Response(self.status)
        return httpx.Response(200, json={"keys": self.keys.get(url, [])})


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def cache(fake: Jwks, clock: Clock | None = None) -> JwksCache:
    return JwksCache(transport=httpx.MockTransport(fake.handler), clock=clock or Clock())


def token(
    *,
    key: Any = PRIVATE,
    kid: str | None = KID,
    algorithm: str = "RS256",
    **claims: Any,
) -> str:
    now = int(time.time())
    payload = {
        "iss": ISS_IN,
        "sub": str(uuid.uuid4()),
        "token_use": "access",
        "client_id": CLIENT,
        "iat": now,
        "exp": now + 300,
        "uid": UID,
        "onboarded": "true",
        **claims,
    }
    payload = {k: v for k, v in payload.items() if v is not None}
    headers = {"kid": kid} if kid is not None else {}
    signing_key: Any = key if algorithm == "RS256" else "a-shared-secret-of-enough-length-1234"
    return jwt.encode(payload, signing_key, algorithm=algorithm, headers=headers)


def app_with(authorizer: CognitoAuthorizer) -> TestClient:
    app = FastAPI()
    app.state.authorizer = authorizer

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
        return {"user_id": access.subject_id}

    return TestClient(app)


class Events:
    def __init__(self) -> None:
        self.events: list[AuditEvent] = []

    def log(self) -> AuditLog:
        return AuditLog([self.events.append])


def authorizer(fake: Jwks | None = None, events: Events | None = None) -> CognitoAuthorizer:
    return CognitoAuthorizer(
        CONFIG,
        jwks=cache(fake or Jwks()),
        audit=(events or Events()).log(),
    )


def bearer(value: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {value}"}


# ── configuration ──────────────────────────────────────────────────────────────


def env(**overrides: str) -> dict[str, str]:
    return {
        "APP_ENV": "dev",
        "COGNITO_POOLS": json.dumps({"in": ISS_IN, "me": ISS_ME}),
        "COGNITO_CLIENT_IDS": json.dumps([CLIENT, "mobileclient"]),
        **overrides,
    }


def test_config_from_env_reads_the_pools_and_clients() -> None:
    config = CognitoConfig.from_env(env(COGNITO_LEEWAY_SECONDS="10"))
    assert config.pools == (POOL_IN, POOL_ME)
    assert config.client_ids == {CLIENT, "mobileclient"}
    assert config.leeway_seconds == 10
    assert config.pool(ISS_ME) == POOL_ME
    assert config.pool("https://elsewhere") is None
    assert config.pool(42) is None


def test_local_may_point_a_pool_at_its_own_keys() -> None:
    config = CognitoConfig.from_env(
        env(
            APP_ENV="local",
            COGNITO_POOLS=json.dumps({"in": "http://gateway/local/in"}),
            COGNITO_JWKS_URLS=json.dumps({"in": "http://gateway/local/jwks.json"}),
        )
    )
    assert config.pools == (
        Pool("in", "http://gateway/local/in", "http://gateway/local/jwks.json"),
    )


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"COGNITO_JWKS_URLS": json.dumps({"in": "http://x/jwks"})}, "APP_ENV=local only"),
        (
            {"COGNITO_POOLS": json.dumps({"in": "http://gateway/local/in"})},
            "isn't a Cognito issuer",
        ),
        (
            {"COGNITO_POOLS": json.dumps({"in": ISS_IN.replace(REGION + "_", "eu-west-1_")})},
            "isn't a Cognito issuer",
        ),
        ({"COGNITO_POOLS": "not json"}, "JSON object"),
        ({"COGNITO_POOLS": json.dumps(["in"])}, "JSON object"),
        ({"COGNITO_POOLS": json.dumps({"in": ""})}, "JSON object"),
        ({"COGNITO_POOLS": "{}"}, "COGNITO_POOLS is empty"),
        ({"COGNITO_POOLS": json.dumps({"IN": ISS_IN})}, "isn't a location"),
        ({"COGNITO_CLIENT_IDS": "web"}, "JSON list"),
        ({"COGNITO_CLIENT_IDS": json.dumps({"web": 1})}, "JSON list"),
        ({"COGNITO_CLIENT_IDS": "[]"}, "at least one"),
        ({"COGNITO_CLIENT_IDS": json.dumps([""])}, "at least one"),
    ],
)
def test_config_refuses(overrides: dict[str, str], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        CognitoConfig.from_env(env(**overrides))


def test_config_refuses_keys_for_a_location_without_a_pool() -> None:
    with pytest.raises(ValueError, match="without a pool"):
        CognitoConfig.from_env(
            env(APP_ENV="local", COGNITO_JWKS_URLS=json.dumps({"eu": "http://x/jwks"}))
        )


def test_config_refuses_an_issuer_twice() -> None:
    with pytest.raises(ValueError, match="listed twice"):
        CognitoConfig(pools=(POOL_IN, Pool("me", ISS_IN, "x")), client_ids=frozenset({CLIENT}))


def test_missing_settings_are_refused() -> None:
    with pytest.raises(ValueError, match="COGNITO_POOLS"):
        CognitoConfig.from_env({"APP_ENV": "dev"})


def test_a_missing_app_env_is_refused_not_taken_as_local() -> None:
    environ = env(APP_ENV="local", COGNITO_JWKS_URLS=json.dumps({"in": "http://x/jwks"}))
    del environ["APP_ENV"]
    with pytest.raises(ValueError, match="APP_ENV is unset"):
        CognitoConfig.from_env(environ)
    with pytest.raises(ValueError, match="APP_ENV is unset"):
        CognitoConfig.from_env(env(APP_ENV=""))


# ── the locations this region serves (2.3, option B) ───────────────────────────


@pytest.mark.parametrize(
    ("overrides", "served"),
    [
        # dev isn't in served_from: each region serves its own locations.
        ({"AWS_REGION": "eu-west-1"}, {"eu"}),
        ({"AWS_REGION": "us-east-1"}, {"us", "br"}),
        ({"AWS_REGION": "ap-south-1"}, {"in", "apac", "me"}),
        # stg is served from ap-south-1 (served_from): that region serves every location.
        ({"APP_ENV": "stg", "AWS_REGION": "ap-south-1"}, {"in", "apac", "me", "eu", "us", "br"}),
        # Locally, or with no region, nothing is checked.
        ({"APP_ENV": "local", "AWS_REGION": "eu-west-1"}, None),
        ({}, None),
    ],
)
def test_config_knows_the_locations_its_region_serves(
    overrides: dict[str, str], served: set[str] | None
) -> None:
    assert CognitoConfig.from_env(env(**overrides)).served_locations == served


def test_config_refuses_a_region_the_environment_isnt_served_from() -> None:
    with pytest.raises(ValueError, match="served from ap-south-1 only"):
        CognitoConfig.from_env(env(APP_ENV="prod", AWS_REGION="eu-west-1"))


# ── the JWKS cache ─────────────────────────────────────────────────────────────


def test_keys_are_fetched_once_and_cached() -> None:
    fake = Jwks()
    keys = cache(fake)
    first = asyncio.run(keys.key(POOL_IN, KID))
    second = asyncio.run(keys.key(POOL_IN, KID))
    assert first is not None and first is second
    assert fake.fetches == [POOL_IN.jwks_url]


def test_an_unknown_kid_refetches_only_after_the_wait() -> None:
    fake, clock = Jwks(), Clock()
    keys = cache(fake, clock)
    assert asyncio.run(keys.key(POOL_IN, "rotated")) is None
    assert asyncio.run(keys.key(POOL_IN, "rotated")) is None
    assert len(fake.fetches) == 1
    # Cognito rotates its key: the next fetch after the wait picks it up.
    fake.keys[POOL_IN.jwks_url].append(jwk(OTHER_PRIVATE, kid="rotated"))
    clock.now += 61
    assert asyncio.run(keys.key(POOL_IN, "rotated")) is not None
    assert len(fake.fetches) == 2


def test_only_rs256_keys_with_an_id_are_kept() -> None:
    no_kid = jwk(kid="x")
    del no_kid["kid"]
    fake = Jwks({POOL_IN.jwks_url: [jwk(kid="ps", alg="PS256"), no_kid, jwk()]})
    keys = cache(fake)
    assert asyncio.run(keys.key(POOL_IN, "ps")) is None
    assert asyncio.run(keys.key(POOL_IN, KID)) is not None


def test_no_keys_and_no_answer_is_unavailable() -> None:
    fake = Jwks()
    fake.status = 500
    with pytest.raises(JwksUnavailable):
        asyncio.run(cache(fake).key(POOL_IN, KID))


def test_no_keys_and_no_answer_fails_fast_until_the_retry() -> None:
    """A task started while the JWKS can't be reached: each request answers 503 at once for
    the retry wait, rather than every one waiting out a fetch of its own."""
    fake, clock = Jwks(), Clock()
    fake.status = 503
    keys = cache(fake, clock)
    for _ in range(3):
        with pytest.raises(JwksUnavailable):
            asyncio.run(keys.key(POOL_IN, KID))
    assert len(fake.fetches) == 1
    clock.now += 5
    fake.status = 200
    assert asyncio.run(keys.key(POOL_IN, KID)) is not None
    assert len(fake.fetches) == 2
    # Fetched: an unknown kid waits the refetch wait, not the retry.
    assert asyncio.run(keys.key(POOL_IN, "unknown")) is None
    assert len(fake.fetches) == 2


def test_a_failed_refetch_keeps_the_keys_already_held() -> None:
    fake, clock = Jwks(), Clock()
    keys = cache(fake, clock)
    assert asyncio.run(keys.key(POOL_IN, KID)) is not None
    fake.status = 503
    clock.now += 61
    assert asyncio.run(keys.key(POOL_IN, "unknown")) is None
    assert asyncio.run(keys.key(POOL_IN, KID)) is not None
    # The failure counts as a fetch: no retry until the wait is over.
    assert asyncio.run(keys.key(POOL_IN, "unknown")) is None
    assert len(fake.fetches) == 2


def test_a_malformed_jwks_is_a_failed_fetch() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [{"kty": "nonsense"}]})

    with pytest.raises(JwksUnavailable):
        asyncio.run(JwksCache(transport=httpx.MockTransport(handler)).key(POOL_IN, KID))


def test_concurrent_requests_fetch_once() -> None:
    fake = Jwks()

    async def slow(request: httpx.Request) -> httpx.Response:
        # Yields, so the second request waits on the lock while the first fetches.
        await asyncio.sleep(0.01)
        return fake.handler(request)

    keys = JwksCache(transport=httpx.MockTransport(slow))

    async def both() -> list[Any]:
        return await asyncio.gather(keys.key(POOL_IN, KID), keys.key(POOL_IN, KID))

    first, second = asyncio.run(both())
    assert first is second is not None
    assert fake.fetches == [POOL_IN.jwks_url]


def test_the_default_transport_is_used_without_one() -> None:
    assert JwksCache()._transport is None


# ── the token ──────────────────────────────────────────────────────────────────


def test_a_valid_token_gives_the_caller() -> None:
    client = app_with(authorizer())
    response = client.get("/me", headers=bearer(token()))
    assert response.status_code == 200
    assert response.json() == {"user_id": UID, "location": "in"}


def test_the_location_comes_from_the_pool() -> None:
    client = app_with(authorizer())
    response = client.get("/me", headers=bearer(token(iss=ISS_ME)))
    assert response.json()["location"] == "me"


def test_the_web_cookie_is_read_too() -> None:
    client = app_with(authorizer())
    client.cookies.set("access", token())  # common.cookies, locally
    response = client.get("/me")
    assert response.status_code == 200


@pytest.mark.parametrize(
    "value",
    [
        "not-a-jwt",
        token(iss="https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_Other"),
        token(kid=None),
        token(kid="unknown"),
        token(key=OTHER_PRIVATE),
        token(algorithm="HS256"),
        token(exp=int(time.time()) - 3600),
        token(token_use="id"),
        token(client_id="someone-elses-client"),
        token(sub=None),
        token(iat=True),
        token(exp=None),
        token(iat=None),
        token(iat=int(time.time()) + 3600),
        token(iss=None),
        token(token_use=None),
        token(client_id=None),
    ],
    ids=[
        "malformed",
        "unknown-pool",
        "no-kid",
        "unknown-kid",
        "wrong-signature",
        "hs256",
        "expired",
        "id-token",
        "unknown-client",
        "no-sub",
        "bool-iat",
        "no-exp",
        "no-iat",
        "iat-in-the-future",
        "no-iss",
        "no-token-use",
        "no-client-id",
    ],
)
def test_bad_tokens_are_401(value: str) -> None:
    response = app_with(authorizer()).get("/me", headers=bearer(value))
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"


def test_no_token_is_401() -> None:
    assert app_with(authorizer()).get("/me").status_code == 401


def test_unreadable_keys_fail_closed() -> None:
    fake = Jwks()
    fake.status = 500
    response = app_with(authorizer(fake)).get("/me", headers=bearer(token()))
    assert response.status_code == 503
    assert response.headers["retry-after"] == "5"


@pytest.mark.parametrize("uid", [None, "", "not-a-uid", UID.upper(), 42])
def test_a_token_without_a_uid_is_account_not_linked(uid: Any) -> None:
    value = token(uid=uid) if uid is not None else token(uid=None)
    response = app_with(authorizer()).get("/first-run", headers=bearer(value))
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "account_not_linked"


def test_a_token_for_a_location_this_region_doesnt_serve_is_refused() -> None:
    config = CognitoConfig(
        pools=(POOL_IN, POOL_ME), client_ids=frozenset({CLIENT}), served_locations=frozenset({"me"})
    )
    client = app_with(CognitoAuthorizer(config, jwks=cache(Jwks()), audit=Events().log()))
    # Refused before the onboarding gate and every route, whatever the policy.
    for path in ("/me", "/first-run", f"/users/{UID}/profile"):
        response = client.get(path, headers=bearer(token()))
        assert response.status_code == 403
        assert response.json()["detail"]["code"] == "location_not_served"
    served = client.get("/me", headers=bearer(token(iss=ISS_ME)))
    assert served.status_code == 200
    assert served.json() == {"user_id": UID, "location": "me"}


# ── the onboarding gate (4.8) ──────────────────────────────────────────────────


@pytest.mark.parametrize("onboarded", [None, "false", "True", True])
def test_not_onboarded_is_refused_by_signed_in(onboarded: Any) -> None:
    events = Events()
    client = app_with(authorizer(events=events))
    response = client.get("/me", headers=bearer(token(onboarded=onboarded)))
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "onboarding_required"
    [event] = events.events
    assert (event.actor_id, event.check, event.status) == (UID, "signed_in", 403)


def test_not_onboarded_is_refused_by_require_self_too() -> None:
    response = app_with(authorizer()).get(
        "/users/me/profile", headers=bearer(token(onboarded=None))
    )
    assert response.json()["detail"]["code"] == "onboarding_required"


def test_the_first_run_routes_accept_a_caller_not_yet_onboarded() -> None:
    client = app_with(authorizer())
    assert client.get("/first-run", headers=bearer(token(onboarded=None))).json() == {
        "onboarded": False
    }
    assert client.get("/first-run", headers=bearer(token())).json() == {"onboarded": True}


def test_an_onboarded_caller_passes_require_self() -> None:
    response = app_with(authorizer()).get("/users/me/profile", headers=bearer(token()))
    assert response.json() == {"user_id": UID}


def test_the_default_cache_and_audit_are_made() -> None:
    made = CognitoAuthorizer(CONFIG)
    assert isinstance(made.jwks, JwksCache) and isinstance(made.audit, AuditLog)


# ── common.cognito_testing, the services' test pools ───────────────────────────


def test_the_test_pools_sign_tokens_every_location_accepts() -> None:
    from common.cognito_testing import LOCATIONS, TestPools

    pools = TestPools()
    client = app_with(pools.authorizer())
    for location in LOCATIONS:
        response = client.get("/me", headers=pools.header(UID, location))
        assert response.json() == {"user_id": UID, "location": location}
    not_onboarded = client.get("/me", headers=pools.header(UID, "eu", onboarded=False))
    assert not_onboarded.json()["detail"]["code"] == "onboarding_required"
    unlinked = client.get("/first-run", headers=pools.header(None, "us"))
    assert unlinked.json()["detail"]["code"] == "account_not_linked"
    expired = client.get("/me", headers=pools.header(UID, "in", exp=int(time.time()) - 3600))
    assert expired.status_code == 401
