"""Can this task reach MongoDB and Valkey? A signal apart from /health (production-readiness
review, OBS-01 fix 9).

Each service's `/health` stays shallow: the ALB replaces tasks that fail it, so a check of
Mongo or Valkey there would take every task out together when one of them blips, which is a
cascading failure. Instead every runtime (HTTP services and workers) runs this probe in the
background: once a minute it pings each dependency it has, with a short time limit, and for
each one it can't reach it logs a line with a top-level `dependency_unreachable` field naming
it (`mongo` or `valkey`). The task keeps serving; only the signal says so.

The backend stack counts those lines from every runtime's log group into one metric,
`DependencyUnreachable` in `Superpower/dependencies`, by dependency
(infra-live-backend/terraform/cloudwatch.tf), and alarms when they keep coming. The log
stream names the task, so "which task" is in the logs, and the metric needs no task id.

    runtime.dependency_probe = start_dependency_probe(
        service="users", mongo=runtime.client, valkey=runtime.cache
    )
    ...
    stop_dependency_probe(runtime.dependency_probe)
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping
from typing import Any

INTERVAL_SECONDS = 60.0
# Under the interval, and short enough that a hung connection shows up the same minute.
TIMEOUT_SECONDS = 5.0
FIELD = "dependency_unreachable"

Check = Callable[[], Awaitable[Any]]

_logger = logging.getLogger(__name__)


def unreachable(dependency: str) -> dict[str, str]:
    """The `extra=` for the line a failed check writes: `dependency_unreachable=<name>`."""
    return {FIELD: dependency}


def mongo_check(client: Any) -> Check:
    """`ping` on the admin database: any signed-in user may run it, and it touches no data."""
    return lambda: client.admin.command("ping")


def valkey_check(cache: Any) -> Check:
    """`PING`: in every service's access string (`+@connection`, modules/redis)."""
    return lambda: cache.ping()


def checks_for(*, mongo: Any = None, valkey: Any = None) -> dict[str, Check]:
    """The checks for the clients this runtime has: none for a client it doesn't use."""
    checks: dict[str, Check] = {}
    if mongo is not None:
        checks["mongo"] = mongo_check(mongo)
    if valkey is not None:
        checks["valkey"] = valkey_check(valkey)
    return checks


async def probe_once(
    checks: Mapping[str, Check], *, service: str, timeout: float = TIMEOUT_SECONDS
) -> dict[str, bool]:
    """Run every check, side by side; log each one that fails or takes too long."""

    async def one(name: str, check: Check) -> bool:
        try:
            await asyncio.wait_for(check(), timeout)
        except asyncio.CancelledError:
            raise
        except Exception as err:  # noqa: BLE001 - any failure means "unreachable"
            reason = "timeout" if isinstance(err, TimeoutError) else type(err).__name__
            _logger.warning(
                "dependency unreachable: %s (%s)",
                name,
                reason,
                extra={**unreachable(name), "service": service, "reason": reason},
            )
            return False
        return True

    names = list(checks)
    results = await asyncio.gather(*(one(n, checks[n]) for n in names))
    return dict(zip(names, results, strict=True))


async def run_probe(
    checks: Mapping[str, Check],
    *,
    service: str,
    interval: float = INTERVAL_SECONDS,
    timeout: float = TIMEOUT_SECONDS,
) -> None:
    """Probe every `interval` seconds until cancelled. The first probe waits one interval,
    so a task starting up (and retrying its own connections) doesn't report itself."""
    while True:
        await asyncio.sleep(interval)
        await probe_once(checks, service=service, timeout=timeout)


def start_dependency_probe(
    *,
    service: str,
    mongo: Any = None,
    valkey: Any = None,
    interval: float = INTERVAL_SECONDS,
    timeout: float = TIMEOUT_SECONDS,
) -> asyncio.Task[None] | None:
    """Start the probe for the clients given; None if there are none or `interval` is 0."""
    checks = checks_for(mongo=mongo, valkey=valkey)
    if not checks or interval <= 0:
        return None
    return asyncio.create_task(
        run_probe(checks, service=service, interval=interval, timeout=timeout),
        name=f"{service}-dependency-probe",
    )


def stop_dependency_probe(task: asyncio.Task[None] | None) -> None:
    """For a runtime's aclose: cancel the probe if it's running."""
    if task is not None and not task.done():
        task.cancel()
