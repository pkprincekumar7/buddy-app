"""The users service's two apps, run by `python -m common.serve users`.

`app` is public (port 8000, behind the ALB rule for `/api/v1/users/*`); `internal_app` is
internal (port 8001, through Cloud Map only). Each endpoint is in
docs/api.md:

- `GET /api/v1/users/me`, `PUT …/me/onboarding`, `POST …/me/email`, `…/me/email/verify`,
  `…/me/signout-everywhere`, `GET` / `PUT …/me/mfa` and `POST` / `DELETE …/me/mfa/totp`,
  `POST …/me/mfa/totp/verify`: the caller's own account, before the first-run step too
  (docs/cognito-auth-plan.md 4.4, 4.7, 4.8, phase 3), and `DELETE /api/v1/users/me`, which starts the
  account's deletion (4.9, users.app.deletion). The account record is made by `users.invite`.
- `GET` / `PATCH /api/v1/users/{user_id}/profile` and `…/preferences`: the user themself
  only (`{user_id}` = their id or `me`); there are no admin APIs in the app
  (docs/cognito-auth-plan.md 4.10). Anyone else gets the same `404 profile_not_found` as a
  missing profile, so ids can't be probed. The profile is made by the first-run step.
- `GET /internal/ping`: reachability inside the VPC. The export calls go the other way:
  `users` asks every participant for its part (users.app.export).

Every route declares an access policy: the routers refuse one without (4.10).
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any, Literal
from urllib.parse import quote

from fastapi import Depends, FastAPI, HTTPException, Path, Request, Response
from fastapi.exception_handlers import http_exception_handler
from fastapi.responses import JSONResponse
from limits import parse
from pydantic import BaseModel, ConfigDict, Field, model_validator
from pymongo import ReturnDocument
from pymongo.asynchronous.client_session import AsyncClientSession
from pymongo.errors import DuplicateKeyError
from starlette.exceptions import HTTPException as StarletteHTTPException

from common.audit import route_template
from common.authz import (
    Access,
    Caller,
    current_caller,
    extract_token,
    require_self,
    signed_in_before_onboarding,
)
from common.cognito import account_not_linked
from common.events import is_tombstoned, tombstone_key, write_guards
from common.export import ServiceExport, plain
from common.routers import PolicyRouter, public
from users.app import deletion, withdrawal
from users.app import export as account_export
from users.app import identity as idp
from users.app.consents import CURRENT_VERSIONS
from users.app.countries import is_blocked, location_of
from users.app.runtime import SERVICE, Runtime
from users.app.store import (
    ACCOUNTS,
    ADDRESS_MAX,
    CONSENT_TYPES,
    EMAIL_MAX,
    NAME_MAX,
    NOT_BEING_DELETED,
    PROFILE_FIELDS,
    USERS,
    new_profile,
    preferences_view,
    profile_view,
)

_logger = logging.getLogger(__name__)

_runtime: Runtime | None = None
_users = 0

PROFILE_NOT_FOUND = {"code": "profile_not_found", "msg": "Profile not found"}


def configure(runtime: Runtime | None) -> None:
    """Attach (or detach) the runtime's resources to both apps."""
    global _runtime
    _runtime = runtime
    app.state.runtime = runtime
    internal_app.state.runtime = runtime
    if runtime is not None:
        app.state.authorizer = runtime.authorizer
        internal_app.state.service_tokens = runtime.verifier


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    """Both apps share one Runtime per process; the last one to stop closes it."""
    global _users
    import os

    if _runtime is None and os.environ.get("MONGODB_URI"):
        runtime = Runtime.from_env()
        await runtime.prepare()
        configure(runtime)
    _users += 1
    try:
        yield
    finally:
        _users -= 1
        if _users == 0 and _runtime is not None:
            await _runtime.aclose()
            configure(None)


# The contact and servers every service's published spec carries.
app = FastAPI(
    title=SERVICE,
    description="Each account's profile (names and address) and app preferences.",
    contact={"name": "Superpower Engineering", "email": "prince.kumar@pearson.com"},
    servers=[{"url": "/", "description": "Current environment"}],
    openapi_tags=[
        {"name": "health", "description": "Service health"},
        {"name": "account", "description": "Your account, its first-run step and sign-in email"},
        {"name": "profiles", "description": "Names and address"},
        {"name": "preferences", "description": "App preferences"},
    ],
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)
internal_app = FastAPI(
    title=f"{SERVICE} (internal)",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)
configure(None)


@app.exception_handler(StarletteHTTPException)
async def _same_404_for_every_user(request: Request, exc: StarletteHTTPException) -> Response:
    """Someone else's id (refused by require_self) and a missing profile look the same."""
    if exc.status_code == 404 and "{user_id}" in route_template(request):
        return JSONResponse({"detail": PROFILE_NOT_FOUND}, status_code=404, headers=exc.headers)
    return await http_exception_handler(request, exc)


