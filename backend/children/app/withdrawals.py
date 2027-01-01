"""`children.consent_withdrawals`: a parent withdrew `child_data` consent (docs/cognito-auth-plan.md
4.8; users.app.withdrawal), and the access tokens issued before it mustn't add a child.

On `user.child_data_withdrawn` children purges at once every child added under the withdrawn
consent (children.app.lifecycle.withdraw_child_data) and keeps one document per user, `_id` the user's
id (also stored as `user_id`, for the export), with the withdrawal's time. Creating a child
checks it in its transaction, behind the user's guard: a token issued before the withdrawal
still claims `onboarded` for up to 5 minutes, and is refused (`403 onboarding_required`). A
token issued since carries
onboarded=false until the parent consents again, so the policy already refuses it; once they
have, their new token is newer than the withdrawal and is let through. A token's `iat` is in
whole seconds, so one issued in the withdrawal's own second counts as older and is refused too:
it can't be told apart from one issued just before.

The document holds ids and a time, nothing about the family, and expires after a day (TTL),
long after the last token from before the withdrawal.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from pymongo import ASCENDING
from pymongo.asynchronous.client_session import AsyncClientSession

from common.events.store import Db, ensure_validated_collection

CONSENT_WITHDRAWALS = "consent_withdrawals"
KEEP_FOR = timedelta(days=1)
SCHEMA_VERSION = 1

CONSENT_WITHDRAWALS_VALIDATOR: dict[str, Any] = {
    "$jsonSchema": {
        "bsonType": "object",
        "required": ["_id", "user_id", "location", "withdrawn_at_ms", "expires_at", "schema_version"],
        "properties": {
            "_id": {"bsonType": "string"},
            # The same id, for the account export, which reads by {location, user_id}.
            "user_id": {"bsonType": "string"},
            "location": {"bsonType": "string"},
            "withdrawn_at_ms": {"bsonType": ["int", "long"], "minimum": 0},
            "expires_at": {"bsonType": "date"},
            "schema_version": {"bsonType": ["int", "long"]},
        },
    }
}  # fmt: skip


async def ensure_consent_withdrawals(db: Db) -> None:
    """The collection with its validator and TTL. Safe to run on every start."""
    collection = await ensure_validated_collection(
        db, CONSENT_WITHDRAWALS, CONSENT_WITHDRAWALS_VALIDATOR
    )
    # Led by location like the rest (14): every read names it.
    await collection.create_index([("location", ASCENDING), ("_id", ASCENDING)], unique=True)
    # The account export's read (common/export.py).
    await collection.create_index([("location", ASCENDING), ("user_id", ASCENDING)])
    await collection.create_index("expires_at", expireAfterSeconds=0)


async def record(
    db: Db, user_id: str, location: str, withdrawn_at_ms: int, now: datetime,
    session: AsyncClientSession,
) -> None:  # fmt: skip
    """Keeps the latest withdrawal (a redelivered or older event changes nothing)."""
    await db[CONSENT_WITHDRAWALS].update_one(
        {"_id": user_id, "location": location},
        {
            "$max": {"withdrawn_at_ms": withdrawn_at_ms},
            "$set": {"expires_at": now + KEEP_FOR},
            "$setOnInsert": {"user_id": user_id, "schema_version": SCHEMA_VERSION},
        },
        upsert=True,
        session=session,
    )


async def refuses(
    db: Db, user_id: str, location: str, iat_ms: int, session: AsyncClientSession
) -> bool:
    """True if the token issued at `iat_ms` is from before the user's withdrawal."""
    found = await db[CONSENT_WITHDRAWALS].find_one(
        {"_id": user_id, "location": location}, {"withdrawn_at_ms": 1}, session=session
    )
    return found is not None and iat_ms < int(found["withdrawn_at_ms"])
