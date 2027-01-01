"""Who takes part in account deletion (docs/cognito-auth-plan.md 4.9).

The users service runs it (`users/app/deletion.py`), and the services that must confirm are
`PARTICIPANTS`: every service that holds user data deletes it on `user.deletion_requested`,
writes a `user:` tombstone and confirms with `user.data_deleted`. users deletes the Cognito
user, then its own records, only when all of them have confirmed.

A service missing from this list would keep a deleted user's data with nothing noticing,
so a test checks every backend service is either here or in `NOT_PARTICIPANTS` with a
reason, and that the event catalogue agrees.
"""

PARTICIPANTS: tuple[str, ...] = (
    "children",
    "onboarding",
    "discover",
    "grow",
    "transform",
    "release",
)

# Services with no user data of their own to delete, and why.
NOT_PARTICIPANTS: dict[str, str] = {
    "users": "runs the deletion and deletes its own records last (cognito-auth-plan.md 4.9)",
    "shared": "no database: speech-to-text and the APK link only (13.3)",
}
