"""The test every service's export route passes (common/export.py): only the user's own documents
from its own zone, its photos as links, and only users may ask. Used by the services' tests."""

from collections.abc import Mapping, Sequence
from typing import Any
from uuid import uuid4

import httpx

from common.export import export_path

# What a service keeps that isn't exported, and why. A collection in neither this nor the
# service's export list fails its export test: a new one must be put in one or the other.
NOT_EXPORTED: dict[str, str] = {
    "outbox": "events on their way out; the documents they describe are exported",
    "tombstones": "deletion markers: ids and versions only",
    "guards": "transaction guard documents: ids only",
    "jobs": "generation bookkeeping (ids, status; 7-day TTL); results are on the documents",
    "pending_uploads": "presigned uploads not yet confirmed: keys only, cleaned up",
    "consent_withdrawals": "a withdrawal's time, for a day; users exports the withdrawal",
    "child_access": "a copy of children's data: children exports it",
    "onboarding_inputs": "a copy of onboarding's data: onboarding exports it",
    "personality_inputs": "a copy of discover's data: discover exports it",
    "growth_inputs": "a copy of grow's data: grow exports it",
}


async def assert_exports_only_the_users_own(
    internal: httpx.AsyncClient,
    db: Any,
    *,
    service: str,
    collections: Sequence[str],
    location: str,
    users_header: Mapping[str, str],
    other_header: Mapping[str, str],
    photos: Mapping[str, Mapping[str, Any]] | None = None,
    photo_keys: Sequence[str] = (),
) -> dict[str, Any]:
    """Stores, in each of `collections`, two of a new user's documents, one of another user's
    and one of the same user in another zone, then checks the export, and that every other
    collection in `db` is one of NOT_EXPORTED. `photos[name]` is merged
    into the user's first document in `name`; `photo_keys` are the keys the export must link.
    Returns the export's body."""
    user, other = str(uuid4()), str(uuid4())
    other_location = "eu" if location != "eu" else "us"
    mine: dict[str, list[str]] = {}
    for name in collections:
        ids = sorted(str(uuid4()) for _ in range(2))
        mine[name] = ids
        docs = [
            {"_id": ids[0], "location": location, "user_id": user, **(photos or {}).get(name, {})},
            {"_id": ids[1], "location": location, "user_id": user},
            {"_id": str(uuid4()), "location": location, "user_id": other},
            {"_id": str(uuid4()), "location": other_location, "user_id": user},
        ]
        # Only the read is under test: the documents needn't pass the service's validator.
        await db[name].insert_many(docs, bypass_document_validation=True)

    # Every collection the service has (prepare() made them) is exported or listed above.
    unlisted = set(await db.list_collection_names()) - set(NOT_EXPORTED) - set(collections)
    assert not unlisted, f"{service} doesn't export {sorted(unlisted)}: export or list it"

    path = export_path(location, user)
    response = await internal.get(path, headers=dict(users_header))
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    assert body["service"] == service
    assert set(body["collections"]) == set(collections)
    for name in collections:
        assert [doc["_id"] for doc in body["collections"][name]] == mine[name]
    assert sorted(f["key"] for f in body["files"]) == sorted(photo_keys)
    for file in body["files"]:
        assert file["url"], file  # every service that names photos has its bucket in tests
    assert (await internal.get(path, headers=dict(other_header))).status_code == 403
    assert (await internal.get(path)).status_code == 401
    return body
