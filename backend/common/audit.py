"""The audit trail written by the access policies (common.authz).

Every denial is an audit event: a caller refused because the first-run step isn't done
(403), or asking for someone else's data (404). There are no roles (docs/cognito-auth-plan.md
4.10), so no access is privileged and an allowed request isn't recorded. Each event goes to
the sinks of the service's AuditLog: by default a JSON line on the `buddy.audit` logger, which
goes to the service's own log group (no dedicated audit log group is built).

Only ids are ever recorded, never values.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable, Iterable
from dataclasses import asdict, dataclass

from starlette.requests import Request

AUDIT_LOGGER = "buddy.audit"

_logger = logging.getLogger(AUDIT_LOGGER)
_errors = logging.getLogger(__name__)


@dataclass(frozen=True)
class AuditEvent:
    """A denied check: who asked, which check refused them (`signed_in`, `self`), for whose
    data, and the status they got."""

    actor_id: str
    check: str
    subject_id: str | None
    status: int
    method: str
    route: str
    request_id: str | None
    source_ip: str | None

    def to_dict(self) -> dict[str, object]:
        return asdict(self)


AuditSink = Callable[[AuditEvent], None]


def log_sink(event: AuditEvent) -> None:
    _logger.info(json.dumps({"audit": event.to_dict()}, sort_keys=True))


class AuditLog:
    def __init__(self, sinks: Iterable[AuditSink] = (log_sink,)) -> None:
        self.sinks: list[AuditSink] = list(sinks)

    def record(self, event: AuditEvent) -> None:
        for sink in self.sinks:
            # A broken sink must not turn a refusal into an error, nor stop the other
            # sinks; the failure itself is logged.
            try:
                sink(event)
            except Exception:
                _errors.exception("audit sink %r failed", sink)


def source_ip(request: Request) -> str | None:
    """The viewer's IP: CloudFront's `CloudFront-Viewer-Address` ("ip:port"), else the peer."""
    viewer = request.headers.get("cloudfront-viewer-address")
    if viewer:
        return viewer.rsplit(":", 1)[0].strip("[]")
    return request.client.host if request.client else None


def route_template(request: Request) -> str:
    """The route's path template (`/api/v1/users/{user_id}/profile`), not the concrete path."""
    route = request.scope.get("route")
    return getattr(route, "path", None) or request.url.path
