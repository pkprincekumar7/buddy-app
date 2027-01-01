"""Delete an account and all its data (docs/cognito-auth-plan.md 4.9), as `DELETE /users/me`
does: the ledger entry, the deletion record and `user.deletion_requested`, then the Cognito user
disabled and signed out; every service deletes its data and the account goes last. Also how an
unused invitation is withdrawn.

    python -m users.delete <location> <uid>
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Mapping, Sequence

from users.app.commands import Context, delete, run


def main(argv: Sequence[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(prog="python -m users.delete", description=__doc__)
    parser.add_argument("location")
    parser.add_argument("uid")
    args = parser.parse_args(argv)

    async def action(context: Context) -> str:
        return await delete(context, args.location, args.uid)

    return run("delete", action, environ)


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
