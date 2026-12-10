"""`children.child_intros`: which of a child's intros have played (FLOWS.md, NAV-02, KID-10).

An intro is a page's entry video, or the circles' entrance. Each plays once per child, on
any device the parent signs in on: the apps read `seen` before deciding, and add a key once
it's done (played to the end, or skipped; not one left part-way, or that wouldn't load). A key is only ever added, so two devices marking the same one
change nothing, and the list never shrinks (Start Again makes a new child, with its own).

One document per child, `_id` the child's id, created by the first intro and removed with
the child (the 30-day purge, and account deletion), like `kid_activity`. Kept apart from the
child document so marking an intro doesn't change the child's `version` or send
`child.changed` to every circle.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime
from typing import Any, Final, Literal, cast, get_args

from pymongo import ASCENDING

from common.events.store import Db, ensure_validated_collection

CHILD_INTROS = "child_intros"
SCHEMA_VERSION = 1

# Every intro the apps play: the parent's Grow and Transform videos, child view's Grow and
# Transform videos, the circles' entrance (shared by both views: one circles page), and the
# Discover portal the circles play on the way into Discover (the parent's, and child view's).
# New keys go at the end: `seen` lists them in this order.
IntroKey = Literal[
    "circles", "grow", "transform", "kids_grow", "kids_transform", "discover", "kids_discover"
]
INTRO_KEYS: Final = cast(tuple[IntroKey, ...], get_args(IntroKey))

CHILD_INTROS_VALIDATOR: dict[str, Any] = {
    "$jsonSchema": {
        "bsonType": "object",
        "required": [
            "_id", "user_id", "location", "seen", "created_at", "updated_at", "schema_version",
        ],
        "properties": {
            "_id": {"bsonType": "string"},
            "user_id": {"bsonType": "string"},
            "location": {"bsonType": "string"},
            "seen": {
                "bsonType": "array",
                "maxItems": len(INTRO_KEYS),
                "uniqueItems": True,
                "items": {"enum": list(INTRO_KEYS)},
            },
            "created_at": {"bsonType": "date"},
            "updated_at": {"bsonType": "date"},
            "schema_version": {"bsonType": ["int", "long"]},
        },
    }
}  # fmt: skip


async def ensure_child_intros(db: Db) -> None:
    """The collection with its validator and the account-deletion index. Safe on every start."""
    collection = await ensure_validated_collection(db, CHILD_INTROS, CHILD_INTROS_VALIDATOR)
    await collection.create_index([("location", ASCENDING), ("user_id", ASCENDING)])


def on_insert(user_id: str, location: str, now: datetime) -> dict[str, Any]:
    """A child's intros document as its first marked intro creates it (`seen` comes from
    that update's $addToSet)."""
    return {
        "user_id": user_id,
        "location": location,
        "created_at": now,
        "schema_version": SCHEMA_VERSION,
    }


def seen(doc: Mapping[str, Any] | None) -> list[IntroKey]:
    """The intros played, in INTRO_KEYS' order (none before the first)."""
    played = set((doc or {}).get("seen", []))
    return [key for key in INTRO_KEYS if key in played]
