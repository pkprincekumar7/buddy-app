#!/usr/bin/env python3
"""Check that every repo path and workflow a Claude skill names still exists.

The skills in .claude/skills/ are runbooks that point at docs, scripts, workflows and
Terraform files by path. A rename elsewhere leaves a skill pointing at nothing, with no
other check noticing (CODE_QUALITY_STANDARDS.md, "Claude Code guidance and skills").

What it checks, in each skill's Markdown, in inline code (`...`) outside fenced blocks:
  - a path whose first part is a top-level entry of the repo (docs/…, scripts/…,
    infra-live-backend/…, .github/…) must exist;
  - a path whose first part is next to the skill file (references/…) must exist there;
  - a bare workflow file (deploy-live-backend.yml) or workflow name (terraform-live-all)
    must be in .github/workflows/.
A location after a path is allowed and ignored: a line (:12), a range (:12-20), a list
(:12,30) or an anchor (#section). Names must match exactly, case included, so a Mac (whose
disk ignores case) fails the same reference Linux CI does. Anything with a placeholder or
pattern (<env>, *, {app}, $VAR), a space, or a leading / is skipped, and so is a relative
path that isn't anchored either way (app/main.py).

    python3 scripts/check-skill-paths.py [--root DIR]

Standard library only. Exit 1 lists each missing reference as file:line. Tests:
scripts/check-skill-paths.test.sh
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

FENCE = re.compile(r"^\s*(```|~~~)")
INLINE = re.compile(r"(?<!`)`([^`\n]+)`(?!`)")
SKIP_CHARS = set(" <>*{}$|?[]=")
# What may follow a path: a line, range or list of lines, or a heading anchor.
LOCATION = re.compile(r"(:\d+(-\d+)?(,\d+(-\d+)?)*|#[A-Za-z0-9_-]+)$")
WORKFLOW_FILE = re.compile(r"^[a-z0-9][a-z0-9-]*\.ya?ml$")
WORKFLOW_NAME = re.compile(
    r"^(terraform|deploy|promote|restart|rollback)-(live|drift)(-[a-z0-9]+)*$|^build-(android|ios)-[a-z0-9]+$"
)


def references(text: str) -> list[tuple[int, str]]:
    """(line number, inline-code token) for each span outside fenced code blocks."""
    found = []
    in_fence = False
    for number, line in enumerate(text.splitlines(), start=1):
        if FENCE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        found.extend(
            (number, token.strip().strip("'\"")) for token in INLINE.findall(line)
        )
    return found


def exists(base: Path, relative: str) -> bool:
    """Whether `relative` exists under `base` with every name spelled exactly, case included.

    Path.exists() would accept `docs/GUIDE.md` for `docs/guide.md` on a case-insensitive disk
    (macOS), so the check would pass locally and fail on Linux.
    """
    current = base
    for part in Path(relative).parts:
        try:
            names = os.listdir(current)
        except OSError:  # not a directory, or gone
            return False
        if part not in names:
            return False
        current = current / part
    return True


def missing(token: str, root: Path, skill_dir: Path, top_level: set[str]) -> str | None:
    """The reason `token` points at nothing, or None when it exists or isn't checked."""
    token = LOCATION.sub("", token.removeprefix("./"))
    if not token or token.startswith("http") or SKIP_CHARS & set(token):
        return None
    if token[0] in "/:-~":
        return None
    if "/" in token:
        first = token.split("/", 1)[0]
        if first in top_level:
            return None if exists(root, token) else f"no such path: {token}"
        if exists(skill_dir, first):
            return (
                None
                if exists(skill_dir, token)
                else f"no such path next to the skill: {token}"
            )
        return None
    workflows = root / ".github" / "workflows"
    if WORKFLOW_FILE.match(token):
        known = [(workflows, token), (root / ".github", token), (root, token)]
        return (
            None
            if any(exists(base, name) for base, name in known)
            else f"no such workflow or file: {token}"
        )
    if WORKFLOW_NAME.match(token):
        return (
            None if exists(workflows, f"{token}.yml") else f"no such workflow: {token}"
        )
    return None


def check(root: Path) -> list[str]:
    top_level = {p.name for p in root.iterdir()}
    problems = []
    for skill in sorted((root / ".claude" / "skills").rglob("*.md")):
        for number, token in references(skill.read_text(encoding="utf-8")):
            reason = missing(token, root, skill.parent, top_level)
            if reason:
                problems.append(f"{skill.relative_to(root)}:{number}: {reason}")
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--root", type=Path, default=Path(__file__).resolve().parents[1]
    )
    args = parser.parse_args()
    problems = check(args.root.resolve())
    for problem in problems:
        print(f"ERROR: {problem}", file=sys.stderr)
    if problems:
        print(
            f"{len(problems)} skill reference(s) point at nothing: fix the skill or the rename.",
            file=sys.stderr,
        )
        return 1
    print("Every path and workflow the skills name exists.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
