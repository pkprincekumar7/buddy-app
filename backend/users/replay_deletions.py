"""Replay the deletion ledger after an Atlas backup was restored (docs/cognito-auth-plan.md
4.9, 6.6): every account the ledger holds that the restore brought back is deleted again. Run
it for each location before anything else serves it.

    python -m users.replay_deletions <location>
"""

from __future__ import annotations

import argparse
import os
import sys
from collections.abc import Mapping, Sequence

from users.app.commands import Context, replay_deletions, run


def main(argv: Sequence[str] | None = None, environ: Mapping[str, str] = os.environ) -> int:
    parser = argparse.ArgumentParser(prog="python -m users.replay_deletions", description=__doc__)
    parser.add_argument("location")
    args = parser.parse_args(argv)

    async def action(context: Context) -> str:
        return await replay_deletions(context, args.location)

    return run("replay_deletions", action, environ)


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
