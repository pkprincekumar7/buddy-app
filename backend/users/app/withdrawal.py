"""Withdrawing `child_data` consent (docs/cognito-auth-plan.md 4.8; GDPR Article 7(3)).

The account stays; the children's data goes. `DELETE /users/me/consents/child_data`:

1. Cognito's `custom:onboarded` is set to "false" first. From then on a new access token
   carries onboarded=false, which every service but users refuses (`403 onboarding_required`),
   so the parent is back at the first-run step within 5 minutes, at the next refresh. If it
   fails, nothing has changed and the request can be repeated.
2. One transaction: the consent leaves `consents` and is recorded in `consent_withdrawals`
   (the evidence that processing stopped, and when), `onboarded_at` is cleared, and
   `user.child_data_withdrawn` goes in the outbox with the time.
3. children purges at once every child added under the withdrawn consent (each child records
   when the token that created it was issued); each `child.deleted` then reaches
   the circles, which delete that child's data as they do 30 days after a child's deletion. An
   access token issued before the withdrawal can't add a new child meanwhile: children refuses
   it.

Consenting again is the first-run step again (`PUT /users/me/onboarding`), with every consent.
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Any

from pymongo.asynchronous.client_session import AsyncClientSession

from common.events import Event, add_to_outbox
from common.telemetry import current_traceparent
from users.app.runtime import SERVICE, Runtime
from users.app.store import ACCOUNTS

CHILD_DATA = "child_data"

_logger = logging.getLogger(__name__)


async def withdraw(runtime: Runtime, account: dict[str, Any], now: datetime) -> bool:
    """Step 2. True if the consent was withdrawn now; False if it wasn't given (already
    withdrawn, or never), which changes nothing: the request is safe to repeat."""
    key = {"_id": account["_id"], "location": account["location"]}
    result = {"withdrawn": False}

    async def write(session: AsyncClientSession) -> None:
        result["withdrawn"] = False
        current = await runtime.db[ACCOUNTS].find_one(
            {**key, "deletion": {"$exists": False}}, session=session
        )
        given = [c for c in (current or {}).get("consents", []) if c["type"] == CHILD_DATA]
        if current is None or not given:
            return
        updated = await runtime.db[ACCOUNTS].update_one(
            {**key, "version": current["version"]},
            {
                "$pull": {"consents": {"type": CHILD_DATA}},
                "$push": {
                    "consent_withdrawals": {
                        "type": CHILD_DATA,
                        "version": given[0]["version"],
                        "withdrawn_at": now,
                    }
                },
                "$set": {"onboarded_at": None},
                "$inc": {"version": 1},
            },
            session=session,
        )
        if updated.matched_count != 1:  # pragma: no cover - the snapshot read makes it match
            return
        event = Event.new(
            "user.child_data_withdrawn",
            producer=SERVICE,
            aggregate_id=account["_id"],
            location=account["location"],
            version=current["version"] + 1,
            region=runtime.settings.aws_region,
            payload={"withdrawn_at_ms": int(now.timestamp() * 1000)},
            traceparent=current_traceparent(),
        )
        await add_to_outbox(runtime.db, event, session)
        result["withdrawn"] = True

    async with runtime.client.start_session() as session:
        await session.with_transaction(write)
    if result["withdrawn"]:
        _logger.info("user.child_data_withdrawn id=%s location=%s", key["_id"], key["location"])
    return result["withdrawn"]
