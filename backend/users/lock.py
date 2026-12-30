"""Lock an account (docs/cognito-auth-plan.md 4.10): disable the Cognito user and revoke
every refresh token. Access tokens already issued last until they expire (5 minutes).

    python -m users.lock <location> <uid>
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Mapping, Sequence

from users.app.commands import Context, lock, run


def main(argv: Sequence[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(prog="python -m users.lock", description=__doc__)
    parser.add_argument("location")
    parser.add_argument("uid")
    args = parser.parse_args(argv)

    async def action(context: Context) -> str:
        await lock(context, args.location, args.uid)
        return f"locked uid={args.uid} location={args.location}"

    return run("lock", action, environ)


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
