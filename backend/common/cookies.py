"""The web app's cookies' names (production-readiness review, AUTH-05; docs/cognito-auth-plan.md 5.1).

Deployed (every APP_ENV but local, all served over HTTPS behind CloudFront) the names carry
the prefixes browsers enforce:

- `__Host-access`, the access token: only accepted with `Secure`, `Path=/` and no `Domain`,
  so no other subdomain of the site can set or overwrite it.
- `__Secure-refresh`, the refresh token: only accepted with `Secure`. Its `Path=/auth/`
  (sent only to the token handler) rules out `__Host-`; it's host-only all the same (no
  `Domain` is set).
- `__Host-loc`, the location the user signs in to: not HttpOnly (the app reads it to pick
  the sign-in), not a credential.

Locally the app runs over plain HTTP, where browsers drop prefixed cookies, so the names
are the bare ones (`access`, `refresh`, `loc`; 6.3). The token handler sets them (the
edge's, `infra-live-edge/functions/token-handler-lambda.js.tpl`; locally
`backend/tools/local_signin.py`); every service reads the access cookie (common.authz).
"""

from __future__ import annotations

import os

DEPLOYED_ACCESS_COOKIE = "__Host-access"
DEPLOYED_REFRESH_COOKIE = "__Secure-refresh"
DEPLOYED_LOCATION_COOKIE = "__Host-loc"
LOCAL_ACCESS_COOKIE = "access"
LOCAL_REFRESH_COOKIE = "refresh"
LOCAL_LOCATION_COOKIE = "loc"


def session_cookie_names(app_env: str) -> tuple[str, str]:
    """(access cookie, refresh cookie) for `app_env`."""
    if app_env == "local":
        return LOCAL_ACCESS_COOKIE, LOCAL_REFRESH_COOKIE
    return DEPLOYED_ACCESS_COOKIE, DEPLOYED_REFRESH_COOKIE


def location_cookie_name(app_env: str) -> str:
    """The location cookie for `app_env`."""
    return LOCAL_LOCATION_COOKIE if app_env == "local" else DEPLOYED_LOCATION_COOKIE


# Read once: APP_ENV is fixed for a task's life (the task definition sets it).
ACCESS_COOKIE, REFRESH_COOKIE = session_cookie_names(os.environ.get("APP_ENV", "local"))