# ── shared dependencies ────────────────────────────────────────────────────────


def runtime_ready(request: Request) -> Runtime:
    """The runtime's resources, or 503 when the service runs without configuration."""
    runtime: Runtime | None = getattr(request.app.state, "runtime", None)
    if runtime is None:
        raise HTTPException(status_code=503, detail="users isn't configured")
    return runtime


Ready = Annotated[Runtime, Depends(runtime_ready)]


def per_user(limit: str) -> Callable[..., Awaitable[None]]:
    """A per-user rate limit, counted in the runtime's limiter (Valkey, or per task)."""
    item = parse(limit)

    async def dependency(
        request: Request, runtime: Ready, caller: Annotated[Caller, Depends(current_caller)]
    ) -> None:
        if not await runtime.limits.allow(
            item, route_template(request), request.method, f"user:{caller.user_id}"
        ):
            raise HTTPException(
                status_code=429,
                detail="Too many requests",
                headers={"Retry-After": str(item.get_expiry())},
            )

    return dependency


def _error(status: int, code: str, msg: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code, "msg": msg})


def _not_found() -> HTTPException:
    return HTTPException(status_code=404, detail=PROFILE_NOT_FOUND)


# Read by require_self from the path; declared so the spec documents it.
UserIdPath = Annotated[str, Path(description="The user's id, or `me` for your own")]

# ── models ─────────────────────────────────────────────────────────────────────


class Profile(BaseModel):
    id: str
    first_name: str
    middle_name: str | None
    last_name: str | None
    address_line_one: str | None
    address_line_two: str | None
    address_line_three: str | None
    location: str
    created_at: datetime
    updated_at: datetime


class Preferences(BaseModel):
    tts_enabled: bool


_Strict = ConfigDict(extra="forbid", str_strip_whitespace=True)
OptionalName = Annotated[str | None, Field(default=None, max_length=NAME_MAX)]
OptionalAddress = Annotated[str | None, Field(default=None, max_length=ADDRESS_MAX)]


class ProfilePatch(BaseModel):
    """Any subset of the fields: each one sent is replaced; `null` clears an optional one."""

    model_config = _Strict

    first_name: str | None = Field(default=None, min_length=1, max_length=NAME_MAX)
    middle_name: OptionalName
    last_name: OptionalName
    address_line_one: OptionalAddress
    address_line_two: OptionalAddress
    address_line_three: OptionalAddress

    @model_validator(mode="after")
    def _check(self) -> ProfilePatch:
        if not self.model_fields_set:
            raise ValueError("send at least one field")
        if "first_name" in self.model_fields_set and self.first_name is None:
            raise ValueError("first_name can't be null")
        return self

    def changes(self) -> dict[str, str | None]:
        """The sent fields; an empty optional string is stored as null."""
        return {
            name: (getattr(self, name) or None) if name != "first_name" else self.first_name
            for name in PROFILE_FIELDS
            if name in self.model_fields_set
        }


class PreferencesPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tts_enabled: bool


# ── public routes ──────────────────────────────────────────────────────────────

health_router = PolicyRouter()
router = PolicyRouter(prefix="/api/v1/users")


@health_router.get(
    "/health",
    tags=["health"],
    dependencies=[Depends(public())],
    description="Liveness check for the load balancer.",
)
def health() -> dict[str, str]:
    return {"status": "ok", "service": SERVICE}


@router.get(
    "/{user_id}/profile",
    tags=["profiles"],
    description="Your names and address (`{user_id}` = your id or `me`).",
    dependencies=[Depends(per_user("60/minute"))],
)
async def get_profile(
    user_id: UserIdPath,
    runtime: Ready,
    access: Annotated[Access, Depends(require_self())],
) -> Profile:
    doc = await runtime.db[USERS].find_one(
        {"_id": access.subject_id, "location": access.caller.location}
    )
    if doc is None:
        raise _not_found()
    return Profile(**profile_view(doc))


@router.patch(
    "/{user_id}/profile",
    tags=["profiles"],
    description="Change names and address. Each field sent is replaced; `null` clears an "
    "optional one.",
    dependencies=[Depends(per_user("30/minute"))],
)
async def update_profile(
    user_id: UserIdPath,
    body: ProfilePatch,
    runtime: Ready,
    access: Annotated[Access, Depends(require_self())],
) -> Profile:
    changes = body.changes()
    doc = await runtime.db[USERS].find_one_and_update(
        {"_id": access.subject_id, "location": access.caller.location},
        {"$set": {**changes, "updated_at": datetime.now(UTC)}, "$inc": {"version": 1}},
        return_document=ReturnDocument.AFTER,
    )
    if doc is None:
        raise _not_found()
    # No event yet: user.profile_updated is reserved until connect exists (7.6).
    return Profile(**profile_view(doc))


