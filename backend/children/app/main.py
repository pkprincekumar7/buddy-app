"""The children service's two apps, run by `python -m common.serve children`.

`app` is public (port 8000, ALB rule 100: `/api/v1/children` and `/api/v1/children/*`
that no circle claims); `internal_app` is internal (port 8001, Cloud Map only). Each
endpoint is in docs/api.md:

- `GET /api/v1/children` (Home, one query), `POST`, and `GET` / `PATCH` / `DELETE
  /api/v1/children/{id}`; `POST …/{id}/avatar/presign` for a photo;
- `POST /api/v1/children/{id}/connect/visit`: served here until a connect service exists;
- `GET /api/v1/children/{id}/kids` and `POST …/kids/events`: what the child does in child
  view (`kid_activity`, children/app/kids.py; docs/child-view-build-plan.md, 2.1);
- `GET /api/v1/children/{id}/intros` and `POST …/intros/{key}`: which of the child's entry
  videos are done (played or skipped), on any device (`child_intros`, children/app/intros.py);
- `GET /internal/children/{id}`: the circles' read-through for their child_access copy.

**Ownership (12.3):** a parent's queries filter by their own `{location, user_id}`, so
someone else's child is simply not found (`404 child_not_found`). Every caller is a parent
(Cognito's tokens, docs/cognito-auth-plan.md 4.10): there are no admin reads.

**Events:** every write that changes what the circles copy (name, age, gender, progress,
deletion) publishes **one** `child.changed` with the full snapshot, in the same
transaction (7.4).
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import asynccontextmanager
from datetime import UTC, date, datetime
from typing import Annotated, Any, Literal

from fastapi import Body, Depends, FastAPI, HTTPException, Path, Query, Request, Response
from limits import parse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator
from pymongo import ASCENDING, DESCENDING, ReturnDocument
from pymongo.asynchronous.client_session import AsyncClientSession

from children.app import intros, kids, reports, withdrawals
from children.app.intros import CHILD_INTROS, IntroKey
from children.app.kids import KID_ACTIVITY
from children.app.runtime import SERVICE, Runtime
from children.app.store import (
    AGE_MAX,
    AGE_MIN,
    AVATAR_ID_MAX,
    CHILDREN,
    GENDER_MAX,
    MAX_CHILDREN,
    NAME_MAX,
    SCHOOL_MAX,
    SNAPSHOT_FIELDS,
    new_child,
    profile_complete,
    snapshot,
)
from common import upload_tracking
from common.audit import route_template
from common.authz import Caller, current_caller, onboarding_required, signed_in
from common.events import Event, add_to_outbox, is_tombstoned, tombstone_key, write_guards
from common.export import add_export_route
from common.internal_client import (
    STATUS_ANSWER,
    InternalUnavailable,
    allow_callers,
    checked_answer,
)
from common.models import CHILD_ID_PATTERN, PROGRESS_FLAGS
from common.routers import PolicyRouter, public
from common.telemetry import current_traceparent
from common.uploads import UploadError

LOCATION_PATTERN = r"^[a-z0-9_-]{1,16}$"
# Every circle reads children through (7.5); connect joins when it's built.
INTERNAL_CALLERS = ("onboarding", "discover", "grow", "transform", "release")

# Connect opens once Release is done; release is asked before refusing (7.5).
CONNECT_UNLOCKED_BY = "release"
RETRY_AFTER_SECONDS = 2

_logger = logging.getLogger(__name__)
_runtime: Runtime | None = None
_users = 0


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
    description="Each parent's children: profiles, photos and journey progress.",
    contact={"name": "Superpower Engineering", "email": "prince.kumar@pearson.com"},
    servers=[{"url": "/", "description": "Current environment"}],
    openapi_tags=[
        {"name": "health", "description": "Service health"},
        {"name": "children", "description": "Children and their progress"},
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


# ── shared dependencies ────────────────────────────────────────────────────────


def runtime_ready(request: Request) -> Runtime:
    """The runtime's resources, or 503 when the service runs without configuration."""
    runtime: Runtime | None = getattr(request.app.state, "runtime", None)
    if runtime is None:
        raise HTTPException(status_code=503, detail="children isn't configured")
    return runtime


Ready = Annotated[Runtime, Depends(runtime_ready)]
SignedIn = Annotated[Caller, Depends(signed_in())]


def per_user(limit: str) -> Callable[..., Awaitable[None]]:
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
    return _error(404, "child_not_found", "No such child.")


