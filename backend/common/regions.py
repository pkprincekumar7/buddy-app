"""Location ↔ AWS region lookups shared by every service.

The tables live in shared/routing.json, the single source of truth also used by the
edge and both frontends, and are generated into regions_data.py by
`node scripts/sync-routing.mjs` (CI fails if stale). Workers and outbox relays use them
to handle only their own region's locations (docs/backend-design.md, 4.1 and 7.3).

An environment in SERVED_FROM runs in one region only, which handles every location (stg and
prod until their other regions' Atlas clusters are made, one per region: production-readiness
review, DEC-01). The edge routes every
location there too (infra-live-edge/terraform/routing.tf).
"""

import re

from common.regions_data import REGION_TO_LOCATIONS, SERVED_FROM

LOCATION_RE = re.compile(r"^[a-z0-9_-]{1,16}\Z")  # \Z: $ would allow a trailing "\n"

__all__ = [
    "LOCATION_RE",
    "REGION_TO_LOCATIONS",
    "SERVED_FROM",
    "locations_for_region",
]


def locations_for_region(aws_region: str, app_env: str = "") -> list[str] | None:
    """Locations whose jobs and outbox rows a task in ``aws_region`` handles.

    Returns None when ``aws_region`` is empty (local dev: no region scoping, one task
    handles every location). In an environment served from one region (SERVED_FROM), that
    region handles every location, and any other region is an error: nothing routes to it.
    Raises ValueError for a region with no entry in shared/routing.json, so a misconfigured
    task fails at startup instead of silently handling nothing while that region's work
    piles up.
    """
    if not aws_region:
        return None
    served = SERVED_FROM.get(app_env)
    if served is not None:
        if aws_region != served:
            raise ValueError(
                f"APP_ENV={app_env!r} is served from {served} only (shared/routing.json "
                f"served_from), not AWS_REGION={aws_region!r}."
            )
        return [loc for locs in REGION_TO_LOCATIONS.values() for loc in locs]
    locations = REGION_TO_LOCATIONS.get(aws_region)
    if not locations:
        raise ValueError(
            f"AWS_REGION={aws_region!r} has no entry in REGION_TO_LOCATIONS — "
            "add the region and its locations to shared/routing.json."
        )
    return locations