@router.get(
    "/{user_id}/preferences",
    tags=["preferences"],
    description="Your app preferences (`{user_id}` = your id or `me`).",
    dependencies=[Depends(per_user("60/minute"))],
)
async def get_preferences(
    user_id: UserIdPath,
    runtime: Ready,
    access: Annotated[Access, Depends(require_self())],
) -> Preferences:
    doc = await runtime.db[USERS].find_one(
        {"_id": access.subject_id, "location": access.caller.location},
        {"preferences": 1},
    )
    if doc is None:
        raise _not_found()
    return Preferences(**preferences_view(doc))


@router.patch(
    "/{user_id}/preferences",
    tags=["preferences"],
    description="Change app preferences. No event: no other service uses them.",
    dependencies=[Depends(per_user("30/minute"))],
)
async def update_preferences(
    user_id: UserIdPath,
    body: PreferencesPatch,
    runtime: Ready,
    access: Annotated[Access, Depends(require_self())],
) -> Preferences:
    doc = await runtime.db[USERS].find_one_and_update(
        {"_id": access.subject_id, "location": access.caller.location},
        {
            "$set": {"preferences.tts_enabled": body.tts_enabled, "updated_at": datetime.now(UTC)},
            "$inc": {"version": 1},
        },
        projection={"preferences": 1},
        return_document=ReturnDocument.AFTER,
    )
    if doc is None:
        raise _not_found()
    return Preferences(**preferences_view(doc))


# ── the account (before the first-run step too) ────────────────────────────────

# How often GET /me records `last_seen_at`, which the inactive-account job reads (plan decision 11).
LAST_SEEN_EVERY = timedelta(days=1)

SignedInBeforeOnboarding = Annotated[Caller, Depends(signed_in_before_onboarding())]


def _identity(runtime: Runtime, caller: Caller) -> idp.Identity:
    if runtime.identity is None or not runtime.identity.has(caller.location):
        raise _identity_unavailable()
    return runtime.identity


def _identity_unavailable() -> HTTPException:
    return HTTPException(
        status_code=503,
        detail={"code": "identity_unavailable", "msg": "Sign-in service unavailable, try again"},
        headers={"Retry-After": "5"},
    )


def _token(request: Request) -> str:
    # The authorizer has already checked it, so it's there.
    token = extract_token(request)
    if token is None:  # pragma: no cover - the policy refused it already
        raise _signed_out()
    return token


def _signed_out() -> HTTPException:
    """The token was revoked (a sign-out everywhere) or its user is gone: sign in again."""
    return HTTPException(
        status_code=401, detail="Not authenticated", headers={"WWW-Authenticate": "Bearer"}
    )


async def _account(runtime: Runtime, caller: Caller) -> dict[str, Any]:
    account = await runtime.db[ACCOUNTS].find_one(
        {"_id": caller.user_id, "location": caller.location}
    )
    if account is None:
        # A Cognito user without a record here wasn't invited by users.invite.
        raise account_not_linked()
    if account.get("deletion"):
        # Being deleted (4.9): the Cognito user is disabled or about to be.
        raise _signed_out()
    return account


async def _username(
    runtime: Runtime, identity: idp.Identity, caller: Caller, account: dict[str, Any], token: str
) -> str:
    """The stored Cognito username, or GetUser's when users.invite stopped before saving it."""
    if account.get("username"):
        return str(account["username"])
    user = await _cognito(identity.get_user(caller.location, token))
    await runtime.db[ACCOUNTS].update_one(
        {"_id": caller.user_id, "location": caller.location, "username": None, **NOT_BEING_DELETED},
        {"$set": {"username": user.username}, "$inc": {"version": 1}},
    )
    return user.username


async def _deleted_in_cognito(
    runtime: Runtime, identity: idp.Identity, account: dict[str, Any]
) -> None:
    """GetUser says the caller's Cognito user is gone: they deleted it with their own access
    token (DeleteUser, which its scope allows; 4.7). That's a request to delete the account,
    so start the deletion (4.9), once an admin call agrees the user is gone. When Cognito or
    the ledger can't answer, the next `GET /me` tries again while the token lasts; the log
    line is the operator's cue for `users.delete`."""
    try:
        if not await deletion.gone_from_pool(identity, account):
            return
        await deletion.start(deletion.Deleter.from_runtime(runtime), account)
    except (idp.IdentityError, deletion.DeletionUnavailable) as exc:
        _logger.warning(
            "users.deletion.not_started id=%s location=%s: the cognito user is gone",
            account["_id"], account["location"],
            extra={"error_type": type(exc).__name__},
        )  # fmt: skip
        return
    _logger.info("deletion started: the cognito user was deleted id=%s", account["_id"])


