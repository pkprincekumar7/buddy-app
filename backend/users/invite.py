"""Invite a user (docs/cognito-auth-plan.md 4.2): the account record, then the Cognito user.

    python -m users.invite <location> <email> [--suppress]

Cognito emails the temporary password; `--suppress` doesn't (local and test seeding, 6.3).
Prints the new account's id. Run in a users task in the location's region (ECS Exec), or
`docker compose exec users python -m users.invite …` locally.
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Mapping, Sequence

from users.app.commands import Context, invite, run


def main(argv: Sequence[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(prog="python -m users.invite", description=__doc__)
    parser.add_argument("location")
    parser.add_argument("email")
    parser.add_argument("--suppress", action="store_true", help="don't email the password")
    args = parser.parse_args(argv)

    async def action(context: Context) -> str:
        uid = await invite(context, args.location, args.email, suppress=args.suppress)
        return f"invited uid={uid} location={args.location}"

    return run("invite", action, environ)


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
