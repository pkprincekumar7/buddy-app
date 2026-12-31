"""The consent documents' current versions (docs/cognito-auth-plan.md 4.8).

The first-run step records each consent with the version the user was shown, and refuses one
that isn't current (`409 consent_outdated`), so the record always names wording that exists.
A new version of a document changes its line here, in the same change as the apps' wording.
"""

CURRENT_VERSIONS: dict[str, str] = {
    "terms": "2026-12-28",
    "privacy": "2026-12-28",
    "child_data": "2026-12-28",
    "ai_processing": "2026-12-31",
}