def _cognito_error(exc: idp.IdentityError) -> HTTPException:
    """A refused token is a 401, Cognito's rate limit a 429, anything else a 503."""
    if isinstance(exc, idp.NotAuthorized | idp.UserGone):
        return _signed_out()
    if isinstance(exc, idp.TooManyRequests):
        return HTTPException(
            status_code=429, detail="Too many requests", headers={"Retry-After": "60"}
        )
    _logger.warning("cognito call failed", extra={"error_type": type(exc).__name__})
    return _identity_unavailable()


async def _cognito[T](call: Awaitable[T]) -> T:
    try:
        return await call
    except idp.IdentityError as exc:
        raise _cognito_error(exc) from None


class Consent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: Literal["terms", "privacy", "child_data", "ai_processing"]
    version: str = Field(min_length=1, max_length=32)


class AcceptedConsent(BaseModel):
    type: str
    version: str
    accepted_at: datetime


class Account(BaseModel):
    """Your account: what the apps need at start-up to choose the first-run step or home."""

    id: str
    location: str
    email: str
    onboarded: bool
    country_code: str | None
    consents: list[AcceptedConsent]
    # What the first-run step must accept now: a newer version is asked for again (4.8).
    consent_versions: dict[str, str]
    profile: Profile | None
    preferences: Preferences | None


class OnboardingIn(BaseModel):
    """The first-run step (4.8): where you live, your name and address, and the consents."""

    model_config = _Strict

    country_code: str = Field(pattern=r"^[A-Z]{2}$")
    first_name: str = Field(min_length=1, max_length=NAME_MAX)
    middle_name: OptionalName
    last_name: OptionalName
    address_line_one: OptionalAddress
    address_line_two: OptionalAddress
    address_line_three: OptionalAddress
    # You're an adult and the parent or guardian of the children you'll add (Article 8).
    adult_and_guardian: Literal[True]
    consents: list[Consent] = Field(min_length=1, max_length=len(CONSENT_TYPES))

    def fields(self) -> dict[str, str | None]:
        return {
            name: getattr(self, name) if name == "first_name" else (getattr(self, name) or None)
            for name in PROFILE_FIELDS
        }


class EmailIn(BaseModel):
    model_config = _Strict

    email: str = Field(min_length=3, max_length=EMAIL_MAX)


class CodeIn(BaseModel):
    model_config = _Strict

    code: str = Field(pattern=r"^[0-9]{6}$")


class EmailOut(BaseModel):
    email: str


class MfaIn(BaseModel):
    """`PUT /users/me/mfa`: whether sign-in asks for a code sent to your email."""

    model_config = _Strict

    email: bool = Field(strict=True)  # true or false, not "yes" or 1


class MfaOut(BaseModel):
    """Your MFA (phase 3): whether sign-in asks for a code sent to your email (`email`), and
    for one from your authenticator app (`totp`)."""

    email: bool
    totp: bool


class TotpSetupOut(BaseModel):
    """`POST /users/me/mfa/totp`: the new secret for your authenticator app, as the key to
    type in (`secret`) and as the `otpauth://` link a QR code or the phone opens (`uri`)."""

    secret: str
    uri: str


# The name authenticator apps show next to the code.
TOTP_ISSUER = "Superpower"


class DeleteMeIn(BaseModel):
    """`DELETE /users/me`: the account's sign-in email, typed again."""

    model_config = _Strict

    confirm_email: str = Field(min_length=3, max_length=EMAIL_MAX)


async def _account_view(runtime: Runtime, account: dict[str, Any]) -> Account:
    profile = await runtime.db[USERS].find_one(
        {"_id": account["_id"], "location": account["location"]}
    )
    return Account(
        id=account["_id"],
        location=account["location"],
        email=account["email"],
        onboarded=account.get("onboarded_at") is not None,
        country_code=account.get("country_code"),
        consents=[AcceptedConsent(**c) for c in account.get("consents", [])],
        consent_versions=dict(CURRENT_VERSIONS),
        profile=Profile(**profile_view(profile)) if profile else None,
        preferences=Preferences(**preferences_view(profile)) if profile else None,
    )


async def _follow_email(runtime: Runtime, account: dict[str, Any], email: str) -> dict[str, Any]:
    """Keep the record's email Cognito's verified one (4.7): users.recover_pool reads it."""
    if email == account["email"]:
        return account
    try:
        updated = await runtime.db[ACCOUNTS].find_one_and_update(
            {"_id": account["_id"], "location": account["location"], **NOT_BEING_DELETED},
            {"$set": {"email": email}, "$inc": {"version": 1}},
            return_document=ReturnDocument.AFTER,
        )
    except DuplicateKeyError:
        # Another record holds it: one Cognito freed and another took (4.9). Kept as it was,
        # and logged without the address.
        _logger.warning("verified email held by another account", extra={"user_id": account["_id"]})
        return account
    return updated if updated is not None else account


