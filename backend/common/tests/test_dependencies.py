"""common.dependencies: the background Mongo and Valkey probe (production-readiness review,
OBS-01 fix 9)."""

import asyncio
import logging
from typing import Any

import pytest

from common.dependencies import (
    FIELD,
    checks_for,
    probe_once,
    run_probe,
    start_dependency_probe,
    stop_dependency_probe,
    unreachable,
)


class FakeAdmin:
    def __init__(self, error: BaseException | None = None, delay: float = 0.0) -> None:
        self.error = error
        self.delay = delay
        self.calls: list[str] = []

    async def command(self, name: str) -> dict[str, Any]:
        self.calls.append(name)
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.error is not None:
            raise self.error
        return {"ok": 1}


class FakeMongo:
    def __init__(self, **kwargs: Any) -> None:
        self.admin = FakeAdmin(**kwargs)


class FakeValkey:
    def __init__(self, error: BaseException | None = None) -> None:
        self.error = error
        self.pings = 0

    async def ping(self) -> bool:
        self.pings += 1
        if self.error is not None:
            raise self.error
        return True


def unreachable_records(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [r for r in caplog.records if hasattr(r, FIELD)]


def test_unreachable_names_the_dependency():
    assert unreachable("mongo") == {"dependency_unreachable": "mongo"}


def test_checks_only_for_the_clients_given():
    assert set(checks_for(mongo=FakeMongo(), valkey=FakeValkey())) == {"mongo", "valkey"}
    assert set(checks_for(valkey=FakeValkey())) == {"valkey"}
    assert checks_for() == {}


def test_healthy_dependencies_log_nothing(caplog: pytest.LogCaptureFixture):
    mongo, valkey = FakeMongo(), FakeValkey()
    with caplog.at_level(logging.WARNING):
        result = asyncio.run(probe_once(checks_for(mongo=mongo, valkey=valkey), service="users"))
    assert result == {"mongo": True, "valkey": True}
    assert mongo.admin.calls == ["ping"]
    assert valkey.pings == 1
    assert unreachable_records(caplog) == []


def test_a_failing_dependency_logs_its_name(caplog: pytest.LogCaptureFixture):
    checks = checks_for(mongo=FakeMongo(), valkey=FakeValkey(error=ConnectionError("refused")))
    with caplog.at_level(logging.WARNING):
        result = asyncio.run(probe_once(checks, service="users"))
    assert result == {"mongo": True, "valkey": False}
    (record,) = unreachable_records(caplog)
    assert record.dependency_unreachable == "valkey"  # type: ignore[attr-defined]
    assert record.service == "users"  # type: ignore[attr-defined]
    assert record.reason == "ConnectionError"  # type: ignore[attr-defined]


def test_a_slow_dependency_counts_as_unreachable(caplog: pytest.LogCaptureFixture):
    checks = checks_for(mongo=FakeMongo(delay=1.0))
    with caplog.at_level(logging.WARNING):
        result = asyncio.run(probe_once(checks, service="grow", timeout=0.01))
    assert result == {"mongo": False}
    (record,) = unreachable_records(caplog)
    assert record.dependency_unreachable == "mongo"  # type: ignore[attr-defined]
    assert record.reason == "timeout"  # type: ignore[attr-defined]


def test_cancelling_a_probe_is_not_a_failure(caplog: pytest.LogCaptureFixture):
    checks = checks_for(mongo=FakeMongo(delay=1.0))

    async def main() -> None:
        task = asyncio.create_task(probe_once(checks, service="users"))
        await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    with caplog.at_level(logging.WARNING):
        asyncio.run(main())
    assert unreachable_records(caplog) == []


def test_the_probe_waits_an_interval_then_repeats():
    valkey = FakeValkey()

    async def main() -> None:
        task = asyncio.create_task(
            run_probe(checks_for(valkey=valkey), service="shared", interval=0.02)
        )
        await asyncio.sleep(0.01)
        assert valkey.pings == 0  # not at start
        await asyncio.sleep(0.06)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(main())
    assert valkey.pings >= 2


def test_start_and_stop():
    valkey = FakeValkey()

    async def main() -> None:
        task = start_dependency_probe(service="users", valkey=valkey, interval=0.01)
        assert task is not None
        assert task.get_name() == "users-dependency-probe"
        await asyncio.sleep(0.03)
        stop_dependency_probe(task)
        with pytest.raises(asyncio.CancelledError):
            await task
        stop_dependency_probe(task)  # stopping a stopped probe is harmless

    asyncio.run(main())
    assert valkey.pings >= 1


def test_nothing_starts_without_clients_or_with_a_zero_interval():
    async def main() -> None:
        assert start_dependency_probe(service="shared") is None
        assert start_dependency_probe(service="users", valkey=FakeValkey(), interval=0) is None
        stop_dependency_probe(None)

    asyncio.run(main())
