"""Rebuild a lost user pool from the account records (docs/cognito-auth-plan.md 6.6).

    python -m users.recover_pool <location> [--per-second N]

Run after the identity stack is recreated and `terraform-live-all.yml` applied (new pool ids),
and, if an Atlas backup was restored, after `users.replay_deletions`. Every account not being
deleted gets its Cognito user back with its own `custom:uid`; in local, dev and sbx Cognito
sends no email (SES sandbox) and the operator sets test users' passwords. Safe to re-run.
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Mapping, Sequence

from users.app.commands import Context, recover_pool, run


def main(argv: Sequence[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(prog="python -m users.recover_pool", description=__doc__)
    parser.add_argument("location")
    parser.add_argument(
        "--per-second", type=float, default=5.0, help="users created a second (default 5)"
    )
    args = parser.parse_args(argv)
    if args.per_second <= 0:
        parser.error("--per-second must be above 0")

    async def action(context: Context) -> str:
        return await recover_pool(context, args.location, per_second=args.per_second)

    return run("recover_pool", action, environ)


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
