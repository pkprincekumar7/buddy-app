"""Country → location, for the first-run step (docs/cognito-auth-plan.md 4.8).

The country the user gives must belong to their pool's location: a user who picked the
wrong country on the location picker (4.1) signed up in another location's pool, and is
told so rather than given a profile in the wrong place.

The tables are generated into countries_data.py from shared/routing.json by
`node scripts/sync-routing.mjs` (CI fails if stale).
"""

from users.app.countries_data import BLOCKED_COUNTRIES, COUNTRY_TO_REGION

__all__ = ["BLOCKED_COUNTRIES", "COUNTRY_TO_REGION", "is_blocked", "location_of"]


def _normalise(country_code: str) -> str:
    return country_code.strip().upper()


def is_blocked(country_code: str) -> bool:
    """True for a country the service is never offered in."""
    return _normalise(country_code) in BLOCKED_COUNTRIES


def location_of(country_code: str) -> str | None:
    """The country's location, or None for a code that isn't a country."""
    return COUNTRY_TO_REGION.get(_normalise(country_code))
