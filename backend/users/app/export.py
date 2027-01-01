"""The account export, gathered (docs/cognito-auth-plan.md 4.6; GDPR Articles 15 and 20).

`GET /users/me/export` returns one JSON document: users' own records (the account and the
profile), the user's Cognito record (AdminGetUser: never credentials), and each service's part,
asked of every deletion participant at once on its internal API (`common/export.py`). Each
service answers from its own region's database, so an export never reads another
jurisdiction's data (2.3).

All or nothing: one service that can't answer makes the whole export a 503, since a partial
copy would read as the whole one.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping
from typing import Any

import httpx
from pydantic import ValidationError

from common.export import ServiceExport, export_path, plain
from common.internal_client import InternalUnavailable
from users.app.runtime import Runtime
from users.app.store import USERS

_logger = logging.getLogger(__name__)

# Never handed back: how users keeps the record, not what it records about the person.
_ACCOUNT_INTERNAL = ("deletion", "schema_version")


class ExportUnavailable(Exception):
    """A service didn't answer with its part."""


def own_records(account: Mapping[str, Any], profile: Mapping[str, Any] | None) -> dict[str, Any]:
    """users' own part: the account record and the profile."""
    kept = {k: v for k, v in account.items() if k not in _ACCOUNT_INTERNAL}
    return {"account": plain(kept), "profile": plain(profile) if profile else None}


async def _part(runtime: Runtime, service: str, location: str, user_id: str) -> ServiceExport:
    try:
        response = await runtime.internal.get(service, export_path(location, user_id))
    except (InternalUnavailable, httpx.HTTPError) as exc:
        # Unreachable, or too slow to answer (a read timeout isn't retried).
        _logger.warning("export: %s unreachable", service, extra={"error_type": type(exc).__name__})
        raise ExportUnavailable(service) from exc
    if response.status_code != 200:
        _logger.warning("export: %s answered %d", service, response.status_code)
        raise ExportUnavailable(service)
    try:
        part = ServiceExport.model_validate(response.json())
    except (ValueError, ValidationError) as exc:
        _logger.warning("export: %s answered something else", service)
        raise ExportUnavailable(service) from exc
    if part.service != service:
        _logger.warning("export: %s answered as %s", service, part.service)
        raise ExportUnavailable(service)
    return part


async def services(runtime: Runtime, location: str, user_id: str) -> dict[str, ServiceExport]:
    """Every participant's part, asked at once. ExportUnavailable if any can't answer."""
    names = list(runtime.settings.participants)
    results = await asyncio.gather(
        *(_part(runtime, name, location, user_id) for name in names), return_exceptions=True
    )
    parts: dict[str, ServiceExport] = {}
    for name, result in zip(names, results, strict=True):
        if isinstance(result, BaseException):
            raise result
        parts[name] = result
    return parts


async def profile_of(runtime: Runtime, account: Mapping[str, Any]) -> dict[str, Any] | None:
    found: dict[str, Any] | None = await runtime.db[USERS].find_one(
        {"_id": account["_id"], "location": account["location"]}
    )
    return found