@router.get(
    "/me",
    tags=["account"],
    description="Your account: whether the first-run step is done, the consents you accepted "
    "and the versions now in force, your profile and preferences once you have them. Allowed "
    "before the first-run step.",
    dependencies=[Depends(per_user("60/minute"))],
)
async def get_me(request: Request, runtime: Ready, caller: SignedInBeforeOnboarding) -> Account:
    account = await _account(runtime, caller)
    now = datetime.now(UTC)
    seen = account.get("last_seen_at")
    if seen is None or now - seen >= LAST_SEEN_EVERY or account.get("inactivity_warned_at"):
        # Back: an inactive-account warning no longer applies (users.app.inactivity). An
        # account the rule already decided to delete stays decided.
        await runtime.db[ACCOUNTS].update_one(
            {"_id": caller.user_id, "location": caller.location},
            {"$set": {"last_seen_at": now, "inactivity_warned_at": None}},
        )
    # A changed email is verified in Cognito first (4.7); follow it here. Cognito being
    # unreachable doesn't stop the app starting: the stored email is shown meanwhile.
    if runtime.identity is not None and runtime.identity.has(caller.location):
        try:
            user = await runtime.identity.get_user(caller.location, _token(request))
        except idp.NotAuthorized:
            raise _signed_out() from None
        except idp.UserGone:
            await _deleted_in_cognito(runtime, runtime.identity, account)
            raise _signed_out() from None
        except idp.IdentityError as exc:
            _logger.warning("cognito get_user failed", extra={"error_type": type(exc).__name__})
        else:
            if user.email and user.email_verified:
                account = await _follow_email(runtime, account, user.email.lower())
    return await _account_view(runtime, account)


@router.put(
    "/me/onboarding",
    tags=["account"],
    description="The first-run step (4.8): your country (in your sign-in location), name, "
    "address, that you're an adult and the children's parent or guardian, and the consents "
    "in force. Safe to repeat. Afterwards refresh your tokens: the new access token carries "
    "`onboarded`, which every other route needs.",
    dependencies=[Depends(per_user("10/minute"))],
)
async def put_onboarding(
    body: OnboardingIn, request: Request, runtime: Ready, caller: SignedInBeforeOnboarding
) -> Account:
    if is_blocked(body.country_code):
        raise _error(403, "country_not_supported", "The app isn't available in this country")
    if location_of(body.country_code) != caller.location:
        raise _error(
            422, "country_not_in_location", "This country is served by another sign-in location"
        )
    sent = {c.type: c.version for c in body.consents}
    if len(sent) != len(body.consents) or set(sent) != set(CONSENT_TYPES):
        raise _error(422, "consents_required", "Accept each of the terms, once")
    if sent != CURRENT_VERSIONS:
        raise _error(409, "consent_outdated", "The terms changed: read and accept them again")
    identity = _identity(runtime, caller)
    account = await _account(runtime, caller)
    token = _token(request)
    if account.get("onboarded_at") is None:
        account = await _onboard(runtime, caller, body)
    username = await _username(runtime, identity, caller, account, token)
    # After the record, so a failure here leaves a retry that only sets the attribute.
    await _cognito(identity.set_onboarded(caller.location, username, True))
    # A withdrawal at the same time may have cleared the record since it was read, after its
    # own attribute write: read it again, so the attribute never says onboarded for a record
    # that isn't. (The withdrawal also writes the attribute after its record; withdrawal.py.)
    account = await _account(runtime, caller)
    if account.get("onboarded_at") is None:
        await _cognito(identity.set_onboarded(caller.location, username, False))
    return await _account_view(runtime, account)


async def _onboard(runtime: Runtime, caller: Caller, body: OnboardingIn) -> dict[str, Any]:
    stone = [tombstone_key("user", caller.user_id)]
    result: dict[str, Any] = {}
    now = datetime.now(UTC)
    key = {"_id": caller.user_id, "location": caller.location}

    async def write(session: AsyncClientSession) -> None:
        # Behind the user's guard: account deletion writing the tombstone and this write
        # conflict, so a deleted account isn't set up again (7.4).
        await write_guards(runtime.db, stone, location=caller.location, session=session)
        if await is_tombstoned(runtime.db, stone, session, location=caller.location):
            raise _signed_out()
        if await runtime.db[USERS].find_one(key, {"_id": 1}, session=session) is None:
            doc = new_profile(caller.user_id, caller.location, body.fields(), now)
            await runtime.db[USERS].insert_one(doc, session=session)
        result["account"] = await runtime.db[ACCOUNTS].find_one_and_update(
            {**key, "onboarded_at": None, **NOT_BEING_DELETED},
            {
                "$set": {
                    "onboarded_at": now,
                    "country_code": body.country_code,
                    "adult_confirmed_at": now,
                    "consents": [
                        {"type": c.type, "version": c.version, "accepted_at": now}
                        for c in body.consents
                    ],
                },
                "$inc": {"version": 1},
            },
            return_document=ReturnDocument.AFTER,
            session=session,
        )

    async with runtime.client.start_session() as session:
        await session.with_transaction(write)
    # None: a concurrent request finished first; its record is the one to show.
    return result["account"] or await _account(runtime, caller)


