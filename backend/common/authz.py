"""The access policies every route declares, and the caller they give it
(docs/cognito-auth-plan.md 4.8, 4.10, 5).

A service sets `app.state.authorizer` to common.cognito's CognitoAuthorizer at startup, which
checks the Amazon Cognito access token, and guards each route with one of the policies:
`signed_in()`, `signed_in_before_onboarding()`, `require_self(...)`, or
`common.routers.public()`.

There are no roles: every caller is a parent, and a route reaches only the caller's own data
(`{location, user_id}`). Every policy but `signed_in_before_onboarding()` refuses a caller who
hasn't done the first-run step (403 `onboarding_required`, 4.8). A locked, deleted or
signed-out-everywhere user loses access when their 5-minute access token expires, since
Cognito refuses the refresh: nothing here caches account state.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Annotated, Protocol, runtime_checkable

from fastapi import Depends, HTTPException, Request
from fastapi.security import APIKeyCookie, HTTPAuthorizationCredentials, HTTPBearer

from common.audit import AuditEvent, AuditLog, route_template, source_ip
from common.cookies import ACCESS_COOKIE, DEPLOYED_ACCESS_COOKIE
from common.logging import current_request_id

# Marks a FastAPI dependency as an access policy; common.routers checks every route has one.
POLICY_ATTR = "__authz_policy__"


# ── the caller ─────────────────────────────────────────────────────────────────


@dataclass(frozen=True)
class Caller:
    """The signed-in user of this request, from their access token."""

    user_id: str
    location: str
    iat_ms: int
    # False until the first-run step is done (Cognito's `onboarded` claim, 4.8).
    onboarded: bool


@dataclass(frozen=True)
class Access:
    """What `require_self` allows: the caller, and the id in the path, which is theirs."""

    caller: Caller
    subject_id: str


def _unauthorized(detail: str = "Not authenticated") -> HTTPException:
    return HTTPException(status_code=401, detail=detail, headers={"WWW-Authenticate": "Bearer"})


def onboarding_required() -> HTTPException:
    return HTTPException(
        status_code=403,
        detail={"code": "onboarding_required", "msg": "Finish setting up your account first."},
    )


def record_check(
    audit: AuditLog,
    request: Request,
    caller: Caller,
    check: str,
    subject_id: str | None,
    *,
    status: int,
) -> None:
    """An audit event for a denied check, refused with `status`."""
    audit.record(
        AuditEvent(
            actor_id=caller.user_id,
            check=check,
            subject_id=subject_id,
            status=status,
            method=request.method,
            route=route_template(request),
            request_id=current_request_id(request.headers),
            source_ip=source_ip(request),
        )
    )


def extract_token(request: Request) -> str | None:
    """The access token: the HttpOnly cookie (web), else `Authorization: Bearer` (mobile)."""
    token = request.cookies.get(ACCESS_COOKIE)
    if token:
        return token
    scheme, _, value = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer":
        return None
    return value.strip() or None


# ── FastAPI dependencies ───────────────────────────────────────────────────────

# Declared so the OpenAPI spec shows how to authenticate (Spectral requires security on
# every operation), under the deployed name; the token itself is read by extract_token,
# under this environment's name (common.cookies).
_cookie_scheme = APIKeyCookie(name=DEPLOYED_ACCESS_COOKIE, auto_error=False)
_bearer_scheme = HTTPBearer(auto_error=False)


@runtime_checkable
class RequestAuthorizer(Protocol):
    """What the policies need: common.cognito's CognitoAuthorizer, or a test's stand-in."""

    async def authenticate(self, request: Request) -> Caller: ...

    def record(
        self, request: Request, caller: Caller, check: str, subject_id: str | None, *, status: int
    ) -> None: ...


def get_authorizer(request: Request) -> RequestAuthorizer:
    authorizer = getattr(request.app.state, "authorizer", None)
    if not isinstance(authorizer, RequestAuthorizer):
        raise RuntimeError("app.state.authorizer isn't set: create a CognitoAuthorizer at startup")
    return authorizer


async def current_caller(
    request: Request,
    _cookie: Annotated[str | None, Depends(_cookie_scheme)] = None,
    _bearer: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer_scheme)] = None,
) -> Caller:
    """Authenticates once per request; every policy below depends on it."""
    return await get_authorizer(request).authenticate(request)


async def onboarded_caller(
    request: Request, caller: Annotated[Caller, Depends(current_caller)]
) -> Caller:
    """The caller, once the first-run step is done (4.8); else 403 `onboarding_required`."""
    if not caller.onboarded:
        get_authorizer(request).record(request, caller, "signed_in", caller.user_id, status=403)
        raise onboarding_required()
    return caller


def mark_policy[F](name: str, dependency: F) -> F:
    setattr(dependency, POLICY_ATTR, name)
    return dependency


def signed_in() -> Callable[..., Awaitable[Caller]]:
    """Any signed-in account that has done the first-run step."""

    async def dependency(caller: Annotated[Caller, Depends(onboarded_caller)]) -> Caller:
        return caller

    return mark_policy("signed_in", dependency)


def signed_in_before_onboarding() -> Callable[..., Awaitable[Caller]]:
    """Any signed-in account, first-run step done or not: only for the users service's
    first-run and account routes (docs/cognito-auth-plan.md 4.8)."""

    async def dependency(caller: Annotated[Caller, Depends(current_caller)]) -> Caller:
        return caller

    return mark_policy("signed_in_before_onboarding", dependency)


def require_self(param: str = "user_id") -> Callable[..., Awaitable[Access]]:
    """The owner of `{param}` (their own id, or `me`); anyone else gets 404, not 403, so ids
    can't be probed (4.10)."""

    async def dependency(
        request: Request, caller: Annotated[Caller, Depends(onboarded_caller)]
    ) -> Access:
        raw = request.path_params.get(param)
        if not isinstance(raw, str):
            raise RuntimeError(f"route {route_template(request)} has no {{{param}}} path parameter")
        subject = caller.user_id if raw == "me" else raw
        if subject != caller.user_id:
            get_authorizer(request).record(request, caller, "self", subject, status=404)
            raise HTTPException(status_code=404, detail="Not Found")
        return Access(caller, subject)

    return mark_policy("require_self", dependency)
