"""Account export, each service's part (docs/cognito-auth-plan.md 4.6; GDPR Articles 15 and 20).

`GET /api/v1/users/me/export` is the users service's. It asks every service that holds user
data (the deletion participants, `common/deletion.py`) for its part on that service's internal
API, `GET /internal/export/{location}/{user_id}`, which only users may call. Each service
answers from its own database, so an export never reads another jurisdiction's data (2.3).

A service exports what it owns, not its copies of other services' data (`child_access`,
the `*_inputs` collections): the owner exports those. `add_export_route` registers the route
with the service's own collections; each one is read by `{location, user_id}`, the key every
deletion uses too, so what deletion removes and what export returns are the same documents.
A photo a document names comes back as a short-lived download link (`files`).
"""

import datetime as dt
from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence
from typing import Annotated, Any, Protocol

from fastapi import Depends, HTTPException, Path
from pydantic import BaseModel

from common.internal_client import allow_callers
from common.models import CHILD_ID_PATTERN
from common.routers import PolicyRouter

EXPORT_CALLERS: tuple[str, ...] = ("users",)

# More than any one parent has (a few children, a document or two per circle each): past it the
# export is refused rather than cut short, since a partial copy would read as the whole one.
MAX_DOCUMENTS = 2000

# A uid is a uuid4 (the `custom:uid` attribute, 4.11), the same shape as a child id.
USER_ID_PATTERN = CHILD_ID_PATTERN
LOCATION_PATTERN = r"^[a-z0-9_-]{1,16}$"


class ExportFile(BaseModel):
    """A photo one of the exported documents names, with a link to download it."""

    collection: str
    document_id: str
    key: str
    url: str | None  # None where the service runs without its bucket (local, unconfigured)


class ServiceExport(BaseModel):
    """One service's part of an account export."""

    service: str
    collections: dict[str, list[dict[str, Any]]]
    files: list[ExportFile]


class ExportTooLarge(Exception):
    """A collection holds more than MAX_DOCUMENTS of the user's documents."""


def export_path(location: str, user_id: str) -> str:
    return f"/internal/export/{location}/{user_id}"


def plain(value: Any) -> Any:
    """`value` as JSON: datetimes in ISO 8601 UTC (MongoDB hands back naive UTC ones)."""
    if isinstance(value, dt.datetime):
        aware = value if value.tzinfo else value.replace(tzinfo=dt.UTC)
        return aware.astimezone(dt.UTC).isoformat().replace("+00:00", "Z")
    if isinstance(value, Mapping):
        return {str(k): plain(v) for k, v in value.items()}
    if isinstance(value, list | tuple):
        return [plain(v) for v in value]
    return value


FilesOf = Callable[[str, Mapping[str, Any]], Iterable[str]]
Presign = Callable[[str], Awaitable[str]]


async def export_user(
    db: Any,
    collections: Sequence[str],
    *,
    service: str,
    location: str,
    user_id: str,
    files_of: FilesOf | None = None,
    presign: Presign | None = None,
) -> ServiceExport:
    """The user's documents in each of `collections`, oldest id first, and their photos."""
    out: dict[str, list[dict[str, Any]]] = {}
    files: list[ExportFile] = []
    for name in collections:
        docs = (
            await db[name]
            .find({"location": location, "user_id": user_id})
            .sort("_id", 1)
            .to_list(MAX_DOCUMENTS + 1)
        )
        if len(docs) > MAX_DOCUMENTS:
            raise ExportTooLarge(f"{service}.{name} has more than {MAX_DOCUMENTS} documents")
        out[name] = [plain(doc) for doc in docs]
        for doc in docs:
            for key in files_of(name, doc) if files_of else ():
                url = await presign(key) if presign else None
                files.append(
                    ExportFile(collection=name, document_id=str(doc["_id"]), key=key, url=url)
                )
    return ServiceExport(service=service, collections=out, files=files)


class _HasDb(Protocol):
    db: Any


def add_export_route(
    router: PolicyRouter,
    *,
    service: str,
    collections: Sequence[str],
    ready: Callable[..., Any],
    files_of: FilesOf | None = None,
) -> None:
    """Registers `GET /export/{location}/{user_id}` on `router` (the service's `/internal`
    router), for users only. `ready` is the service's `runtime_ready` dependency; a runtime
    with an `uploads` client presigns the photos `files_of` names."""
    if not collections:
        raise ValueError("an export needs at least one collection")
    names = tuple(collections)
    # Without `from __future__ import annotations` here: FastAPI reads these annotations at
    # registration, and a string one couldn't see `ready`, a local name.

    @router.get(
        "/export/{location}/{user_id}",
        tags=["internal"],
        response_model=ServiceExport,
        description=f"{service}'s part of an account export (cognito-auth-plan.md 4.6): the "
        f"user's documents in {', '.join(names)}. Only users may call it.",
    )
    async def export(
        location: Annotated[str, Path(pattern=LOCATION_PATTERN)],
        user_id: Annotated[str, Path(pattern=USER_ID_PATTERN)],
        runtime: Annotated[_HasDb, Depends(ready)],
        _caller: Annotated[str, Depends(allow_callers(*EXPORT_CALLERS))],
    ) -> ServiceExport:
        uploads = getattr(runtime, "uploads", None)
        try:
            return await export_user(
                runtime.db, names, service=service, location=location, user_id=user_id,
                files_of=files_of, presign=uploads.presign_get if uploads else None,
            )  # fmt: skip
        except ExportTooLarge as exc:
            raise HTTPException(
                status_code=413, detail={"code": "export_too_large", "msg": str(exc)}
            ) from exc