@router.post(
    "/me/email",
    status_code=202,
    tags=["account"],
    description="Change your sign-in email: Cognito sends a code to the new address, and the "
    "old one stays in use until it's verified (4.7).",
    dependencies=[Depends(per_user("5/hour"))],
)
async def change_email(
    body: EmailIn, request: Request, runtime: Ready, caller: SignedInBeforeOnboarding
) -> Response:
    identity = _identity(runtime, caller)
    await _account(runtime, caller)
    email = body.email.lower()
    if not idp.EMAIL_RE.fullmatch(email):
        raise _error(422, "invalid_email", "Not an email address")
    try:
        await identity.change_email(caller.location, _token(request), email)
    except idp.AlreadyExists:
        raise _error(409, "email_in_use", "Another account uses this email") from None
    except idp.InvalidInput:
        raise _error(422, "invalid_email", "Not an email address") from None
    except idp.IdentityError as exc:
        raise _cognito_error(exc) from None
    return Response(status_code=202)


@router.post(
    "/me/email/verify",
    tags=["account"],
    description="Verify the new email with the code Cognito sent; it becomes your sign-in email.",
    dependencies=[Depends(per_user("10/hour"))],
)
async def verify_email(
    body: CodeIn, request: Request, runtime: Ready, caller: SignedInBeforeOnboarding
) -> EmailOut:
    identity = _identity(runtime, caller)
    account = await _account(runtime, caller)
    token = _token(request)
    try:
        await identity.verify_email(caller.location, token, body.code)
    except idp.InvalidCode:
        raise _error(422, "invalid_code", "That code isn't right") from None
    except idp.CodeExpired:
        raise _error(422, "code_expired", "That code has expired: ask for a new one") from None
    except idp.IdentityError as exc:
        raise _cognito_error(exc) from None
    user = await _cognito(identity.get_user(caller.location, token))
    if user.email and user.email_verified:
        account = await _follow_email(runtime, account, user.email.lower())
    return EmailOut(email=account["email"])


@router.post(
    "/me/signout-everywhere",
    status_code=204,
    tags=["account"],
    description="Sign out on every device: every refresh token is revoked (4.4). Access "
    "tokens already issued last until they expire.",
    dependencies=[Depends(per_user("10/hour"))],
)
async def signout_everywhere(
    request: Request, runtime: Ready, caller: SignedInBeforeOnboarding
) -> Response:
    identity = _identity(runtime, caller)
    account = await _account(runtime, caller)
    username = await _username(runtime, identity, caller, account, _token(request))
    # AdminUserGlobalSignOut on the account's own username, not GlobalSignOut with the
    # caller's token: the same revocation in Cognito, and Moto's GlobalSignOut refuses every
    # token, so only this one runs on the local stack (cognito-auth-plan.md 6.3).
    await _cognito(identity.sign_out_user_everywhere(caller.location, username))
    return Response(status_code=204)


@router.get(
    "/me/mfa",
    tags=["account"],
    description="Your MFA: whether sign-in asks for a code sent to your email, or from your "
    "authenticator app (phase 3). Passkeys are added on managed login's own page.",
    dependencies=[Depends(per_user("60/minute"))],
)
async def get_mfa(request: Request, runtime: Ready, caller: SignedInBeforeOnboarding) -> MfaOut:
    identity = _identity(runtime, caller)
    account = await _account(runtime, caller)
    username = await _username(runtime, identity, caller, account, _token(request))
    mfa = await _cognito(identity.get_mfa(caller.location, username))
    return MfaOut(email=mfa.email, totp=mfa.totp)


@router.put(
    "/me/mfa",
    tags=["account"],
    description="Turn the email code at sign-in on or off (AdminSetUserMFAPreference); the "
    "authenticator app stays as it is. On, it's your preferred second step unless the "
    "authenticator app is on too.",
    dependencies=[Depends(per_user("10/hour"))],
)
async def set_mfa(
    body: MfaIn, request: Request, runtime: Ready, caller: SignedInBeforeOnboarding
) -> MfaOut:
    identity = _identity(runtime, caller)
    account = await _account(runtime, caller)
    username = await _username(runtime, identity, caller, account, _token(request))
    mfa = await _cognito(identity.get_mfa(caller.location, username))
    await _cognito(identity.set_mfa(caller.location, username, email=body.email, totp=mfa.totp))
    # What Cognito accepted; Moto (the local stack) takes the call but keeps no email MFA.
    return MfaOut(email=body.email, totp=mfa.totp)


