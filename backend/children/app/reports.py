"""`children.ai_reports`: parents flag AI-generated content as offensive, harmful or wrong
(docs/compliance.md C-22; Google Play's AI-generated content policy).

Each report names where the content was (the section, and the growth area or item when there
is one) and why, never a copy of the text: what was shown is still in the circle that made it,
and keeping a second copy here would be more of the child's data for no purpose (GDPR
5(1)(c)). The operator reads the reports' counts and references with `children.ai_reports`
(compliance-runbooks.md, "AI output reports") to decide on prompt and filter changes.

A report is the child's data: it goes with the child (the 30-day purge and a consent
withdrawal, through `lifecycle._forget_child`) and with the account (`lifecycle.delete_user`),
and it is in the export.
"""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Final, Literal, cast, get_args

from pymongo import ASCENDING, DESCENDING

from common.events.store import Db, ensure_validated_collection

AI_REPORTS = "ai_reports"
SCHEMA_VERSION = 1

# Every place the apps show AI output, and the circle that wrote it.
Section = Literal[
    "personality_profile",
    "growth_questions",
    "growth_recommendations",
    "ninety_day_moves",
    "life_pathway",
    "ninety_day_plan",
    "event_tracker",
    "observations",
]
SECTIONS: Final = cast(tuple[Section, ...], get_args(Section))
CIRCLE_OF: Final[dict[Section, str]] = {
    "personality_profile": "discover",
    "growth_questions": "grow",
    "growth_recommendations": "grow",
    "ninety_day_moves": "transform",
    "life_pathway": "transform",
    "ninety_day_plan": "transform",
    "event_tracker": "transform",
    "observations": "release",
}

Reason = Literal["offensive", "harmful", "inaccurate", "other"]
REASONS: Final = cast(tuple[Reason, ...], get_args(Reason))

REF_MAX = 100

AI_REPORTS_VALIDATOR: dict[str, Any] = {
    "$jsonSchema": {
        "bsonType": "object",
        "required": [
            "_id", "user_id", "location", "child_id", "circle", "section", "reason",
            "created_at", "schema_version",
        ],
        "properties": {
            "_id": {"bsonType": "string"},
            "user_id": {"bsonType": "string"},
            "location": {"bsonType": "string"},
            "child_id": {"bsonType": "string"},
            "circle": {"enum": sorted(set(CIRCLE_OF.values()))},
            "section": {"enum": list(SECTIONS)},
            "area_id": {"bsonType": ["string", "null"], "maxLength": REF_MAX},
            "item": {"bsonType": ["string", "null"], "maxLength": REF_MAX},
            "reason": {"enum": list(REASONS)},
            "created_at": {"bsonType": "date"},
            "schema_version": {"bsonType": ["int", "long"]},
        },
    }
}  # fmt: skip


async def ensure_ai_reports(db: Db) -> None:
    """The collection with its validator and indexes. Safe on every start."""
    collection = await ensure_validated_collection(db, AI_REPORTS, AI_REPORTS_VALIDATOR)
    # Account deletion removes every report of the user's (lifecycle.delete_user).
    await collection.create_index([("location", ASCENDING), ("user_id", ASCENDING)])
    # A child's purge removes that child's reports (lifecycle._forget_child).
    await collection.create_index([("location", ASCENDING), ("child_id", ASCENDING)])
    # The operator's review reads a location's newest first (children.ai_reports).
    await collection.create_index([("location", ASCENDING), ("created_at", DESCENDING)])


def new_report(
    child: dict[str, Any],
    section: Section,
    reason: Reason,
    area_id: str | None,
    item: str | None,
    now: datetime,
) -> dict[str, Any]:
    """One report of the child's, with its owner's keys from the child document."""
    return {
        "_id": str(uuid.uuid4()),
        "user_id": child["user_id"],
        "location": child["location"],
        "child_id": child["_id"],
        "circle": CIRCLE_OF[section],
        "section": section,
        "area_id": area_id,
        "item": item,
        "reason": reason,
        "created_at": now,
        "schema_version": SCHEMA_VERSION,
    }
