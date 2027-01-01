"""The parents' reports of AI content, for the operator's review (docs/compliance.md C-22;
compliance-runbooks.md, "AI output reports"): counts by section and reason, then the newest
reports with their references. Ids and references only, never a name or a text.

    python -m children.ai_reports <location> [--days N]
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
from collections import Counter
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta

from children.app.reports import AI_REPORTS
from children.app.runtime import ChildrenSettings
from common.events.store import Db
from common.regions_data import REGION_TO_LOCATIONS

SHOWN = 50


async def summary(db: Db, location: str, since: datetime) -> str:
    """The review's text: the counts, then up to SHOWN reports, newest first."""
    docs = (
        await db[AI_REPORTS]
        .find({"location": location, "created_at": {"$gte": since}})
        .sort("created_at", -1)
        .to_list(None)
    )
    if not docs:
        return f"no reports in {location} since {since:%Y-%m-%d}"
    counts = Counter((doc["section"], doc["reason"]) for doc in docs)
    lines = [f"{len(docs)} reports in {location} since {since:%Y-%m-%d}:"]
    lines += [f"  {section} {reason}: {n}" for (section, reason), n in sorted(counts.items())]
    lines.append(f"newest {min(len(docs), SHOWN)}:")
    lines += [
        f"  {doc['created_at']:%Y-%m-%d %H:%M} {doc['_id']} child={doc['child_id']} "
        f"{doc['section']} area={doc.get('area_id') or '-'} item={doc.get('item') or '-'} "
        f"{doc['reason']}"
        for doc in docs[:SHOWN]
    ]
    return "\n".join(lines)


def _days(value: str) -> int:
    days = int(value)
    if not 1 <= days <= 366:
        raise argparse.ArgumentTypeError("--days is 1 to 366")
    return days


def main(argv: Sequence[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(prog="python -m children.ai_reports", description=__doc__)
    known = sorted({loc for locs in REGION_TO_LOCATIONS.values() for loc in locs})
    # A mistyped location would otherwise read as a week with no reports.
    parser.add_argument("location", choices=known)
    parser.add_argument("--days", type=_days, default=7)
    args = parser.parse_args(argv)
    if not environ.get("MONGODB_URI"):
        print("children.ai_reports: set MONGODB_URI (run it in a children task or container)")
        return 1
    settings = ChildrenSettings.model_validate(dict(environ))
    since = datetime.now(UTC) - timedelta(days=args.days)

    async def go() -> str:
        client = settings.mongo_client()
        try:
            return await summary(client[settings.mongodb_db_name], args.location, since)
        finally:
            await client.close()

    print(asyncio.run(go()))
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
