# common

The protocol layer shared by every backend service. Design: [docs/auth-users-split.md](../../docs/auth-users-split.md), sections 2 and 16.

## What belongs here

Only code that **must behave the same in every service**, where separate copies would drift into security holes or broken events:
- token and authz checks, and the permission table;
- the event envelope, outbox, versions, tombstones and topic check;
- the internal-call client and service tokens;
- telemetry, logging and metrics conventions, and the background probe of Mongo and Valkey every runtime runs (`dependencies.py`, OBS-01).
- how a service runs: `python -m common.serve <service>` serves `app` on 8000 and `internal_app` on 8001.

Code used by one service lives in that service. Code used by a few is an optional extra: `[generation]` (discover, grow, transform, release) and `[uploads]` (children, transform).

## Rules

- **Versioned:** `__version__` in `__init__.py`, semantic versioning. Each service pins an exact version (`buddy-common[...]==X.Y.Z`) in its own requirements.
- **Backward-compatible changes only.** A breaking change is a new function next to the old one, until every service has moved; then a major version bump.
- **No circle rules:** anything about one circle belongs in that circle.
- **Never imports service code:** enforced by import-linter, with contracts generated from the services in the tree (`backend/tools/import_contracts.py`).
- **One owner, 99% line and branch coverage (the CI gate):** a bug here affects every service.
- **The Claude skills name files here** (`.claude/skills/`): the permission table, `deletion.py`, `settings_base.py`, the event catalogue and schemas, and more in the standards-review backend checklist. Renaming, moving or removing one means updating those skills in the same change. The skill path check fails until you do: `./check.sh scripts`, or alone `python3 scripts/check-skill-paths.py` (it runs in CI too). It only checks that the files exist, so a change to what one does (a new deletion participant rule, a new `AppEnv` name) means reading `backend/CLAUDE.md` → "The Claude skills" for the skills to fix by hand.

## Install

```bash
pip install ./common                # the core
pip install './common[generation]'  # with an extra
```

From `backend/`, tests and tools also import it straight from the source tree (`pythonpath = ["."]`).
