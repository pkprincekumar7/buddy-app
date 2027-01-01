---
name: standards-review
description: Audit backend (FastAPI), frontend (React/Tailwind), frontend-app (React Native/NativeWind) and/or infra (Terraform, GitHub Actions) code in this repo against this project's specific coding-standards checklists, and report findings without making changes.
---

# /standards-review

Audit code against Superpower's own coding-standards checklist — not generic best practices, but
the specific list distilled from an explicit review of this codebase. Review-only: report
findings, do not fix anything unless the user explicitly asks afterward.

## Usage

```
/standards-review [backend|frontend|frontend-app|infra|all] [path or file...]
```

- No argument: infer scope from what's currently changed (`git status`/`git diff`) — audit each
  of `backend/`, `frontend/`, `frontend-app/` that has changes, and `infra` if `modules/`,
  `infra-live-*/` or `.github/workflows/` changed; if none of them changed, audit all four. A `frontend/` change also pulls in `frontend-app` scope, so its port-parity item can check
  that the change was carried over.
- `backend` / `frontend` / `frontend-app` / `infra` / `all`: explicit scope (`both` is still accepted and
  means `backend` + `frontend`).
- Optional path/file arguments: narrow the audit to those files instead of the whole stack.

The ambient rules in `backend/CLAUDE.md`, `frontend/CLAUDE.md`, `frontend-app/CLAUDE.md`,
`modules/CLAUDE.md` (imported by each `infra-live-*/CLAUDE.md`) and `.github/CLAUDE.md` already shape newly-generated code in this repo. This skill is for auditing *existing* code — including code written before
those files existed, or code where the ambient rule alone didn't catch a real bug. What the
tooling and CI already enforce (lint, types, tests, coverage) is recorded in
`CODE_QUALITY_STANDARDS.md` at the repository root; this audit covers what they don't.

## Checklists

The full checklists live in separate reference files — load only the one(s) matching scope, so a
backend-only run doesn't pull frontend items (or vice versa) into context:

- Backend (FastAPI / MongoDB / Valkey), 20 items: `references/backend-checklist.md`
- Frontend (React / TypeScript / Tailwind), 23 items: `references/frontend-checklist.md`
- Frontend-app (React Native / NativeWind), 22 items: `references/frontend-app-checklist.md` —
  item 21 reuses specific items from `frontend-checklist.md`, so `frontend-app` scope loads both
- Infra (Terraform stacks and modules, GitHub Actions workflows), 20 items:
  `references/infra-checklist.md`

## How to run the audit

1. Determine scope (see Usage above), and read the matching reference file(s) above — backend
   scope loads only `backend-checklist.md`, frontend scope loads only `frontend-checklist.md`,
   frontend-app scope loads `frontend-app-checklist.md` + `frontend-checklist.md`, infra scope
   loads only `infra-checklist.md`, `all` loads all four.
2. List the relevant files — `git diff`/`git status` for a review of pending changes, or
   `find`/`grep` across the stack for a full sweep.
3. Work through each checklist item against the actual files — don't rely on memory of what
   "should" be true; grep/read to confirm.
4. For each violation found, note the file, line, which checklist item it violates, and a
   one-sentence description of the concrete failure mode (not just "doesn't follow convention" —
   what actually goes wrong for a user or a future change).
5. Do not fix anything in this pass. Report findings only, grouped by checklist item, most
   severe first within each stack.

## Output

```markdown
## Standards Review: [scope]

### Backend
| # | File | Line | Checklist item | Issue |
|---|------|------|-----------------|-------|

### Frontend
| # | File | Line | Checklist item | Issue |
|---|------|------|-----------------|-------|

### Frontend-app
| # | File | Line | Checklist item | Issue |
|---|------|------|-----------------|-------|

### Infra
| # | File | Line | Checklist item | Issue |
|---|------|------|-----------------|-------|

### Clean
[Checklist items with no violations found]
```

If the user then asks for fixes, apply them one at a time and re-verify before moving to the
next: for frontend, `npm run lint`, `npm run typecheck`, `npm test`, the affected Playwright
specs (`SLOWMO=0 npm run test:e2e -- <spec>`), and a live browser check for anything visually
observable; for frontend-app, `yarn lint`, `yarn typecheck`, `yarn test`, and a simulator check
for anything visually observable. A fix to one front end is carried over to the other. For
infra, `terraform fmt -recursive` on the changed files and `./check.sh terraform scripts security`.
