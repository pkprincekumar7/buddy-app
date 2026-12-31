"""users' collections: `accounts`, the link to each Cognito user, and `users`, the profiles.

**`users.accounts`** (docs/cognito-auth-plan.md 4.2, 4.8, 5.3, 6.6): one per invited user,
keyed by their permanent `uid`. It holds what Cognito can't be the only copy of: the location,
the verified email, the Cognito username, `locked`, and the first-run record (the country, the
adult confirmation and each consent with its version and time, Article 7(1)). It's what
`users.recover_pool` rebuilds a lost pool from (6.6), so the email follows each verified change
(4.7). The email is personal data: never logged.

**`users.users`**: one profile per account, made by the first-run step (4.8).

Its `_id` is the account's `uid`, and `location` is the account's, fixed for life: every
read and write is filtered by both, so the `{location, _id}` index serves each.
`version` counts every write (7.4). There's no `email` (the account record holds it), no `full_name` (the
apps join the name parts) and no `dark_mode` or `last_visited_path` (5.3).

Address lines are personal data: never logged, deleted with the account.
"""

from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime
from typing import Any

from pymongo import ASCENDING

from common.events.store import Db, ensure_validated_collection

USERS = "users"
ACCOUNTS = "accounts"
# In the filter of every account write that bumps its version: a deletion counts only the
# confirmations of its own version (deletion.confirm), so nothing may move it once one is
# open, even a request or command that read the account just before the deletion started.
NOT_BEING_DELETED: dict[str, Any] = {"deletion": {"$exists": False}}
SCHEMA_VERSION = 1
ACCOUNT_SCHEMA_VERSION = 1

EMAIL_MAX = 254
# ai_processing: permission to send the child's details and voice to the AI providers
# (docs/compliance.md C-05; Apple 5.1.2(i)).
CONSENT_TYPES: tuple[str, ...] = ("terms", "privacy", "child_data", "ai_processing")

NAME_MAX = 100
ADDRESS_MAX = 200
NAME_FIELDS: tuple[str, ...] = ("first_name", "middle_name", "last_name")
ADDRESS_FIELDS: tuple[str, ...] = ("address_line_one", "address_line_two", "address_line_three")
PROFILE_FIELDS: tuple[str, ...] = NAME_FIELDS + ADDRESS_FIELDS

DEFAULT_PREFERENCES: dict[str, Any] = {"tts_enabled": True}

_OPTIONAL_NAME = {"bsonType": ["string", "null"], "maxLength": NAME_MAX}
_OPTIONAL_ADDRESS = {"bsonType": ["string", "null"], "maxLength": ADDRESS_MAX}

USERS_VALIDATOR: dict[str, Any] = {
    "$jsonSchema": {
        "bsonType": "object",
        "required": [
            "_id", "location", "version", "first_name", "preferences",
            "created_at", "updated_at", "schema_version",
        ],
        "properties": {
            "_id": {"bsonType": "string"},
            "location": {"bsonType": "string"},
            "version": {"bsonType": ["int", "long"], "minimum": 1},
            "first_name": {"bsonType": "string", "minLength": 1, "maxLength": NAME_MAX},
            "middle_name": _OPTIONAL_NAME,
            "last_name": _OPTIONAL_NAME,
            "address_line_one": _OPTIONAL_ADDRESS,
            "address_line_two": _OPTIONAL_ADDRESS,
            "address_line_three": _OPTIONAL_ADDRESS,
            "preferences": {
                "bsonType": "object",
                "required": ["tts_enabled"],
                "properties": {"tts_enabled": {"bsonType": "bool"}},
            },
            "created_at": {"bsonType": "date"},
            "updated_at": {"bsonType": "date"},
            "schema_version": {"bsonType": ["int", "long"]},
        },
    }
}  # fmt: skip


