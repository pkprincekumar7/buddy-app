"""Amazon Cognito access tokens, checked in every service (docs/cognito-auth-plan.md, 5, 5.3, 4.8).

Each location has its own user pool, so a token's `iss` says which pool signed it and so the
caller's location. Every request:

1. picks the pool from the token's `iss` (one of this environment's pools, else 401);
2. verifies the signature with that pool's JWKS, chosen by `kid` (fetched once and cached; an
   unknown `kid` refetches, at most once a minute per pool, so Cognito's key rotation needs no
   restart), and `exp`, `iat`, `iss`;
3. accepts only access tokens (`token_use = access`) from this environment's app clients
   (`client_id`; Cognito access tokens have no `aud`);
4. reads buddy-app's `uid` claim, which the Pre token generation trigger copies from
   `custom:uid` (403 `account_not_linked` without one), and the `onboarded` claim
   (`Caller.onboarded`; the policies in common.authz refuse the caller with
   403 `onboarding_required` until the first-run step is done, 4.8);
5. refuses a token whose location this task's region doesn't serve (403
   `location_not_served`). Each region has its own database (one Atlas cluster per region,
   2.3, option B), so a request the edge sent to the wrong region would otherwise read and
   write the wrong cluster. The region serves the locations `locations_for_region` gives it:
   every location where the environment is in `served_from`, none checked locally.

Every caller is a parent: there are no roles and no admin APIs (4.10).

There's no cache of account state: a locked, deleted or signed-out-everywhere user loses access
when their 5-minute access token expires, since Cognito refuses the refresh (section 5).

A service sets `app.state.authorizer = CognitoAuthorizer(CognitoConfig.from_env())` at
startup; the policies in common.authz work with it unchanged.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

import httpx
import jwt
from fastapi import HTTPException, Request
from jwt.exceptions import PyJWTError

from common.audit import AuditLog
from common.authz import Caller, _unauthorized, extract_token, record_check
from common.logging import USER_ID_STATE
from common.regions import LOCATION_RE, locations_for_region

ALGORITHM = "RS256"
# How long an unknown `kid` waits before a pool's JWKS is fetched again: a flood of tokens
# with made-up key IDs costs one fetch a minute, not one per request.
JWKS_REFETCH_SECONDS = 60.0
# How long a pool whose JWKS couldn't be fetched, with no keys held yet, answers 503 at once
# before it's tried again: a task started while Cognito is out of reach fails each request
# fast instead of queueing every one behind a fetch that waits out its timeout.
JWKS_RETRY_SECONDS = 5.0
JWKS_TIMEOUT_SECONDS = 5.0

_REQUIRED_CLAIMS = ["exp", "iat", "iss", "sub", "token_use", "client_id"]
# Cognito's issuer for a pool: https://cognito-idp.<region>.amazonaws.com/<region>_<id>.
_ISSUER_RE = re.compile(
    r"https://cognito-idp\.([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com/\1_[0-9A-Za-z]+"
)
# users.invite makes a random UUID (5.3); the same pattern as modules/cognito/functions/pre_token.py.
_UID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")

_logger = logging.getLogger(__name__)


def _forbidden(code: str, msg: str) -> HTTPException:
    return HTTPException(status_code=403, detail={"code": code, "msg": msg})


def account_not_linked() -> HTTPException:
    return _forbidden(
        "account_not_linked", "This account isn't set up for the app. Please contact support."
    )


def location_not_served() -> HTTPException:
    return _forbidden(
        "location_not_served", "This request reached the wrong region. Please try again."
    )


# ── configuration ──────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Pool:
    """One location's user pool: the `iss` its tokens carry and where its keys are published."""

    location: str
    issuer: str
    jwks_url: str