ChildId = Annotated[str, Path(pattern=CHILD_ID_PATTERN, description="The child's id")]


async def _owned(runtime: Runtime, caller: Caller, child_id: str) -> dict[str, Any]:
    """This parent's live child, or 404 (someone else's, deleted, or none)."""
    doc = await runtime.db[CHILDREN].find_one(
        {
            "_id": child_id,
            "location": caller.location,
            "user_id": caller.user_id,
            "is_deleted": False,
        }
    )
    if doc is None:
        raise _not_found()
    return doc


async def _event(runtime: Runtime, doc: Mapping[str, Any], session: AsyncClientSession) -> None:
    """One child.changed with the whole snapshot, in the write's transaction (7.4)."""
    event = Event.new(
        "child.changed",
        producer=SERVICE,
        aggregate_id=doc["_id"],
        location=doc["location"],
        version=doc["version"],
        region=runtime.settings.aws_region,
        payload=snapshot(doc),
        traceparent=current_traceparent(),
    )
    await add_to_outbox(runtime.db, event, session)


async def _transaction(
    runtime: Runtime, write: Callable[[AsyncClientSession], Awaitable[None]]
) -> None:
    async with runtime.client.start_session() as session:
        await session.with_transaction(write)


# ── models ─────────────────────────────────────────────────────────────────────

_Strict = ConfigDict(extra="forbid", str_strip_whitespace=True)
Age = Annotated[int | None, Field(default=None, ge=AGE_MIN, le=AGE_MAX)]
Gender = Annotated[str | None, Field(default=None, max_length=GENDER_MAX)]
School = Annotated[str | None, Field(default=None, max_length=SCHOOL_MAX)]
AvatarId = Annotated[str | None, Field(default=None, max_length=AVATAR_ID_MAX)]


class ChildIn(BaseModel):
    """A new child. Onboarding answers, personality, progress and photos belong elsewhere."""

    model_config = _Strict

    name: str = Field(min_length=1, max_length=NAME_MAX)
    age: Age
    gender: Gender
    school: School
    avatar_id: AvatarId


class ChildPatch(BaseModel):
    """Any subset; `null` clears an optional field. `avatar_id` and `avatar_key` exclude each other."""

    model_config = _Strict

    name: str | None = Field(default=None, min_length=1, max_length=NAME_MAX)
    age: Age
    gender: Gender
    school: School
    avatar_id: AvatarId
    avatar_key: str | None = Field(default=None, max_length=300)

    @model_validator(mode="after")
    def _check(self) -> ChildPatch:
        sent = self.model_fields_set
        if not sent:
            raise ValueError("send at least one field")
        if "name" in sent and self.name is None:
            raise ValueError("name can't be null")
        if self.avatar_id and self.avatar_key:
            raise ValueError("set avatar_id or avatar_key, not both")
        return self


class Progress(BaseModel):
    profile: bool
    conversation: bool
    discover: bool
    grow: bool
    transform: bool
    release: bool
    connect: bool


class Child(BaseModel):
    id: str
    name: str
    age: int | None
    gender: str | None
    school: str | None
    avatar_id: str | None
    avatar_url: str | None
    progress: Progress
    created_at: datetime
    updated_at: datetime


class PresignIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    content_type: str = Field(max_length=100)


class PresignOut(BaseModel):
    # A form upload (APP-07): POST `upload_fields`, then the file as `file`, to `upload_url`.
    upload_url: str
    upload_fields: dict[str, str]
    avatar_key: str
    avatar_url: str


class ProgressOut(BaseModel):
    progress: Progress


class ChildAccess(BaseModel):
    """What a circle copies into child_access (7.7)."""

    child_id: str
    user_id: str
    location: str
    name: str
    age: int | None
    gender: str | None
    is_deleted: bool
    progress: Progress
    version: int


async def _view(runtime: Runtime, doc: Mapping[str, Any]) -> Child:
    key = doc.get("avatar_key")
    avatar_url = await runtime.uploads.presign_get(key) if key and runtime.uploads else None
    return Child(
        id=doc["_id"],
        name=doc["name"],
        age=doc.get("age"),
        gender=doc.get("gender"),
        school=doc.get("school"),
        avatar_id=doc.get("avatar_id"),
        avatar_url=avatar_url,
        progress=Progress(**{flag: bool(doc["progress"].get(flag)) for flag in PROGRESS_FLAGS}),
        created_at=doc["created_at"],
        updated_at=doc["updated_at"],
    )


# ── public routes ──────────────────────────────────────────────────────────────