ACCOUNTS_VALIDATOR: dict[str, Any] = {
    "$jsonSchema": {
        "bsonType": "object",
        "required": [
            "_id", "location", "email", "username", "locked", "invited_at", "onboarded_at",
            "consents", "version", "schema_version",
        ],
        "properties": {
            "_id": {"bsonType": "string", "minLength": 36, "maxLength": 36},
            "location": {"bsonType": "string"},
            "email": {"bsonType": "string", "minLength": 3, "maxLength": EMAIL_MAX},
            # Null only between the record and AdminCreateUser (users.invite).
            "username": {"bsonType": ["string", "null"]},
            "locked": {"bsonType": "bool"},
            "invited_at": {"bsonType": "date"},
            "onboarded_at": {"bsonType": ["date", "null"]},
            "country_code": {"bsonType": ["string", "null"], "minLength": 2, "maxLength": 2},
            "adult_confirmed_at": {"bsonType": ["date", "null"]},
            "consents": {
                "bsonType": "array",
                "items": {
                    "bsonType": "object",
                    "required": ["type", "version", "accepted_at"],
                    "properties": {
                        "type": {"enum": list(CONSENT_TYPES)},
                        "version": {"bsonType": "string", "minLength": 1, "maxLength": 32},
                        "accepted_at": {"bsonType": "date"},
                    },
                },
            },
            "last_seen_at": {"bsonType": ["date", "null"]},
            # The inactive-account rule (users.app.inactivity, plan decision 11): when the warning
            # was sent for this idle spell (cleared when the user comes back), and when the
            # rule decided to delete the account (kept: the deletion follows).
            "inactivity_warned_at": {"bsonType": ["date", "null"]},
            "inactive_deletion_at": {"bsonType": "date"},
            # Consents withdrawn (4.8): the evidence that processing stopped, and when.
            "consent_withdrawals": {
                "bsonType": "array",
                "items": {
                    "bsonType": "object",
                    "required": ["type", "version", "withdrawn_at"],
                    "properties": {
                        "type": {"enum": list(CONSENT_TYPES)},
                        "version": {"bsonType": "string", "minLength": 1, "maxLength": 32},
                        "withdrawn_at": {"bsonType": "date"},
                    },
                },
            },
            # Set once the account's deletion has started (users.app.deletion, 4.9): who
            # must confirm, who has, and whether the Cognito user is disabled yet.
            "deletion": {
                "bsonType": "object",
                "required": ["requested_at", "expected", "confirmed", "cognito_disabled"],
                "properties": {
                    "requested_at": {"bsonType": "date"},
                    "expected": {"bsonType": "array", "items": {"bsonType": "string"}},
                    "confirmed": {"bsonType": "array", "items": {"bsonType": "string"}},
                    "cognito_disabled": {"bsonType": "bool"},
                },
            },
            "version": {"bsonType": ["int", "long"], "minimum": 1},
            "schema_version": {"bsonType": ["int", "long"]},
        },
    }
}  # fmt: skip


async def ensure_accounts(db: Db) -> None:
    """The collection with its validator and indexes. Safe to run on every start."""
    accounts = await ensure_validated_collection(db, ACCOUNTS, ACCOUNTS_VALIDATOR)
    # Every read names the location (it leads every index, 14).
    await accounts.create_index([("location", ASCENDING), ("_id", ASCENDING)], unique=True)
    # One account per email in a location, as in its pool (4.1, 4.9): users.invite checks
    # first, and this catches two invitations racing.
    await accounts.create_index([("location", ASCENDING), ("email", ASCENDING)], unique=True)
    # The inactive-account rule's reads (users.app.inactivity): idle since a time, and the
    # never-seen ones (null is indexed too) by when they were invited.
    await accounts.create_index([("location", ASCENDING), ("last_seen_at", ASCENDING)])
    # The worker's sweep of open deletions (users.app.deletion.sweep): only accounts being
    # deleted are in it.
    await accounts.create_index(
        [("location", ASCENDING), ("deletion.requested_at", ASCENDING)],
        partialFilterExpression={"deletion": {"$exists": True}},
    )


def new_account(uid: str, location: str, email: str, now: datetime) -> dict[str, Any]:
    """An invited user's record, before AdminCreateUser gives it a username (4.2)."""
    return {
        "_id": uid,
        "location": location,
        "email": email,
        "username": None,
        "locked": False,
        "invited_at": now,
        "onboarded_at": None,
        "country_code": None,
        "adult_confirmed_at": None,
        "consents": [],
        "last_seen_at": None,
        "version": 1,
        "schema_version": ACCOUNT_SCHEMA_VERSION,
    }


async def ensure_users(db: Db) -> None:
    """The collection with its validator and indexes. Safe to run on every start."""
    users = await ensure_validated_collection(db, USERS, USERS_VALIDATOR)
    await users.create_index([("location", ASCENDING), ("_id", ASCENDING)], unique=True)


def new_profile(
    user_id: str, location: str, fields: Mapping[str, str | None], now: datetime
) -> dict[str, Any]:
    """A new profile document: the given name and address fields, default preferences."""
    return {
        "_id": user_id,
        "location": location,
        "version": 1,
        **{name: fields.get(name) for name in PROFILE_FIELDS},
        "preferences": dict(DEFAULT_PREFERENCES),
        "created_at": now,
        "updated_at": now,
        "schema_version": SCHEMA_VERSION,
    }


def profile_view(doc: Mapping[str, Any]) -> dict[str, Any]:
    """What `GET …/profile` returns: no preferences, no internal counters."""
    return {
        "id": doc["_id"],
        **{name: doc.get(name) for name in PROFILE_FIELDS},
        "location": doc["location"],
        "created_at": doc["created_at"],
        "updated_at": doc["updated_at"],
    }


def preferences_view(doc: Mapping[str, Any]) -> dict[str, Any]:
    stored = doc.get("preferences") or {}
    return {key: stored.get(key, default) for key, default in DEFAULT_PREFERENCES.items()}
