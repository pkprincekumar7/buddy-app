"""users' worker: account deletion's events (docs/cognito-auth-plan.md 4.9) — the outbox
relay, which publishes `user.deletion_requested` (and `user.child_data_withdrawn`, 4.8); the `user.data_deleted` consumer, which
finishes a deletion once every service has confirmed; the sweep, which retries a
deletion's Cognito steps and reports a stuck one (users.app.deletion); and, hourly, the
inactive-account rule, which warns and then deletes accounts unused for two years
(users.app.inactivity).

    python -m users.worker

One per region. Needs the service's configuration plus EVENTS_TOPIC_ARN and
EVENTS_QUEUE_URL.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import signal
import sys
from typing import Any

from common.events import Consumer, ReceivedEvent, Relay, SnsPublisher
from common.heartbeat import heartbeat
from common.metrics import outbox_metrics
from common.regions import locations_for_region
from common.telemetry import setup_observability
from users.app import deletion, inactivity
from users.app.runtime import SERVICE, Runtime

SWEEP_SECONDS = 600.0
INACTIVITY_SECONDS = 3600.0

_logger = logging.getLogger(__name__)


def region_locations(runtime: Runtime) -> list[str] | None:
    """This region's locations; every location locally (one worker handles them all)."""
    if runtime.settings.app_env == "local":
        return None
    return locations_for_region(runtime.settings.aws_region, runtime.settings.app_env)


def build_consumer(runtime: Runtime) -> Consumer:
    consumer = Consumer(SERVICE, topic_prefix=runtime.settings.events_prefix)

    @consumer.handler("user.data_deleted")
    async def on_data_deleted(received: ReceivedEvent, _session: Any) -> None:
        # Who confirmed comes from the topic (received.source_service), never the payload.
        await deletion.confirm(deletion.Deleter.from_runtime(runtime), received)

    return consumer


async def sweep(runtime: Runtime, stop: asyncio.Event, *, interval: float) -> None:
    deleter = deletion.Deleter.from_runtime(runtime)
    locations = region_locations(runtime)
    while not stop.is_set():
        try:
            await deletion.sweep(deleter, locations)
        except Exception:
            _logger.exception("deletion sweep failed; retrying")
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), interval)


async def inactivity_rule(runtime: Runtime, stop: asyncio.Event, *, interval: float) -> None:
    """Warns, then deletes, accounts unused for two years (users.app.inactivity)."""
    deleter = deletion.Deleter.from_runtime(runtime)
    # Locally every location with a pool: one worker handles them all.
    served = region_locations(runtime)
    pools = list(runtime.identity.pool_ids) if runtime.identity is not None else []
    locations = served if served is not None else pools
    while not stop.is_set():
        try:
            counts = await inactivity.run(deleter, runtime.mailer, locations)
            if any(counts.values()):
                _logger.info("users.inactivity.pass", extra=counts)
        except Exception:
            _logger.exception("inactive-account pass failed; retrying")
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), interval)


async def run(
    runtime: Runtime,
    stop: asyncio.Event,
    *,
    wait_seconds: int = 20,
    sweep_interval: float = SWEEP_SECONDS,
    inactivity_interval: float = INACTIVITY_SECONDS,
) -> None:
    settings = runtime.settings
    if not settings.events_topic_arn or not settings.events_queue_url:
        raise RuntimeError("users' worker needs EVENTS_TOPIC_ARN and EVENTS_QUEUE_URL")
    await runtime.prepare()
    relay = Relay(
        runtime.db,
        SnsPublisher(runtime.sns, settings.events_topic_arn),
        region=settings.aws_region,
        metrics=outbox_metrics(runtime.cloudwatch, service=SERVICE, environment=settings.app_env),
    )
    consumer = build_consumer(runtime)
    await asyncio.gather(
        relay.run(stop),
        consumer.run(runtime.sqs, settings.events_queue_url, stop, wait_seconds=wait_seconds),
        sweep(runtime, stop, interval=sweep_interval),
        inactivity_rule(runtime, stop, interval=inactivity_interval),
        heartbeat(stop),
    )


def main() -> int:  # pragma: no cover - the container's entry point; run() is tested
    runtime = Runtime.from_env()
    setup_observability(SERVICE)

    async def go() -> None:
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, stop.set)
        try:
            await run(runtime, stop)
        finally:
            await runtime.aclose()

    asyncio.run(go())
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