@router.post(
    "/me/mfa/totp",
    tags=["account"],
    description="Start adding an authenticator app (AssociateSoftwareToken): a new secret, "
    "as a key and an `otpauth://` link. Sign-in doesn't ask for its codes until the first "
    "one is verified. Starting again replaces a secret not yet verified; with an app "
    "already on, remove it first. The secret is sent to you only, never logged or stored.",
    dependencies=[Depends(per_user("10/hour"))],
)
async def start_totp(
    request: Request, runtime: Ready, caller: SignedInBeforeOnboarding
) -> TotpSetupOut:
    identity = _identity(runtime, caller)
    account = await _account(runtime, caller)
    token = _token(request)
    username = await _username(runtime, identity, caller, account, token)
    # AssociateSoftwareToken replaces the secret in use, so the app that's on would stop
    # matching while sign-in still asks for its codes: it's removed first (DELETE).
    if (await _cognito(identity.get_mfa(caller.location, username))).totp:
        raise _error(409, "totp_already_on", "Remove the authenticator app first")
    secret = await _cognito(identity.start_totp(caller.location, token))
    label = quote(f"{TOTP_ISSUER}:{account['email']}", safe="")
    uri = f"otpauth://totp/{label}?secret={quote(secret, safe='')}&issuer={TOTP_ISSUER}"
    return TotpSetupOut(secret=secret, uri=uri)


@router.post(
    "/me/mfa/totp/verify",
    tags=["account"],
    description="Finish adding the authenticator app with its first code "
    "(VerifySoftwareToken): sign-in then asks for its code, as your preferred second step.",
    dependencies=[Depends(per_user("10/hour"))],
)
async def verify_totp(
    body: CodeIn, request: Request, runtime: Ready, caller: SignedInBeforeOnboarding
) -> MfaOut:
    identity = _identity(runtime, caller)
    account = await _account(runtime, caller)
    token = _token(request)
    try:
        await identity.verify_totp(caller.location, token, body.code)
    except idp.InvalidCode:
        raise _error(422, "invalid_code", "That code isn't right") from None
    except idp.NoSecret:
        raise _error(409, "totp_not_started", "Start adding the app again") from None
    except idp.IdentityError as exc:
        raise _cognito_error(exc) from None
    username = await _username(runtime, identity, caller, account, token)
    mfa = await _cognito(identity.get_mfa(caller.location, username))
    await _cognito(identity.set_mfa(caller.location, username, email=mfa.email, totp=True))
    return MfaOut(email=mfa.email, totp=True)


@router.delete(
    "/me/mfa/totp",
    tags=["account"],
    description="Stop asking for the authenticator app's code at sign-in "
    "(AdminSetUserMFAPreference); the email code stays as it is. Adding the app again "
    "starts with a new secret.",
    dependencies=[Depends(per_user("10/hour"))],
)
async def stop_totp(request: Request, runtime: Ready, caller: SignedInBeforeOnboarding) -> MfaOut:
    identity = _identity(runtime, caller)
    account = await _account(runtime, caller)
    username = await _username(runtime, identity, caller, account, _token(request))
    mfa = await _cognito(identity.get_mfa(caller.location, username))
    await _cognito(identity.set_mfa(caller.location, username, email=mfa.email, totp=False))
    return MfaOut(email=mfa.email, totp=False)


class AccountExport(BaseModel):
    """`GET /users/me/export`: everything Superpower holds about you, as one JSON document."""

    exported_at: str
    location: str
    account: dict[str, Any]
    profile: dict[str, Any] | None
    cognito: dict[str, Any]
    services: dict[str, ServiceExport]


@router.get(
    "/me/export",
    tags=["account"],
    description="A copy of all your data, as one JSON file (4.6): your account, profile and "
    "consents, your sign-in record (never your password or passkeys), and every service's "
    "data about you and your children, with links to download their photos (valid for a "
    "short time). Allowed before the first-run step.",
    dependencies=[Depends(per_user("3/hour"))],
)
async def export_me(
    request: Request, response: Response, runtime: Ready, caller: SignedInBeforeOnboarding
) -> AccountExport:
    identity = _identity(runtime, caller)
    account = await _account(runtime, caller)
    username = await _username(runtime, identity, caller, account, _token(request))
    cognito = await _cognito(identity.export_user(caller.location, username))
    try:
        parts = await account_export.services(runtime, caller.location, caller.user_id)
    except account_export.ExportUnavailable:
        raise HTTPException(
            status_code=503,
            detail={"code": "export_unavailable", "msg": "Couldn't gather your data: try again"},
            headers={"Retry-After": "30"},
        ) from None
    profile = await account_export.profile_of(runtime, account)
    now = datetime.now(UTC)
    response.headers["Content-Disposition"] = (
        f'attachment; filename="superpower-export-{now:%Y-%m-%d}.json"'
    )
    own = account_export.own_records(account, profile)
    return AccountExport(
        exported_at=plain(now),
        location=caller.location,
        account=own["account"],
        profile=own["profile"],
        cognito=plain(cognito),
        services=parts,
    )


