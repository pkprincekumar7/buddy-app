"""A local test user (docs/cognito-auth-plan.md 6.3), ready to sign in: with the dev-only form
in mode 1 (Moto's pools), or on managed login in mode 2 (the `local` identity environment's
pools, docker-compose.cognito.yml; in mode 2 add `-f docker-compose.yml -f
docker-compose.cognito.yml` after `docker compose`).

    printf '%s' "$PASSWORD" | docker compose exec -T users \
      sh -c '. /cognito/cognito.env; exec python -m users.seed "$@"' - <location> <email>

(`exec` doesn't run the container's command, so it sources the pools' settings itself.)

users.invite's steps without the invitation email, then the password read from stdin (never
an argument, which `ps` would show) set as permanent. Seeding an email again keeps its account
and sets the new password. Refused unless APP_ENV=local. Prints the account's id.
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Mapping, Sequence
from typing import TextIO

from users.app.commands import Context, run, seed


def main(
    argv: Sequence[str] | None = None,
    environ: Mapping[str, str] = os.environ,
    stdin: TextIO = sys.stdin,
) -> int:
    parser = argparse.ArgumentParser(prog="python -m users.seed", description=__doc__)
    parser.add_argument("location")
    parser.add_argument("email")
    args = parser.parse_args(argv)
    password = stdin.read().rstrip("\n")
    if not password:
        print("users.seed: give the password on stdin")
        return 1

    async def action(context: Context) -> str:
        uid = await seed(context, args.location, args.email, password)
        return f"seeded uid={uid} location={args.location}"

    return run("seed", action, environ)


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