health_router = PolicyRouter()
router = PolicyRouter(prefix="/api/v1/children", tags=["children"])


@health_router.get(
    "/health",
    tags=["health"],
    dependencies=[Depends(public())],
    description="Liveness check for the load balancer.",
)
def health() -> dict[str, str]:
    return {"status": "ok", "service": SERVICE}


_SORTS: dict[str, tuple[str, int]] = {
    "created_at": ("created_at", ASCENDING),
    "-created_at": ("created_at", DESCENDING),
    "name": ("name", ASCENDING),
    "-name": ("name", DESCENDING),
}


@router.get(
    "",
    dependencies=[Depends(per_user("60/minute"))],
    description="Your children with their progress, for Home: one query.",
)
async def list_children(
    runtime: Ready,
    caller: SignedIn,
    sort: Annotated[Literal["created_at", "-created_at", "name", "-name"], Query()] = "-created_at",
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> list[Child]:
    field, direction = _SORTS[sort]
    docs = (
        await runtime.db[CHILDREN]
        .find({"location": caller.location, "user_id": caller.user_id, "is_deleted": False})
        .sort(field, direction)
        .limit(limit)
        .to_list(None)
    )
    return [await _view(runtime, doc) for doc in docs]


@router.post(
    "",
    status_code=201,
    dependencies=[Depends(per_user("20/minute"))],
    description="Add a child (at most 10). Unknown fields are refused: "
    "answers, personality and progress belong to other services.",
)
async def create_child(body: ChildIn, runtime: Ready, caller: SignedIn) -> Child:
    children = runtime.db[CHILDREN]
    live = {"location": caller.location, "user_id": caller.user_id, "is_deleted": False}
    doc = new_child(
        str(uuid.uuid4()), caller.user_id, caller.location, body.model_dump(),
        datetime.now(UTC), caller.iat_ms,
    )  # fmt: skip

    async def write(session: AsyncClientSession) -> None:
        # Behind the user's guard: a deletion in flight and this create conflict (review),
        # and so do two creates at once, so the limit below is counted with the other's
        # child either committed or not started, and two can't both take the last place.
        user_stone = [tombstone_key("user", caller.user_id)]
        await write_guards(runtime.db, user_stone, location=caller.location, session=session)
        # Not for an account being deleted: the user's tombstone.
        if await is_tombstoned(runtime.db, user_stone, session, location=caller.location):
            raise _error(409, "account_deleting", "This account is being deleted.")
        # A token from before a consent withdrawal still claims `onboarded` (withdrawals.py).
        if await withdrawals.refuses(
            runtime.db, caller.user_id, caller.location, caller.iat_ms, session
        ):
            raise onboarding_required()
        if await children.count_documents(live, session=session) >= MAX_CHILDREN:
            raise _error(422, "child_limit", f"A parent can have at most {MAX_CHILDREN} children.")
        await children.insert_one(doc, session=session)
        await _event(runtime, doc, session)

    await _transaction(runtime, write)
    return await _view(runtime, doc)


@router.get(
    "/{id}",
    dependencies=[Depends(per_user("60/minute"))],
    description="One child.",
)
async def get_child(id: ChildId, runtime: Ready, caller: SignedIn) -> Child:
    return await _view(runtime, await _owned(runtime, caller, id))


PATCH_ATTEMPTS = 3


class _Stale(Exception):
    """The child changed after it was read (its version moved)."""


def _upload_error(exc: UploadError) -> HTTPException:
    """A refused avatar_key, with common.uploads' codes named for avatars as the API says."""
    code = {"not_uploaded": "avatar_not_uploaded", "too_large": "avatar_too_large"}.get(
        exc.code, exc.code
    )
    return _error(422, code, str(exc))


@router.patch(
    "/{id}",
    dependencies=[Depends(per_user("30/minute"))],
    description="Change a child's profile. `null` clears an optional field; "
    "an `avatar_key` from avatar/presign must be this child's uploaded photo, ≤ 5 MB.",
)
async def update_child(id: ChildId, body: ChildPatch, runtime: Ready, caller: SignedIn) -> Child:
    before = await _owned(runtime, caller, id)
    requested: dict[str, Any] = {name: getattr(body, name) for name in body.model_fields_set}
    if requested.get("avatar_key"):
        if runtime.uploads is None:
            raise _error(503, "uploads_not_configured", "Photo uploads aren't configured.")
        try:
            await runtime.uploads.accept(requested["avatar_key"], before["location"], id, "avatar")
        except UploadError as exc:
            raise _upload_error(exc) from exc
        requested["avatar_id"] = None
    elif requested.get("avatar_id"):
        requested["avatar_key"] = None
    now = datetime.now(UTC)
    result: dict[str, Any] = {}

    async def write(session: AsyncClientSession) -> None:
        # What changes, and whether the copies must hear of it, is decided against the
        # version read: a concurrent PATCH in between makes the update find nothing.
        changes = dict(requested)
        merged = {**before, **changes}
        if not before["progress"]["profile"] and profile_complete(merged):
            changes["progress.profile"] = True  # one-way: set once, never cleared (12.4)
        copied_changed = "progress.profile" in changes or any(
            name in changes and changes[name] != before.get(name) for name in SNAPSHOT_FIELDS
        )
        updated = await runtime.db[CHILDREN].find_one_and_update(
            {
                "_id": id,
                "location": before["location"],
                "user_id": caller.user_id,
                "is_deleted": False,
                "version": before["version"],
            },
            {"$set": {**changes, "updated_at": now}, "$inc": {"version": 1}},
            return_document=ReturnDocument.AFTER,
            session=session,
        )
        if updated is None:
            raise _Stale()
        if changes.get("avatar_key"):
            await upload_tracking.attached(
                runtime.db, [changes["avatar_key"]], location=before["location"], session=session
            )
        old_key = before.get("avatar_key")
        if old_key and old_key != updated.get("avatar_key"):
            # The replaced or cleared photo: tracked in this commit, so the sweep deletes it
            # if the delete after the commit fails.
            await upload_tracking.replaced(
                runtime.db, old_key, location=before["location"], child_id=id, session=session
            )
        if copied_changed:
            await _event(runtime, updated, session)
        result["doc"] = updated

    for _ in range(PATCH_ATTEMPTS):
        try:
            await _transaction(runtime, write)
            break
        except _Stale:
            before = await _owned(runtime, caller, id)  # 404 if deleted in between
    else:
        raise _error(409, "child_changed", "The child changed while updating; try again.")
    old_key = before.get("avatar_key")
    if old_key and old_key != result["doc"].get("avatar_key") and runtime.uploads is not None:
        # The replaced or cleared photo, after the change committed (tracked by `replaced`).
        await upload_tracking.delete_now(
            runtime.db, runtime.uploads, old_key, location=before["location"]
        )
    return await _view(runtime, result["doc"])


@router.delete(
    "/{id}",
    status_code=204,
    response_model=None,
    dependencies=[Depends(per_user("10/minute"))],
    description="Delete a child: hidden everywhere at once, purged after 30 days.",
)
async def delete_child(id: ChildId, runtime: Ready, caller: SignedIn) -> Response:
    before = await _owned(runtime, caller, id)
    now = datetime.now(UTC)

    async def write(session: AsyncClientSession) -> None:
        updated = await runtime.db[CHILDREN].find_one_and_update(
            {
                "_id": id,
                "location": before["location"],
                "user_id": caller.user_id,
                "is_deleted": False,
            },
            {
                "$set": {"is_deleted": True, "deleted_at": now, "updated_at": now},
                "$inc": {"version": 1},
            },
            return_document=ReturnDocument.AFTER,
            session=session,
        )
        if updated is None:
            raise _not_found()
        await _event(runtime, updated, session)

    await _transaction(runtime, write)
    return Response(status_code=204)


@router.post(
    "/{id}/avatar/presign",
    dependencies=[Depends(per_user("20/minute"))],
    description="A 5-minute form upload of the child's photo straight to S3: "
    "POST `upload_fields`, then the file as `file`, to `upload_url`; S3 refuses another "
    "key or type, or over 5 MB. Then PATCH the child with the returned `avatar_key`.",
)
async def presign_avatar(
    id: ChildId, body: PresignIn, runtime: Ready, caller: SignedIn
) -> PresignOut:
    child = await _owned(runtime, caller, id)
    if runtime.uploads is None:
        raise _error(503, "uploads_not_configured", "Photo uploads aren't configured.")
    try:
        key = runtime.uploads.new_key(child["location"], id, "avatar", body.content_type)
    except UploadError as exc:
        raise _error(415, exc.code, str(exc)) from exc
    try:
        upload_url, upload_fields = await runtime.uploads.presign_post(key, body.content_type)
        avatar_url = await runtime.uploads.presign_get(key)
        await upload_tracking.record_presigned(
            runtime.db, key, location=child["location"], child_id=id
        )
    except Exception as exc:
        _logger.exception("children: presigning failed")
        raise _error(502, "upload_url_failed", "Couldn't create an upload URL.") from exc
    return PresignOut(
        upload_url=upload_url, upload_fields=upload_fields, avatar_key=key, avatar_url=avatar_url
    )


async def _release_done(runtime: Runtime, doc: Mapping[str, Any]) -> bool:
    """Release's own answer; 503 with Retry-After if it can't be asked or answers oddly."""
    owner = CONNECT_UNLOCKED_BY
    unavailable = HTTPException(
        status_code=503,
        detail={"code": f"{owner}_unavailable", "msg": "Try again in a moment."},
        headers={"Retry-After": str(RETRY_AFTER_SECONDS)},
    )
    try:
        response = await runtime.internal.get(
            owner, f"/internal/{owner}/children/{doc['_id']}/status?location={doc['location']}"
        )
    except InternalUnavailable as exc:
        raise unavailable from exc
    if response.status_code == 404:
        return False
    if response.status_code != 200:
        raise unavailable
    try:
        return bool(checked_answer(response.json(), STATUS_ANSWER)["completed"])
    except ValueError as exc:
        raise unavailable from exc


@router.post(
    "/{id}/connect/visit",
    dependencies=[Depends(per_user("30/minute"))],
    description="Record that the parent opened Connect: sets "
    "`progress.connect` once. Locked until Release is done (release is asked first).",
)
async def connect_visit(id: ChildId, runtime: Ready, caller: SignedIn) -> ProgressOut:
    before = await _owned(runtime, caller, id)
    if before["progress"]["connect"]:
        return ProgressOut(progress=Progress(**before["progress"]))
    changes = {"progress.connect": True}
    if not before["progress"][CONNECT_UNLOCKED_BY]:
        if not await _release_done(runtime, before):
            raise _error(403, "circle_locked", "Finish Release first.")
        # Confirmed by its owner: set now, so Home agrees before release.completed arrives
        # (one-way, so that event then changes nothing).
        changes[f"progress.{CONNECT_UNLOCKED_BY}"] = True
    result: dict[str, Any] = {}

    async def write(session: AsyncClientSession) -> None:
        updated = await runtime.db[CHILDREN].find_one_and_update(
            {
                "_id": id,
                "location": before["location"],
                "user_id": caller.user_id,
                "is_deleted": False,
                "progress.connect": {"$ne": True},
            },
            {"$set": {**changes, "updated_at": datetime.now(UTC)}, "$inc": {"version": 1}},
            return_document=ReturnDocument.AFTER,
            session=session,
        )
        if updated is not None:
            await _event(runtime, updated, session)
        result["doc"] = updated

    await _transaction(runtime, write)
    # None: another visit set it first, or the child was deleted meanwhile (404).
    doc = result["doc"] or await _owned(runtime, caller, id)
    return ProgressOut(progress=Progress(**doc["progress"]))


# ── child view: the child's activity (docs/child-view-build-plan.md, 2.1) ──────────

ChildDay = Annotated[
    str,
    Query(
        alias="date",
        pattern=kids.DATE_PATTERN,
        description="The child's own day (their device's date), YYYY-MM-DD: within a day of "
        "the server's.",
    ),
]
PowerIndex = Annotated[int, Field(ge=0, le=kids.POWER_COUNT - 1)]


class FlipPower(BaseModel):
    """The child opened a Discover power: +1 the first time, +3 once all are open."""

    model_config = _Strict
    type: Literal["flip_power"]
    power: PowerIndex


class TryPower(BaseModel):
    """The child did a power's "Try this today": +1 once a day per power."""

    model_config = _Strict
    type: Literal["try_power"]
    power: PowerIndex


class GameBest(BaseModel):
    """A Discover mini game finished: kept when it's the child's best time. No stars."""

    model_config = _Strict
    type: Literal["game_best"]
    game: Literal["focus", "curious", "order", "draw", "climb", "voice", "energy"]
    seconds: float = Field(ge=kids.BEST_MIN_SECONDS, le=kids.BEST_MAX_SECONDS)


class MoodIn(BaseModel):
    """Release's check-in for the child's day: +1 once a day; a second one that day
    replaces it."""

    model_config = _Strict
    type: Literal["mood"]
    mood: Literal["great", "good", "okay", "low", "upset"]
    note: str | None = Field(default=None, max_length=kids.NOTE_MAX)


class ShowWin(BaseModel):
    """Connect's "Show my grown-up": keeps a win for the parent to share (P.2). No stars."""

    model_config = _Strict
    type: Literal["show_win"]
    key: Annotated[str, StringConstraints(pattern=kids.WIN_KEY_PATTERN)]
    title: Annotated[
        str, StringConstraints(min_length=1, max_length=kids.WIN_TITLE_MAX, strip_whitespace=True)
    ]


KidEvent = Annotated[
    FlipPower | TryPower | GameBest | MoodIn | ShowWin,
    Field(discriminator="type"),
]


class KidMood(BaseModel):
    mood: str
    note: str | None


class ShownWin(BaseModel):
    title: str
    at: datetime


class KidCircles(BaseModel):
    """Which circles the child has done in child view; each opens the next."""

    discover: bool
    grow: bool
    transform: bool
    release: bool
    connect: bool


class KidActivity(BaseModel):
    stars: int
    circles_done: KidCircles
    flipped_powers: list[int]
    discover_badge: bool
    tried_today: list[int] = Field(description='Powers whose "Try this today" is done today.')
    best_times: dict[str, float]
    moods: dict[str, KidMood] = Field(description="The last 62 days' moods, newest first.")
    shown: dict[str, ShownWin] = Field(
        default_factory=dict, description='The wins "Show my grown-up" kept, by key.'
    )


def _kid_view(doc: Mapping[str, Any], day: str) -> KidActivity:
    awards = doc.get("awards", {})
    return KidActivity(
        stars=int(doc.get("stars", 0)),
        circles_done=KidCircles(**kids.circles_done(doc)),
        flipped_powers=sorted(set(doc.get("flipped_powers", []))),
        discover_badge=kids.BADGE_DISCOVER in awards,
        tried_today=kids.tried_on(awards, day),
        best_times={game: float(t) for game, t in doc.get("best_times", {}).items()},
        moods={
            d: KidMood(**m)
            for d, m in kids.recent_moods(doc.get("moods", {}), date.fromisoformat(day)).items()
        },
        shown={key: ShownWin(**win) for key, win in doc.get("shown", {}).items()},
    )


def _child_day(day: str, now: datetime) -> str:
    try:
        return kids.check_day(day, now).isoformat()
    except ValueError as exc:
        raise _error(422, "bad_date", "That isn't today's date.") from exc


async def _kid_doc(
    runtime: Runtime, child: Mapping[str, Any], session: AsyncClientSession | None = None
) -> Mapping[str, Any]:
    doc = await runtime.db[KID_ACTIVITY].find_one(
        {"_id": child["_id"], "location": child["location"]}, session=session
    )
    return doc or kids.empty(child["_id"], child["user_id"], child["location"], datetime.now(UTC))


@router.get(
    "/{id}/kids",
    dependencies=[Depends(per_user("60/minute"))],
    description="What the child has done in child view: stars, Discover's "
    "flipped powers and best times, and the last 62 days' moods. `?date=` is the child's day.",
)
async def kid_activity(id: ChildId, day: ChildDay, runtime: Ready, caller: SignedIn) -> KidActivity:
    child = await _owned(runtime, caller, id)
    return _kid_view(await _kid_doc(runtime, child), _child_day(day, datetime.now(UTC)))


@router.post(
    "/{id}/kids/events",
    dependencies=[Depends(per_user("120/minute"))],
    description="One thing the child did in child view (the child uses the parent's "
    "session). The server gives the stars, each once. Refused with `circle_locked` "
    "while the action's circle isn't open in child view: Discover once the chat is done, "
    "each other once the one before is done there (`circles_done`). Grow's worlds and "
    "Transform's quests aren't sent here: grow and transform publish them (`grow.world_played`, "
    "`transform.quest_logged`) with the run or the log, and children records them.",
)
async def kid_event(
    id: ChildId,
    day: ChildDay,
    runtime: Ready,
    caller: SignedIn,
    body: Annotated[KidEvent, Body()],
) -> KidActivity:
    child = await _owned(runtime, caller, id)
    now = datetime.now(UTC)
    today = _child_day(day, now)
    circle = kids.ACTION_CIRCLE[body.type]
    done = kids.circles_done(await _kid_doc(runtime, child))
    if not kids.circle_open(circle, child["progress"], done):
        raise _error(403, "circle_locked", f"{circle.capitalize()} isn't open yet.")
    db = runtime.db
    where = {"_id": id, "location": child["location"]}
    result: dict[str, Any] = {}

    async def write(session: AsyncClientSession) -> None:
        # Not for a child or account being deleted: their tombstones, behind their guards,
        # so a deletion in flight and this write conflict and one runs again.
        stones = [tombstone_key("user", child["user_id"]), tombstone_key("child", id)]
        await write_guards(db, stones, location=child["location"], session=session)
        if await is_tombstoned(db, stones, session, location=child["location"]):
            raise _not_found()
        live = await db[CHILDREN].find_one({**where, "is_deleted": False}, session=session)
        if live is None:
            raise _not_found()
        await kids.ensure_doc(db, child, now, session)
        if isinstance(body, FlipPower):
            await kids.give_award(
                db, child, f"power:{body.power}", now,
                {"$addToSet": {"flipped_powers": body.power}}, session,
            )  # fmt: skip
            doc = await _kid_doc(runtime, child, session)
            if len(set(doc["flipped_powers"])) >= kids.POWER_COUNT:
                await kids.give_award(db, child, kids.BADGE_DISCOVER, now, session=session)
        elif isinstance(body, TryPower):
            await kids.give_award(db, child, f"try:{body.power}:{today}", now, session=session)
        elif isinstance(body, ShowWin):
            doc = await _kid_doc(runtime, child, session)
            if body.key not in doc.get("shown", {}) and len(doc.get("shown", {})) >= kids.SHOWN_MAX:
                raise _error(409, "shown_full", "Your grown-up has lots to see already.")
            await db[KID_ACTIVITY].update_one(
                where,
                {
                    "$set": {
                        f"shown.{body.key}": {"title": body.title, "at": now},
                        "updated_at": now,
                    },
                    "$inc": {"version": 1},
                },
                session=session,
            )
        elif isinstance(body, GameBest):
            best = f"best_times.{body.game}"
            await db[KID_ACTIVITY].update_one(
                {**where, "$or": [{best: {"$exists": False}}, {best: {"$gt": body.seconds}}]},
                {"$set": {best: body.seconds, "updated_at": now}, "$inc": {"version": 1}},
                session=session,
            )
        else:
            note = body.note or None
            await db[KID_ACTIVITY].update_one(
                where,
                {
                    "$set": {
                        f"moods.{today}": {"mood": body.mood, "note": note, "at": now},
                        "updated_at": now,
                    },
                    "$inc": {"version": 1},
                },
                session=session,
            )
            await kids.give_award(db, child, f"mood:{today}", now, session=session)
        result["doc"] = await _kid_doc(runtime, child, session)

    await _transaction(runtime, write)
    return _kid_view(result["doc"], today)


class Intros(BaseModel):
    seen: list[IntroKey] = Field(
        description="The child's intros that are done (played to the end, or skipped), on any "
        "device: "
        "`circles` (the circles' entrance), `grow` and `transform` (parent view's entry "
        "videos), `kids_grow` and `kids_transform` (child view's), `discover` and "
        "`kids_discover` (the Discover portal, parent view's and child view's)."
    )


IntroKeyPath = Annotated[IntroKey, Path(description="The intro that is done")]


async def _intros_doc(
    runtime: Runtime, child: Mapping[str, Any], session: AsyncClientSession | None = None
) -> dict[str, Any] | None:
    return await runtime.db[CHILD_INTROS].find_one(
        {"_id": child["_id"], "location": child["location"]}, session=session
    )


@router.get(
    "/{id}/intros",
    dependencies=[Depends(per_user("60/minute"))],
    description="Which of the child's intros have played (child view uses the parent's "
    "session): each plays once per child, on any device.",
)
async def child_intros(id: ChildId, runtime: Ready, caller: SignedIn) -> Intros:
    child = await _owned(runtime, caller, id)
    return Intros(seen=intros.seen(await _intros_doc(runtime, child)))


@router.post(
    "/{id}/intros/{key}",
    dependencies=[Depends(per_user("60/minute"))],
    description="Record that one of the child's intros is done: played to the end, or "
    "skipped. Marking one already done changes nothing.",
)
async def mark_intro(id: ChildId, key: IntroKeyPath, runtime: Ready, caller: SignedIn) -> Intros:
    child = await _owned(runtime, caller, id)
    db = runtime.db
    now = datetime.now(UTC)
    result: dict[str, Any] = {}

    async def write(session: AsyncClientSession) -> None:
        # Not for a child or account being deleted: their tombstones, behind their guards,
        # so a deletion in flight and this write conflict and one runs again.
        stones = [tombstone_key("user", child["user_id"]), tombstone_key("child", id)]
        await write_guards(db, stones, location=child["location"], session=session)
        if await is_tombstoned(db, stones, session, location=child["location"]):
            raise _not_found()
        live = await db[CHILDREN].find_one(
            {"_id": id, "location": child["location"], "is_deleted": False}, session=session
        )
        if live is None:
            raise _not_found()
        await db[CHILD_INTROS].update_one(
            {"_id": id, "location": child["location"]},
            {
                "$addToSet": {"seen": key},
                "$set": {"updated_at": now},
                "$setOnInsert": intros.on_insert(child["user_id"], child["location"], now),
            },
            upsert=True,
            session=session,
        )
        result["doc"] = await _intros_doc(runtime, child, session)

    await _transaction(runtime, write)
    return Intros(seen=intros.seen(result["doc"]))


class AiReportIn(BaseModel):
    """`POST /children/{id}/ai-reports`: AI content the parent flags (docs/compliance.md C-22).
    Where it was and why, never a copy of the text (children/app/reports.py)."""

    model_config = _Strict
    section: reports.Section = Field(description="Where the content was shown")
    reason: reports.Reason
    area_id: str | None = Field(
        default=None, max_length=reports.REF_MAX, description="The growth area, if any"
    )
    item: str | None = Field(
        default=None,
        max_length=reports.REF_MAX,
        description="Which item in the section (an observation's id, a milestone's number)",
    )


class AiReportOut(BaseModel):
    id: str


@router.post(
    "/{id}/ai-reports",
    status_code=201,
    dependencies=[Depends(per_user("20/hour"))],
    description="Report AI-generated content about the child as offensive, harmful or wrong "
    "(Google Play's AI-generated content policy): the operator reviews reports to change the "
    "prompts and filters. Stored with the child and deleted with them.",
)
async def report_ai_content(
    id: ChildId, body: AiReportIn, runtime: Ready, caller: SignedIn
) -> AiReportOut:
    child = await _owned(runtime, caller, id)
    db = runtime.db
    doc = reports.new_report(
        child, body.section, body.reason, body.area_id, body.item, datetime.now(UTC)
    )

    async def write(session: AsyncClientSession) -> None:
        # Not for a child or account being deleted, as mark_intro: behind their guards.
        stones = [tombstone_key("user", child["user_id"]), tombstone_key("child", id)]
        await write_guards(db, stones, location=child["location"], session=session)
        if await is_tombstoned(db, stones, session, location=child["location"]):
            raise _not_found()
        live = await db[CHILDREN].find_one(
            {"_id": id, "location": child["location"], "is_deleted": False}, session=session
        )
        if live is None:
            raise _not_found()
        await db[reports.AI_REPORTS].insert_one(doc, session=session)

    await _transaction(runtime, write)
    _logger.info(
        "ai_report id=%s",
        doc["_id"],
        extra={"circle": doc["circle"], "section": doc["section"], "reason": doc["reason"]},
    )
    return AiReportOut(id=doc["_id"])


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


@internal_router.get(
    "/children/{id}",
    tags=["internal"],
    description="A child's child_access fields, deleted or not, for a circle's read-through "
    "(7.5). The caller checks `user_id` against its own request.",
)
async def internal_child(
    id: ChildId,
    location: Annotated[str, Query(pattern=LOCATION_PATTERN)],
    runtime: Ready,
    _caller: Annotated[str, Depends(allow_callers(*INTERNAL_CALLERS))],
) -> ChildAccess:
    doc = await runtime.db[CHILDREN].find_one({"_id": id, "location": location})
    if doc is None:
        raise HTTPException(status_code=404, detail="Not Found")
    return ChildAccess(
        child_id=doc["_id"],
        user_id=doc["user_id"],
        location=doc["location"],
        name=doc["name"],
        age=doc.get("age"),
        gender=doc.get("gender"),
        is_deleted=bool(doc.get("is_deleted")),
        progress=Progress(**{flag: bool(doc["progress"].get(flag)) for flag in PROGRESS_FLAGS}),
        version=doc["version"],
    )


def _photos_of(collection: str, doc: Mapping[str, Any]) -> list[str]:
    """A child's avatar, for the export's download links."""
    key = doc.get("avatar_key") if collection == CHILDREN else None
    return [key] if key else []


add_export_route(
    internal_router, service=SERVICE, collections=(CHILDREN, KID_ACTIVITY, CHILD_INTROS, reports.AI_REPORTS, withdrawals.CONSENT_WITHDRAWALS),
    ready=runtime_ready, files_of=_photos_of,
)  # fmt: skip


internal_app.include_router(internal_router)