@router.delete(
    "/me/consents/child_data",
    status_code=202,
    tags=["account"],
    description="Withdraw your consent to the processing of your children's data (4.8). Your "
    "account stays; every child and all their data are deleted. You're back at the first-run "
    "step within 5 minutes, at your next token refresh; consenting again is that step again. "
    "Safe to repeat. Allowed before the first-run step.",
    dependencies=[Depends(per_user("5/hour"))],
)
async def withdraw_child_data(
    request: Request, runtime: Ready, caller: SignedInBeforeOnboarding
) -> Response:
    await _withdraw(request, runtime, caller, withdrawal.CHILD_DATA)
    return Response(status_code=202)


@router.delete(
    "/me/consents/ai_processing",
    status_code=202,
    tags=["account"],
    description="Withdraw your permission to send your children's details and voice to the "
    "AI providers (docs/compliance.md C-05). Nothing is deleted, but every AI feature stops: "
    "you're back at the first-run step within 5 minutes, at your next token refresh, and "
    "giving permission again is that step again. Safe to repeat. Allowed before the first-run "
    "step.",
    dependencies=[Depends(per_user("5/hour"))],
)
async def withdraw_ai_processing(
    request: Request, runtime: Ready, caller: SignedInBeforeOnboarding
) -> Response:
    await _withdraw(request, runtime, caller, withdrawal.AI_PROCESSING)
    return Response(status_code=202)


async def _withdraw(request: Request, runtime: Runtime, caller: Caller, consent: str) -> None:
    """Either withdrawal (withdrawal.py): the attribute, the record, then the attribute again."""
    identity = _identity(runtime, caller)
    account = await _account(runtime, caller)
    username = await _username(runtime, identity, caller, account, _token(request))
    # Cognito first: a token issued from now on lacks `onboarded`, so if the record below
    # fails, the parent is only asked to consent again (withdrawal.py).
    await _cognito(identity.set_onboarded(caller.location, username, False))
    await withdrawal.withdraw(runtime, account, datetime.now(UTC), consent)
    # Again after the record, as the record now is: a first-run step at the same time may
    # have set the attribute between the two writes (put it back to false), or finished
    # after this withdrawal cleared the record (leave its true; put_onboarding reads the
    # record again after its own write too).
    current = await runtime.db[ACCOUNTS].find_one(
        {"_id": caller.user_id, "location": caller.location}, {"onboarded_at": 1}
    )
    onboarded = current is not None and current.get("onboarded_at") is not None
    await _cognito(identity.set_onboarded(caller.location, username, onboarded))


@router.delete(
    "/me",
    status_code=202,
    tags=["account"],
    description="Delete your account and all your data (4.9). The body repeats your sign-in "
    "email. You're signed out on every device at once; every service then deletes your data, "
    "and the account goes last. Safe to repeat. Allowed before the first-run step.",
    dependencies=[Depends(per_user("5/hour"))],
)
async def delete_me(body: DeleteMeIn, runtime: Ready, caller: SignedInBeforeOnboarding) -> Response:
    account = await runtime.db[ACCOUNTS].find_one(
        {"_id": caller.user_id, "location": caller.location}
    )
    if account is None:
        raise account_not_linked()
    # Typed by the person: a stray or forged request can't delete an account.
    if body.confirm_email.lower() != account["email"]:
        raise _error(400, "confirmation_mismatch", "The email doesn't match your account")
    try:
        await deletion.start(deletion.Deleter.from_runtime(runtime), account)
    except deletion.DeletionUnavailable as exc:
        _logger.warning("deletion: ledger unavailable", extra={"error_type": type(exc).__name__})
        raise HTTPException(
            status_code=503,
            detail={"code": "deletion_unavailable", "msg": "Couldn't start that: try again"},
            headers={"Retry-After": "5"},
        ) from None
    return Response(status_code=202)


app.include_router(health_router)
app.include_router(router)


# ── internal routes (port 8001) ────────────────────────────────────────────────

internal_router = PolicyRouter(prefix="/internal")


@internal_router.get(
    "/ping",
    tags=["internal"],
    dependencies=[Depends(public())],
    description="Reachability check for internal callers (port 8001, inside the VPC only).",
)
def ping() -> dict[str, str]:
    return {"status": "ok", "service": SERVICE}


internal_app.include_router(internal_router)
