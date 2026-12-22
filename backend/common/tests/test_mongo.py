"""The shared MongoDB client: transactions read a majority-committed snapshot (common.mongo)."""

import asyncio
import os
import uuid
from typing import Any

import pytest
from pymongo import monitoring
from pymongo.client_session import TransactionOptions
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern

from common.mongo import TRANSACTION_OPTIONS, MongoClient

MONGO_URI = os.environ.get("MONGODB_TEST_URI")


def _options(**kwargs: Any) -> TransactionOptions | None:
    async def main() -> TransactionOptions | None:
        client = MongoClient("mongodb://localhost:1/", connect=False)
        try:
            async with client.start_session(**kwargs) as session:
                return session.options.default_transaction_options
        finally:
            await client.close()

    return asyncio.run(main())


def test_a_session_defaults_to_snapshot_reads_and_majority_commits():
    options = _options()
    assert options is TRANSACTION_OPTIONS
    assert options.read_concern is not None and options.write_concern is not None
    assert options.read_concern.document == {"level": "snapshot"}
    assert options.write_concern.document == {"w": "majority"}


def test_explicit_transaction_options_are_kept():
    mine = TransactionOptions(read_concern=ReadConcern("majority"), write_concern=WriteConcern(w=1))
    assert _options(default_transaction_options=mine) is mine


def test_a_snapshot_session_is_left_alone():
    # A snapshot *session* (snapshot reads, no transactions) can't take transaction options.
    assert _options(snapshot=True) is None


class _Commands(monitoring.CommandListener):
    def __init__(self) -> None:
        self.sent: list[tuple[str, dict[str, Any]]] = []

    def started(self, event: monitoring.CommandStartedEvent) -> None:
        self.sent.append((event.command_name, dict(event.command)))

    def succeeded(self, event: monitoring.CommandSucceededEvent) -> None:
        pass

    def failed(self, event: monitoring.CommandFailedEvent) -> None:
        pass


@pytest.mark.live_service
def test_a_transaction_sends_snapshot_and_commits_with_majority():
    if not MONGO_URI:
        pytest.skip("MONGODB_TEST_URI not set (a throwaway replica set, e.g. docker compose mongo)")
    listener = _Commands()

    async def main() -> None:
        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=5000, event_listeners=[listener])
        db = client[f"common_test_{uuid.uuid4().hex[:12]}"]
        try:
            await db.items.insert_one({"_id": 1, "n": 0})

            async def body(session: Any) -> None:
                doc = await db.items.find_one({"_id": 1}, session=session)
                assert doc is not None
                # A write committed outside the transaction after its snapshot was taken.
                await db.items.update_one({"_id": 2}, {"$set": {"n": 9}}, upsert=True)
                assert await db.items.find_one({"_id": 2}, session=session) is None
                await db.items.update_one(
                    {"_id": 1}, {"$set": {"n": doc["n"] + 1}}, session=session
                )

            async with client.start_session() as session:
                await session.with_transaction(body)
            assert await db.items.find_one({"_id": 1}) == {"_id": 1, "n": 1}
        finally:
            await client.drop_database(db.name)
            await client.close()

    asyncio.run(main())
    # The transaction's first command carries its read concern; the commit its write concern.
    first = next((name, cmd) for name, cmd in listener.sent if cmd.get("startTransaction"))
    commit = next(cmd for name, cmd in listener.sent if name == "commitTransaction")
    assert first[0] == "find" and first[1]["readConcern"] == {"level": "snapshot"}
    assert commit["writeConcern"] == {"w": "majority"}
