"""Unlock an account locked with `users.lock` (docs/cognito-auth-plan.md 4.10): enable the
Cognito user again.

    python -m users.unlock <location> <uid>
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Mapping, Sequence

from users.app.commands import Context, run, unlock


def main(argv: Sequence[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(prog="python -m users.unlock", description=__doc__)
    parser.add_argument("location")
    parser.add_argument("uid")
    args = parser.parse_args(argv)

    async def action(context: Context) -> str:
        await unlock(context, args.location, args.uid)
        return f"unlocked uid={args.uid} location={args.location}"

    return run("unlock", action, environ)


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