@dataclass(frozen=True)
class CognitoConfig:
    """This environment's pools and app clients."""

    pools: tuple[Pool, ...]
    client_ids: frozenset[str]
    leeway_seconds: int = 30
    # The locations this task's region serves; None checks none (local, one stack for all).
    served_locations: frozenset[str] | None = None
    _by_issuer: dict[str, Pool] = field(init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        if not self.pools:
            raise ValueError("COGNITO_POOLS is empty: no token could be verified")
        if not self.client_ids or not all(isinstance(c, str) and c for c in self.client_ids):
            raise ValueError("COGNITO_CLIENT_IDS must list at least one app client id")
        by_issuer: dict[str, Pool] = {}
        for pool in self.pools:
            if not LOCATION_RE.match(pool.location):
                raise ValueError(f"COGNITO_POOLS: {pool.location!r} isn't a location")
            if pool.issuer in by_issuer:
                raise ValueError(f"COGNITO_POOLS: {pool.issuer} is listed twice")
            by_issuer[pool.issuer] = pool
        object.__setattr__(self, "_by_issuer", by_issuer)

    def pool(self, issuer: object) -> Pool | None:
        return self._by_issuer.get(issuer) if isinstance(issuer, str) else None

    @classmethod
    def from_env(cls, environ: Mapping[str, str] = os.environ) -> CognitoConfig:
        """From COGNITO_POOLS, COGNITO_CLIENT_IDS and, locally only, COGNITO_JWKS_URLS.

        - COGNITO_POOLS: a JSON object of location → the pool's issuer URL.
        - COGNITO_CLIENT_IDS: a JSON list of the environment's app client ids.
        - COGNITO_JWKS_URLS: a JSON object of location → JWKS URL. Accepted only when
          APP_ENV=local, where the dev-only sign-in route signs Cognito-shaped tokens with a
          local key (6.3, mode 1); everywhere else the issuer must be Cognito's and the keys
          are read from `<issuer>/.well-known/jwks.json`.
        - COGNITO_LEEWAY_SECONDS: clock skew allowed on `exp` and `iat` (default 30).
        - AWS_REGION and APP_ENV: the locations this region serves (`locations_for_region`,
          which refuses a region the environment isn't served from). Locally, or with no
          AWS_REGION, every location is accepted.

        APP_ENV must be set: a task that lost it would otherwise take the local rules
        (a pool's own keys, any issuer, every location), so its absence is refused.
        """
        app_env = environ.get("APP_ENV", "")
        if not app_env:
            raise ValueError("APP_ENV is unset: the token check needs its environment")
        local = app_env == "local"
        pools_raw = _json_object(environ, "COGNITO_POOLS")
        jwks_raw = (
            _json_object(environ, "COGNITO_JWKS_URLS") if environ.get("COGNITO_JWKS_URLS") else {}
        )
        if jwks_raw and not local:
            raise ValueError("COGNITO_JWKS_URLS is for APP_ENV=local only")
        try:
            client_ids = json.loads(environ.get("COGNITO_CLIENT_IDS", ""))
        except json.JSONDecodeError as exc:
            raise ValueError("COGNITO_CLIENT_IDS must be a JSON list of client ids") from exc
        if not isinstance(client_ids, list):
            raise ValueError("COGNITO_CLIENT_IDS must be a JSON list of client ids")
        unknown = set(jwks_raw) - set(pools_raw)
        if unknown:
            raise ValueError(f"COGNITO_JWKS_URLS names locations without a pool: {sorted(unknown)}")
        pools = []
        for location, issuer in sorted(pools_raw.items()):
            if not local and not _ISSUER_RE.fullmatch(issuer):
                raise ValueError(f"COGNITO_POOLS[{location!r}] isn't a Cognito issuer URL")
            pools.append(
                Pool(
                    location=location,
                    issuer=issuer,
                    jwks_url=jwks_raw.get(location, issuer + "/.well-known/jwks.json"),
                )
            )
        served = None if local else locations_for_region(environ.get("AWS_REGION", ""), app_env)
        return cls(
            pools=tuple(pools),
            client_ids=frozenset(client_ids),
            leeway_seconds=int(environ.get("COGNITO_LEEWAY_SECONDS", "30")),
            served_locations=None if served is None else frozenset(served),
        )


def _json_object(environ: Mapping[str, str], name: str) -> dict[str, str]:
    try:
        value = json.loads(environ.get(name, ""))
    except json.JSONDecodeError as exc:
        raise ValueError(f"{name} must be a JSON object of location → URL") from exc
    if not isinstance(value, dict) or not all(
        isinstance(k, str) and isinstance(v, str) and v for k, v in value.items()
    ):
        raise ValueError(f"{name} must be a JSON object of location → URL")
    return value


# ── the pools' keys ────────────────────────────────────────────────────────────


class JwksUnavailable(Exception):
    """A pool's JWKS couldn't be fetched and none is cached: the request fails closed."""


@dataclass
class _PoolKeys:
    keys: dict[str, Any] = field(default_factory=dict)
    fetched_at: float | None = None
    # When a fetch last failed while no keys were held (None once one succeeds).
    failed_at: float | None = None
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


class JwksCache:
    """Each pool's signing keys by `kid`, fetched on first use and again for an unknown `kid`."""

    def __init__(
        self,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        refetch_seconds: float = JWKS_REFETCH_SECONDS,
        clock: Callable[[], float] = time.monotonic,
        retry_seconds: float = JWKS_RETRY_SECONDS,
    ) -> None:
        self._transport = transport
        self.refetch_seconds = refetch_seconds
        self.retry_seconds = retry_seconds
        self.clock = clock
        self._pools: dict[str, _PoolKeys] = {}

    async def key(self, pool: Pool, kid: str) -> Any | None:
        """The key for `kid`, or None if the pool doesn't publish it. Raises JwksUnavailable."""
        held = self._pools.setdefault(pool.issuer, _PoolKeys())
        if kid in held.keys:
            return held.keys[kid]
        async with held.lock:
            # Another request may have fetched while this one waited.
            if kid in held.keys:
                return held.keys[kid]
            if (
                not held.keys
                and held.failed_at is not None
                and self.clock() - held.failed_at < self.retry_seconds
            ):
                raise JwksUnavailable(pool.location)
            recent = (
                held.fetched_at is not None
                and self.clock() - held.fetched_at < self.refetch_seconds
            )
            if not recent:
                await self._fetch(pool, held)
        return held.keys.get(kid)

    async def _fetch(self, pool: Pool, held: _PoolKeys) -> None:
        try:
            async with httpx.AsyncClient(
                transport=self._transport, timeout=JWKS_TIMEOUT_SECONDS
            ) as client:
                response = await client.get(pool.jwks_url)
            response.raise_for_status()
            keys = {
                k.key_id: k.key
                for k in jwt.PyJWKSet.from_dict(response.json()).keys
                if k.key_id and k.algorithm_name == ALGORITHM
            }
        except (httpx.HTTPError, ValueError, PyJWTError) as exc:
            _logger.warning("cognito jwks fetch failed for %s", pool.location, exc_info=True)
            if not held.keys:
                held.failed_at = self.clock()
                raise JwksUnavailable(pool.location) from exc
            # Keep the keys already held; try again after the wait.
            held.fetched_at = self.clock()
            return
        held.keys = keys
        held.fetched_at = self.clock()
        held.failed_at = None


# ── the authorizer ─────────────────────────────────────────────────────────────


class CognitoAuthorizer:
    def __init__(
        self,
        config: CognitoConfig,
        *,
        jwks: JwksCache | None = None,
        audit: AuditLog | None = None,
    ) -> None:
        self.config = config
        self.jwks = jwks if jwks is not None else JwksCache()
        self.audit = audit if audit is not None else AuditLog()

    async def verify(self, token: str) -> tuple[Pool, dict[str, Any]]:
        """The token's pool and verified claims, or a 401 (503 if the pool's keys can't be read)."""
        try:
            header = jwt.get_unverified_header(token)
            unverified = jwt.decode(token, options={"verify_signature": False})
        except PyJWTError as exc:
            raise _unauthorized() from exc
        pool = self.config.pool(unverified.get("iss"))
        kid = header.get("kid")
        if pool is None or header.get("alg") != ALGORITHM or not isinstance(kid, str):
            raise _unauthorized()
        try:
            key = await self.jwks.key(pool, kid)
        except JwksUnavailable as exc:
            raise HTTPException(
                status_code=503,
                detail="Authorization is temporarily unavailable",
                headers={"Retry-After": "5"},
            ) from exc
        if key is None:
            raise _unauthorized()
        try:
            claims: dict[str, Any] = jwt.decode(
                token,
                key,
                algorithms=[ALGORITHM],
                leeway=self.config.leeway_seconds,
                issuer=pool.issuer,
                options={"require": _REQUIRED_CLAIMS, "verify_aud": False},
            )
        except PyJWTError as exc:
            raise _unauthorized() from exc
        iat = claims["iat"]
        if (
            claims["token_use"] != "access"
            or claims["client_id"] not in self.config.client_ids
            or not isinstance(iat, int)
            or isinstance(iat, bool)
        ):
            raise _unauthorized()
        return pool, claims

    async def authenticate(self, request: Request) -> Caller:
        token = extract_token(request)
        if not token:
            raise _unauthorized()
        pool, claims = await self.verify(token)
        uid = claims.get("uid")
        if not isinstance(uid, str) or not _UID_RE.fullmatch(uid):
            # A user created outside users.invite (5.3). Logged with the pool only.
            _logger.warning("token without a uid claim", extra={"location": pool.location})
            raise account_not_linked()
        served = self.config.served_locations
        if served is not None and pool.location not in served:
            # The edge routes each token to its location's region (5.2); this is the backstop.
            _logger.warning(
                "token for a location this region doesn't serve", extra={"location": pool.location}
            )
            raise location_not_served()
        # For the request's access line, as a hash (common.logging, OBS-04).
        request.scope.setdefault("state", {})[USER_ID_STATE] = uid
        return Caller(
            user_id=uid,
            location=pool.location,
            iat_ms=claims["iat"] * 1000,
            onboarded=claims.get("onboarded") == "true",
        )

    def record(
        self, request: Request, caller: Caller, check: str, subject_id: str | None, *, status: int
    ) -> None:
        record_check(self.audit, request, caller, check, subject_id, status=status)
