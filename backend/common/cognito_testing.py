"""Cognito-shaped tokens for the services' tests (docs/cognito-auth-plan.md, 6.3).

One key pair per run signs the tokens of a pool per location, and a CognitoAuthorizer reads
that pool's keys from an in-process JWKS (no network). A test makes a caller with
`pools.header(uid, location)`; `onboarded=False` is a user who hasn't done the first-run
step (4.8), and `uid=None` a user created outside users.invite (5.3).

    pools = TestPools()
    runtime = Runtime(..., authorizer=pools.authorizer())
    await http.get("/api/v1/children", headers=pools.header(PARENT, "in"))
"""

from __future__ import annotations

import time
import uuid
from typing import Any

import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from jwt.algorithms import RSAAlgorithm

from common.audit import AuditLog
from common.cognito import CognitoAuthorizer, CognitoConfig, JwksCache, Pool
from common.regions_data import REGION_TO_LOCATIONS

TEST_CLIENT_ID = "test-client"
TEST_KID = "test-kid"
LOCATIONS: tuple[str, ...] = tuple(
    location for locations in REGION_TO_LOCATIONS.values() for location in locations
)


def issuer_for(location: str) -> str:
    """The made-up issuer of `location`'s test pool."""
    return f"https://cognito-idp.test.invalid/{location}"


class TestPools:
    """A pool per location, its signing key, and tokens from it."""

    __test__ = False  # not a pytest test class

    def __init__(self, locations: tuple[str, ...] = LOCATIONS) -> None:
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        public = RSAAlgorithm.to_jwk(self.key.public_key(), as_dict=True)
        self.jwks = {"keys": [{**public, "kid": TEST_KID, "alg": "RS256", "use": "sig"}]}
        self.config = CognitoConfig(
            pools=tuple(
                Pool(location, issuer_for(location), issuer_for(location) + "/jwks.json")
                for location in locations
            ),
            client_ids=frozenset({TEST_CLIENT_ID}),
        )

    def _serve(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=self.jwks)

    def authorizer(self, audit: AuditLog | None = None) -> CognitoAuthorizer:
        return CognitoAuthorizer(
            self.config,
            jwks=JwksCache(transport=httpx.MockTransport(self._serve)),
            audit=audit,
        )

    def token(
        self,
        uid: str | None,
        location: str,
        *,
        onboarded: bool = True,
        ttl: int = 600,
        **claims: Any,
    ) -> str:
        now = int(time.time())
        payload: dict[str, Any] = {
            "iss": issuer_for(location),
            "sub": str(uuid.uuid4()),
            "token_use": "access",
            "client_id": TEST_CLIENT_ID,
            "iat": now,
            "exp": now + ttl,
            **({"uid": uid} if uid is not None else {}),
            **({"onboarded": "true"} if onboarded else {}),
            **claims,
        }
        return jwt.encode(payload, self.key, algorithm="RS256", headers={"kid": TEST_KID})

    def header(
        self, uid: str | None, location: str, *, onboarded: bool = True, **claims: Any
    ) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.token(uid, location, onboarded=onboarded, **claims)}"
        }
