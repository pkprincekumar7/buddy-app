"""Inactive accounts (docs/cognito-auth-plan.md decision 11; GDPR 5(1)(e) storage limitation, docs/compliance.md).

An account unused for WARN_AFTER gets one warning email (users.app.mailer, SES in the pool's
region); one unused for DELETE_AFTER, and warned at least MIN_NOTICE before, is deleted like
any other (users.app.deletion, 4.9). "Unused" counts from `last_seen_at`, which `GET /users/me`
moves when the apps start, or from the invitation for someone who never came. Coming back
clears the warning, so a later idle spell is warned again.

Locked accounts are left alone: a lock is a restriction of processing (Article 18, 4.10), and a
restricted account mustn't be deleted by a rule. Without a mailer (`MAIL_FROM` unset) nothing
is warned, and so nothing is deleted.

Deciding to delete is one conditional write (`inactive_deletion_at`, only while the account is
still idle), made before the deletion starts: the deletion's first step is the ledger entry,
which can't be taken back, so an account that came back just before must not reach it. Once
decided, the deletion goes ahead, and a run that couldn't start it retries it.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta
from typing import Any

from users.app import deletion
from users.app.identity import region_of
from users.app.mailer import Mailer, MailUnavailable
from users.app.store import ACCOUNTS

WARN_AFTER = timedelta(days=700)  # 23 months
DELETE_AFTER = timedelta(days=730)  # 24 months
MIN_NOTICE = timedelta(days=30)
BATCH = 100

SUBJECT = "Your Superpower account will be deleted"

_logger = logging.getLogger(__name__)


def warning_text(delete_from: datetime) -> str:
    return (
        "Hello,\n\n"
        "You haven't used Superpower for almost two years. To keep your account and your "
        f"family's data, sign in before {delete_from:%d %B %Y}.\n\n"
        "If you don't, we'll delete your account and all its data from that date, as our "
        "privacy policy says. If you no longer need the account, you don't have to do "
        "anything.\n\n"
        "The Superpower team\n"
    )


def _idle_since(cutoff: datetime) -> dict[str, Any]:
    return {
        "$or": [
            {"last_seen_at": {"$lte": cutoff}},
            {"last_seen_at": None, "invited_at": {"$lte": cutoff}},
        ]
    }


def _eligible(location: str) -> dict[str, Any]:
    return {"location": location, "deletion": {"$exists": False}, "locked": {"$ne": True}}


async def warn(deleter: deletion.Deleter, mailer: Mailer, location: str, now: datetime) -> int:
    """Warns one batch of the location's accounts idle for WARN_AFTER; returns how many."""
    if deleter.identity is None or not deleter.identity.has(location):
        return 0
    region = region_of(deleter.identity.pool_id(location))
    selector = {
        **_eligible(location),
        **_idle_since(now - WARN_AFTER),
        "inactivity_warned_at": None,
        "inactive_deletion_at": {"$exists": False},
    }
    accounts = await deleter.db[ACCOUNTS].find(selector).limit(BATCH).to_list(None)
    warned = 0
    for account in accounts:
        try:
            await mailer.send(region, account["email"], SUBJECT, warning_text(now + MIN_NOTICE))
            await deleter.db[ACCOUNTS].update_one(
                {"_id": account["_id"], "location": location, "inactivity_warned_at": None},
                {"$set": {"inactivity_warned_at": now}},
            )
        except Exception as exc:
            # Ids only. One account's failure (SES refusing it, a write failing) mustn't stop
            # the others; it's tried again on the next pass, and with no warning recorded
            # there's no deletion.
            _logger.warning(
                "users.inactivity.warn_failed id=%s", account["_id"],
                extra={"error_type": str(exc) if isinstance(exc, MailUnavailable)
                       else type(exc).__name__},
            )  # fmt: skip
            continue
        _logger.info("users.inactivity.warned id=%s", account["_id"])
        warned += 1
    return warned


async def delete(deleter: deletion.Deleter, location: str, now: datetime) -> int:
    """Starts the deletion of one batch of the location's accounts idle for DELETE_AFTER and
    warned MIN_NOTICE ago or earlier; returns how many it started."""
    idle = {
        **_eligible(location),
        **_idle_since(now - DELETE_AFTER),
        "inactivity_warned_at": {"$lte": now - MIN_NOTICE},
    }
    decided = {**_eligible(location), "inactive_deletion_at": {"$exists": True}}
    found = await deleter.db[ACCOUNTS].find({"$or": [idle, decided]}).limit(BATCH).to_list(None)
    started = 0
    for account in found:
        try:
            if "inactive_deletion_at" not in account:
                # Decided only while it's still idle: someone back since the read is kept.
                claimed = await deleter.db[ACCOUNTS].find_one_and_update(
                    {**idle, "_id": account["_id"]}, {"$set": {"inactive_deletion_at": now}}
                )
                if claimed is None:
                    continue
            await deletion.start(deleter, account)
        except Exception as exc:
            # The ledger unavailable (DeletionUnavailable), or anything else about this one
            # account: the others still go, and a decided one is retried on the next pass.
            _logger.warning(
                "users.inactivity.delete_failed id=%s", account["_id"],
                extra={"error_type": type(exc).__name__},
            )  # fmt: skip
            continue
        _logger.info("users.inactivity.deleted id=%s", account["_id"])
        started += 1
    return started


async def run(
    deleter: deletion.Deleter,
    mailer: Mailer | None,
    locations: list[str],
    *,
    now: datetime | None = None,
) -> dict[str, int]:
    """One pass over `locations`: the warnings, then the deletions. Without a mailer, neither."""
    now = now or datetime.now(UTC)
    counts = {"warned": 0, "deleted": 0}
    if mailer is None:
        return counts
    for location in locations:
        counts["warned"] += await warn(deleter, mailer, location, now)
        counts["deleted"] += await delete(deleter, location, now)
    return counts
