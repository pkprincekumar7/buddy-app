"""Moto for the local stack, with the Pre token generation trigger's claims (cognito-auth-plan.md 6.3).

    python tools/moto_server.py -H 0.0.0.0 -p 5000      (local/moto/Dockerfile's command)

Moto runs no Lambda triggers, so its access tokens have none of the claims Cognito's carry
here. This starts `moto_server` with two changes. First, every access token Moto issues
(sign-in, refresh) gets what modules/cognito/functions/pre_token.py adds, `uid` from the
user's `custom:uid` (only a well-formed one) and `onboarded = "true"` once
`custom:onboarded` is "true". The tokens stay Moto's own, signed with its key and listed in
its pool, so the calls users makes with the caller's token work locally (GetUser; not the
email change, which Moto applies at once and then can't find the user by), and the
services check them against Moto's JWKS
(`/<pool id>/.well-known/jwks.json`, trusted only with APP_ENV=local, common/cognito.py).

Second, signing a user out everywhere (AdminUserGlobalSignOut, which users calls for
`POST /users/me/signout-everywhere`, a lock and a deletion) ends every session of that user.
Moto files a session under the name it was signed in with, the email in these pools, and
compared that with the username the call names, so it ended none of them; this compares
the users the two names find.

Built against the Moto pinned in requirements-test.txt; tools/tests/test_moto_server.py fails
if a Moto upgrade changes what this relies on.
"""

from __future__ import annotations

import re
import sys
from typing import Any

from moto.cognitoidp.models import CognitoIdpUserPool

# The same rules as modules/cognito/functions/pre_token.py.
UID_PATTERN = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

_create_jwt = CognitoIdpUserPool.create_jwt


def trigger_claims(attributes: list[dict[str, str]]) -> dict[str, str]:
    """What the Pre token generation trigger adds to an access token for these attributes."""
    values = {a["Name"]: a["Value"] for a in attributes}
    uid = values.get("custom:uid")
    if not isinstance(uid, str) or not UID_PATTERN.match(uid):
        return {}
    claims = {"uid": uid}
    if values.get("custom:onboarded") == "true":
        claims["onboarded"] = "true"
    return claims


def _create_jwt_with_claims(
    self: CognitoIdpUserPool,
    client_id: str,
    username: str,
    token_use: str,
    expires_in: int = 60 * 60,
    extra_data: dict[str, Any] | None = None,
) -> tuple[str, int]:
    if token_use == "access":
        extra_data = {**(extra_data or {}), **trigger_claims(self._get_user(username).attributes)}
    return _create_jwt(self, client_id, username, token_use, expires_in, extra_data)


def _sign_out_the_user(self: CognitoIdpUserPool, username: str) -> None:
    """Every refresh and access token of the user `username` finds, by whichever name each
    session was signed in with (Moto's own data: refresh tokens map to (client id, name,
    origin jti) or None once revoked, access tokens to (client id, name))."""
    user = self._get_user(username)
    for token, session in list(self.refresh_tokens.items()):
        if session is not None and self._get_user(session[1]) is user:
            self.refresh_tokens[token] = None
    for token, (_, name) in list(self.access_tokens.items()):
        if self._get_user(name) is user:
            self.access_tokens.pop(token)


def install() -> None:
    CognitoIdpUserPool.create_jwt = _create_jwt_with_claims  # type: ignore[method-assign]
    CognitoIdpUserPool.sign_out = _sign_out_the_user  # type: ignore[method-assign]


def main() -> None:  # pragma: no cover - the container's entrypoint
    from moto.server import main as moto_main

    install()
    moto_main(sys.argv[1:])


if __name__ == "__main__":  # pragma: no cover
    main()
