"""The services' MongoDB client: every transaction reads a majority-committed snapshot.

A transaction's reads use the read concern it starts with, which by default is the server's
`local`: what the primary has applied, majority-committed or not. In a failover a check made
on such a read (a tombstone, a job lock) could rest on a write that is then rolled back.
`snapshot` with a `majority` commit reads one point in time of majority-committed data, so
everything a transaction checked and wrote survives a failover together.

The default is set on each session (`start_session`), so it covers every transaction:
`session.with_transaction(...)` and `session.start_transaction()` alike, in every service,
worker and the event consumer, including ones added later. A call that passes its own
`default_transaction_options`, or a `snapshot=True` session (snapshot reads, which can't
hold a transaction), is left as it is. Read and write concerns outside transactions don't
change.
"""

from __future__ import annotations

from typing import Any

from pymongo import AsyncMongoClient
from pymongo.asynchronous.client_session import AsyncClientSession
from pymongo.client_session import TransactionOptions
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern

# `snapshot` only gives its guarantee when the commit is `majority` (MongoDB's docs), so both
# are set here, whatever the connection string's `w` is.
TRANSACTION_OPTIONS = TransactionOptions(
    read_concern=ReadConcern("snapshot"),
    write_concern=WriteConcern("majority"),
)


class MongoClient(AsyncMongoClient[dict[str, Any]]):
    """`AsyncMongoClient` whose sessions start transactions with `TRANSACTION_OPTIONS`."""

    def start_session(
        self,
        causal_consistency: bool | None = None,
        default_transaction_options: TransactionOptions | None = None,
        snapshot: bool | None = False,
    ) -> AsyncClientSession:
        if default_transaction_options is None and not snapshot:
            default_transaction_options = TRANSACTION_OPTIONS
        return super().start_session(
            causal_consistency=causal_consistency,
            default_transaction_options=default_transaction_options,
            snapshot=snapshot,
        )
