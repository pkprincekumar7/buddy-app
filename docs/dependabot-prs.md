# Dependabot PRs: rebase, check and merge

How to work through the open Dependabot pull requests: in what order, how to bring each one
up to date with `main`, what to check before merging, how to merge past the approval rule,
and the failures seen so far and what they meant. Which updates Dependabot proposes and how
they're grouped is set in [`.github/dependabot.yml`](../.github/dependabot.yml); the checks
each PR runs are in [check-yml.md](check-yml.md).

Starting on a new machine: section 0 sets it up, section 9 takes one PR from start to merge.

## 0. Set up a new Ubuntu machine (EC2)

Once per machine. Written for a new Ubuntu EC2 instance reached over SSH (no browser on
it); the same steps work on any Ubuntu.

### 0.1 Install git and the GitHub CLI

```bash
sudo apt update && sudo apt install -y git
```

Install `gh` from GitHub's own apt repository (the official steps from cli.github.com; the
`gh` in Ubuntu's own repositories is older or missing):

```bash
(type -p wget >/dev/null || (sudo apt update && sudo apt install wget -y)) \
	&& sudo mkdir -p -m 755 /etc/apt/keyrings \
	&& out=$(mktemp) && wget -nv -O$out https://cli.github.com/packages/githubcli-archive-keyring.gpg \
	&& cat $out | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null \
	&& sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
	&& sudo mkdir -p -m 755 /etc/apt/sources.list.d \
	&& echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null \
	&& sudo apt update \
	&& sudo apt install gh -y
```

Check the versions (git 2.23 or later is needed for `git switch`):

```bash
git --version && gh --version
```

### 0.2 Sign in to GitHub with `gh auth login`

Sign in as the **repository owner's account** (`pkprincekumar7`): merging with `--admin` and
pushing to Dependabot's branches need it.

```bash
gh auth login --hostname github.com --git-protocol https --web --scopes workflow
```

- `--git-protocol https`: git pushes and pulls over HTTPS, with `gh` handing git the token
  (no SSH key to set up).
- `--scopes workflow`: on top of `gh`'s default scopes (`repo`, `read:org`, `gist`). Without
  it, GitHub refuses a push that changes files in `.github/workflows/`, which is what the
  GitHub Actions PRs do.
- `--web`: the browser sign-in. On EC2 there's no browser, so it prints a one-time code and a
  URL instead.

What happens:

1. It prints `! First copy your one-time code: XXXX-XXXX` and
   `Press Enter to open https://github.com/login/device in your browser...`. Press Enter; it
   can't open a browser on EC2, which is fine.
2. On your laptop, open https://github.com/login/device. If your browser is signed in to
   GitHub as another account, use a private window and sign in as `pkprincekumar7`.
3. Enter the code, then **Authorize GitHub CLI**. GitHub may ask for your password or 2FA
   first.
4. Back on EC2 it prints `✓ Authentication complete.` and `✓ Logged in as pkprincekumar7`.

Run with no options (`gh auth login` alone), it asks instead; the same answers are: **GitHub.com**,
**HTTPS**, **Authenticate Git with your GitHub credentials? Yes**, **Login with a web
browser**. That way doesn't add the `workflow` scope; add it afterwards with
`gh auth refresh --hostname github.com --scopes workflow` (same code-and-URL steps).

Check it:

```bash
gh auth status
```

It should show `Logged in to github.com account pkprincekumar7`, `Git operations protocol:
https` and `Token scopes:` including `repo` and `workflow`.

On a server without a desktop keyring, `gh` stores the token in plain text in
`~/.config/gh/hosts.yml` (`gh auth status` says where). Keep the instance's SSH access to
yourself, and run `gh auth logout` before you hand the instance over or stop using it.

If git asks for a username and password on a push, git isn't using `gh` yet:

```bash
gh auth setup-git
```

### 0.3 Set your name and email for commits

```bash
git config --global user.name "Your Name"
```
```bash
git config --global user.email "<your GitHub noreply email>"
```

The noreply address is on GitHub under **Settings → Emails** (`<id>+pkprincekumar7@users.noreply.github.com`),
which keeps your own email out of the commits.

### 0.4 Clone the repository

From your home directory, so the clone is `~/buddy-app` (section 9 assumes that):

```bash
cd ~ && gh repo clone pkprincekumar7/buddy-app && cd buddy-app
```
```bash
git switch develop && git remote -v
```

`origin` should be `https://github.com/pkprincekumar7/buddy-app.git`.

### 0.5 Add the `rebase-pr` function

Open `~/.bashrc` (`nano ~/.bashrc`), paste the function from section 3 at the end, save,
then load and check it:

```bash
source ~/.bashrc && type rebase-pr
```

### 0.6 Node.js and yarn (only for fixes that run a tool)

Rebasing and merging need only git and `gh`. A fix that runs Prettier or yarn (section 6)
needs Node 22, as in CI, and yarn 1 (`frontend-app/yarn.lock` is a yarn v1 lock file):

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs
```
```bash
sudo npm install -g yarn && node --version && yarn --version
```

`node --version` should be 22.13.0 or later (`frontend-app/package.json` `engines`), `yarn
--version` 1.x.

## 1. The order

Several PRs edit the same lock file, so merge **one at a time** and bring the next one up to
date with `main` before merging it.

1. **Isolated, patch-only PRs first**: GitHub Actions (`.github/workflows/`), `frontend/Dockerfile`,
   `docker-compose.yml`. They don't share files with anything else.
2. **One PR per lock file at a time**:
   - `frontend/package-lock.json`: the `web` group (minor and patch) first, then each major
     on its own.
   - `frontend-app/yarn.lock`: the patch and minor groups first (`mobile-platform-patches`,
     `mobile`), then `mobile-platform` (minor and major updates of the Expo and React Native
     packages, which move together), then each other major on its own.
   - `backend/**/requirements*.txt`: the `python` group. If two are open, keep the newest and
     close the older one.
3. **Majors last**, one at a time. Read the changelog first: some need a change to the code
   on the same branch, and some should be closed (section 7).

## 2. Is a PR ready to merge?

```bash
gh pr view <PR> --repo pkprincekumar7/buddy-app --json mergeable,mergeStateStatus,reviewDecision,headRefOid
```
```bash
gh pr checks <PR> --repo pkprincekumar7/buddy-app
```

It's ready when all of these hold:

- **Up to date**: the PR's branch contains the current `main`. Checks that ran on an older
  `main` can fail for reasons `main` has since fixed (section 6), or pass while missing a
  change that's now on `main`. To check:

  ```bash
  git fetch origin && git merge-base --is-ancestor origin/main <PR head SHA> && echo "up to date"
  ```

- **Checks**: everything passed or was skipped, and nothing is still pending. A **cancelled**
  check isn't a pass: re-run it.
- **Conflicts**: `mergeable` is `MERGEABLE`.
- **The change**: `gh pr diff <PR> --repo pkprincekumar7/buddy-app` shows only what the title
  says.

`mergeStateStatus: BLOCKED` with `reviewDecision: REVIEW_REQUIRED` is the approval rule, not a
failing check (section 5).

Skipped on purpose:

- **Maestro (Android/iOS)** don't run on these PRs.
- **End-to-End Journeys** and **Upload Code Scanning Results** are skipped on a PR that
  only Dependabot has pushed to (no secrets). They do run once you've pushed a commit to the
  branch yourself.

## 3. Bring a PR up to date with `main`

### First choice: ask Dependabot

```bash
gh pr comment <PR> --repo pkprincekumar7/buddy-app --body "@dependabot rebase"
```

Dependabot shows it has the command with a 👍 on the comment within seconds, then
force-pushes the rebased branch and the checks run again. Dependabot goes on maintaining the
PR (rebasing it after later merges, closing it when it's no longer needed).

Dependabot only rebases on its own when a PR **conflicts**. A PR that merges cleanly but is
behind `main` needs the comment.

If there's no 👍 after a minute, Dependabot hasn't picked it up. Sending the comment again
doesn't help (three in a row did nothing on #329, one did nothing on #325). Rebase it
yourself instead.

### Second choice: rebase it yourself

Either let GitHub do it:

```bash
gh pr update-branch <PR> --repo pkprincekumar7/buddy-app --rebase
```

or use the `rebase-pr` function below, or the plain commands after it.

Once anyone other than Dependabot pushes to the branch, **Dependabot stops maintaining that
PR**. Merge it soon after, or rebase it yourself again if `main` moves.

### The `rebase-pr` function

Works in bash (Ubuntu, EC2) and zsh (macOS). Put it at the end of `~/.bashrc` (Ubuntu) or
`~/.zshrc` (macOS), then load it with `source ~/.bashrc` (or `source ~/.zshrc`) and check
it with `type rebase-pr`.

```bash
rebase-pr() {
  local pr="$1" repo="pkprincekumar7/buddy-app" branch back
  [ -n "$pr" ] || { echo "usage: rebase-pr <PR number>"; return 1; }
  [ -z "$(git status --porcelain)" ] || { echo "Uncommitted changes: commit or stash first"; return 1; }
  branch=$(gh pr view "$pr" --repo "$repo" --json headRefName --jq .headRefName) || return 1
  back=$(git branch --show-current)
  git fetch origin main "$branch" || return 1
  git switch -C "pr-$pr" "origin/$branch" || return 1
  if ! git rebase origin/main; then
    git rebase --abort; git switch "$back"; git branch -D "pr-$pr"
    echo "Conflict: rebase aborted, nothing pushed"; return 1
  fi
  git log --oneline origin/main..HEAD
  git diff --stat origin/main...HEAD
  git push --force-with-lease origin "HEAD:$branch" || { git switch "$back"; return 1; }
  git switch "$back" && git branch -D "pr-$pr"
  gh pr checks "$pr" --repo "$repo" --watch
}
```

Run it from inside the clone (its `origin` must be `pkprincekumar7/buddy-app`; see
`git remote -v`):

```bash
rebase-pr 320
```

What it does:

1. Stops if you have uncommitted changes, so none of them end up on the PR.
2. Asks GitHub for the PR's branch name.
3. Fetches `main` and that branch, and creates (or resets) a local `pr-<number>` branch.
4. Rebases it onto `origin/main`. **On a conflict it aborts, switches you back and pushes
   nothing.** Resolve that PR by hand.
5. Shows the commits and files about to be pushed, then force-pushes with
   `--force-with-lease`, which refuses if someone pushed to the branch in the meantime.
6. Switches back to the branch you started on, deletes the local copy and watches the checks.
   If GitHub hasn't started them yet, `gh` prints `no checks reported` and stops: wait a few
   seconds and run `gh pr checks <PR> --repo pkprincekumar7/buddy-app --watch` yourself.

It needs git 2.23 or later (for `git switch`) and `gh` signed in as an account that can push
to the repository, with the `workflow` scope (section 0.2):

```bash
git --version && gh --version && gh auth status
```

### The same steps as plain commands

Replace `<PR>` and `<BRANCH>`:

```bash
gh pr view <PR> --repo pkprincekumar7/buddy-app --json headRefName --jq .headRefName
```
```bash
git fetch origin main <BRANCH>
```
```bash
git switch -C pr-<PR> origin/<BRANCH>
```
```bash
git rebase origin/main
```

On a conflict, `git rebase --abort` and look at it by hand. Otherwise check what will be
pushed: one or more Dependabot commits on top of `main`, touching only the PR's files.

```bash
git log --oneline origin/main..HEAD && git diff --stat origin/main...HEAD
```
```bash
git push --force-with-lease origin HEAD:<BRANCH>
```
```bash
git switch develop && git branch -D pr-<PR>
```
```bash
gh pr checks <PR> --repo pkprincekumar7/buddy-app --watch
```

## 4. Changing a Dependabot PR

When a PR needs a fix of its own (section 6), check out its branch, change, commit and push
to the same branch:

```bash
gh pr checkout <PR> --repo pkprincekumar7/buddy-app
```

After the push the PR has your commit next to Dependabot's, and Dependabot stops maintaining
it, as in section 3.

## 5. Merging

`main`'s ruleset (`DisableMergeToMainWithoutApproval`) requires 1 approving review, allows
merge commits only and blocks direct pushes. The owner bypasses the review rule:

```bash
gh pr merge <PR> --repo pkprincekumar7/buddy-app --merge --admin
```

In the web UI: tick "Merge without waiting for requirements to be met (bypass rules)", with
"Create a merge commit".

After each merge, `main`'s Check runs on the merge commit. Then bring the next PR up to date
(section 3).

## 6. Failures seen, and what they meant

| Check | What it said | Cause | Fix |
|---|---|---|---|
| Security Scan | trivy: `domutils` CVE-2026-145164/145165 HIGH in `frontend-app/yarn.lock`; yarn audit failed | The PR's base was older than the `main` commit that ignores those CVEs (`frontend-app/.trivyignore`) | Bring the PR up to date with `main` |
| Terraform Test | cancelled | The run was cancelled part-way | Re-run, or bring the PR up to date (which re-runs everything) |
| CodeQL (python) | `##[error]Not Found - https://docs.github.com/rest/actions/workflow-runs#get-a-workflow-run`, after the analysis had finished | A GitHub API call from the CodeQL action returned 404; the JavaScript job in the same run had none | `gh run rerun <run id> --repo pkprincekumar7/buddy-app --failed`. If it fails the same way twice, look closer |
| Backend Lint, Backend Services | pip `ResolutionImpossible`: `opentelemetry-sdk 1.46.2 depends on opentelemetry-semantic-conventions==0.67b2`, `opentelemetry-instrumentation-botocore 0.67b1` on `==0.67b1` | Dependabot bumped the OpenTelemetry API/SDK but not the `0.67bN` instrumentation packages, which must move together | On the PR's branch, bump every `opentelemetry-instrumentation-*` to the matching `0.67bN` in `backend/requirements-dev.txt` and each service's `requirements.txt` |
| Frontend App Lint | Prettier (check only) failed | A Prettier major formats differently | On the PR's branch: `cd frontend-app && yarn install --frozen-lockfile && ./node_modules/.bin/prettier --write "src/**/*.{ts,tsx}"` (the files CI checks), commit, push |
| Frontend Browser Tests (a shard, and the Playwright summary job) | A test timed out (KID-03 in `mouse.move`), or failed then passed on retry (marked flaky) | Timing on a slow runner, not the PR | If the PR doesn't touch `frontend/`: `gh run rerun <run id> --repo pkprincekumar7/buddy-app --failed`. If it fails the same way again, look closer |

Things Dependabot doesn't update, to change by hand on the same PR:

- **`scripts/ci-start-mongo.sh`** pins the same `mongo` image (tag and digest) as
  `docker-compose.yml`, for CI. When a PR bumps `mongo` in `docker-compose.yml`, copy the same
  `mongo:<tag>@sha256:<digest>` into the script, so CI and local run the same MongoDB.
- Image versions written in docs (for example `CODE_QUALITY_STANDARDS.md`) stay as they were.

## 7. Majors: merge, fix or close

Before merging a major, check how the code uses the package and what the runtime is:

| Kind | Example | What to do |
|---|---|---|
| Works as it is | `globals` 15 → 17: `frontend/eslint.config.ts` uses only `globals.browser`, lint passed | Merge after the minor/patch group for the same lock file |
| Needs a code change | `web-streams-polyfill` 3 → 4: in v4 `import 'web-streams-polyfill'` no longer installs the globals | Change `frontend-app/index.js` to `import 'web-streams-polyfill/polyfill';` on the PR's branch. Then make any API call in the app on a device or simulator, or run Maestro: expo's `fetch` needs `ReadableStream` for every request, and Jest won't catch a missing one |
| Needs a reformat | Prettier 2 → 3 in `frontend-app` | Section 6 |
| Ahead of the runtime | `@types/node` 22 → 24 while every workflow and `frontend/Dockerfile` use Node 22 | Close, and ignore the major (below). It moves with the Node upgrade |
| Ahead of the toolchain | `@babel/runtime` 7 → 8 while Expo 59 and `@babel/core` are on Babel 7 | Close and ignore until Expo moves to Babel 8; Jest passing doesn't show the app builds |
| Already done on `main` | tailwindcss 3 → 4 (#237) after `main` had moved to 4 | Close |

To close a major so Dependabot doesn't propose it again:

```bash
gh pr comment <PR> --repo pkprincekumar7/buddy-app --body "@dependabot ignore this major version"
```

For two PRs with the same updates (two `python` group PRs, say), keep the newer and close the
other:

```bash
gh pr close <older PR> --repo pkprincekumar7/buddy-app --comment "Superseded by #<newer PR>."
```

## 8. Worked example: 25 December 2026

After `develop` was merged into `main`, 14 Dependabot PRs were open. #237 was closed first,
leaving 13. By the end of the day none were open: 10 merged, 4 closed.

| Order | PR | What it updated | How it went |
|---|---|---|---|
| 1 | #321 | GitHub Actions (patch updates) | Merged as it was |
| 2 | #317 | nginx in `frontend/Dockerfile` | Merged as it was |
| 3 | #316 | `mongo` and nginx in `docker-compose.yml` | The same `mongo` pin added to `scripts/ci-start-mongo.sh` by hand (section 6), then merged |
| 4 | #329 | `web` group in `frontend` (17 minor/patch) | Ignored `@dependabot rebase` three times; rebased by hand. CodeQL (python) failed with the 404 in section 6 and passed on re-run |
| 5 | #320 | `globals` 15 → 17 | Merged as it was (section 7) |
| 6 | #324 | `mobile` group in `frontend-app` | Rebased with `rebase-pr 324`, then merged |
| 7 | #322 | `async-storage` 3.1.1 → 3.2.1 | Dependabot rebased it by itself, unasked, once #324's merge made its `yarn.lock` conflict. Merged without a push |
| 8 | #325 | Prettier 2 → 3 in `frontend-app` | Ignored `@dependabot rebase`; rebased with `rebase-pr 325`. Prettier then failed on 49 files, so a reformat commit followed (section 6) |
| 9 | #327 | `web-streams-polyfill` 3 → 4 | This time `@dependabot rebase` worked (👍 within seconds). Import changed to `web-streams-polyfill/polyfill` (section 7). Its first run had flaky browser tests (below) |
| 10 | #330 | `python` group (17 updates) | Rebased, and every `opentelemetry-instrumentation-*` bumped from `0.67b1` to `0.67b2` (section 6). End-to-End Journeys passed with all services on the new packages |
| Closed | #237 | tailwindcss 3 → 4 | `main` was already on 4 |
| Closed | #328 | older `python` group | Superseded by #330 |
| Closed | #326 | `@babel/runtime` 8 | `@dependabot ignore this major version` (section 7). Dependabot replied "I won't notify you about version 8.x.x again" and closed it |
| Closed | #319 | `@types/node` 24 | The same, for 24.x.x |

What the day showed:

- **`@dependabot rebase` is hit and miss.** It worked on #327, was ignored on #329 and #325,
  and #322 was rebased unasked. Look for the 👍 within a minute; without it, use `rebase-pr`.
- **Merging one `frontend-app` PR makes the next one's `yarn.lock` conflict.** Merge them
  one at a time and bring each up to date before the next (#324 → #322 → #325 → #327).
- **`git commit -am` takes every changed tracked file.** On #325 it also took a `README.md`
  change meant for `develop`. Run `git status --short` before committing.
- **The browser tests can be flaky.** On #327's first run, shard 2/4 failed with KID-03
  (the draw game, `mouse.move` timing out twice) and TRN-02 (passed on retry). Both are for
  `frontend/`, which doesn't use the package the PR changed. The next push passed. What to
  do is in section 6.
- **CI doesn't run the mobile app.** Maestro is skipped on PRs and on `main` unless
  `MAESTRO_ANDROID_SMOKE` / `MAESTRO_IOS_SMOKE` are `true`. After a native module or
  polyfill change (#322, #327), run the smoke set by hand:
  `gh workflow run maestro.yml --repo pkprincekumar7/buddy-app --ref main -f platform=android -f suite=smoke`.

## 9. One PR from start to merge

On a machine set up as in section 0, inside the clone, on `develop`. `<PR>` is the PR's
number.

1. **Start from a clean, current clone**

   ```bash
   cd ~/buddy-app && git switch develop && git pull && git status --short
   ```

   `git status --short` should print nothing.

2. **See what's open** and pick the next PR by the order in section 1:

   ```bash
   gh pr list --repo pkprincekumar7/buddy-app --state open
   ```

3. **Read it**: what it changes and whether its checks passed.

   ```bash
   gh pr diff <PR> --repo pkprincekumar7/buddy-app --name-only
   ```
   ```bash
   gh pr checks <PR> --repo pkprincekumar7/buddy-app
   ```

4. **Bring it up to date with `main`**: comment, and look for Dependabot's 👍 within a minute.

   ```bash
   gh pr comment <PR> --repo pkprincekumar7/buddy-app --body "@dependabot rebase"
   ```

   No 👍: rebase it yourself (this also watches the checks):

   ```bash
   rebase-pr <PR>
   ```

5. **Fix it, if it needs a fix** (sections 6 and 7). Otherwise skip to step 6.

   ```bash
   gh pr checkout <PR> --repo pkprincekumar7/buddy-app
   ```

   If the PR is behind `main`, rebase first, so the rebase and the fix go out in one push and
   CI runs once:

   ```bash
   git fetch origin main && git rebase origin/main
   ```

   Make the change, check that only the files you meant to change are listed, and add those
   by name (not `git add -A` or `git commit -a`, which take everything):

   ```bash
   git status --short
   ```
   ```bash
   git add <files> && git commit -m "fix: <what you changed>" && git push --force-with-lease
   ```
   ```bash
   git switch develop
   ```

6. **Wait for the checks**:

   ```bash
   gh pr checks <PR> --repo pkprincekumar7/buddy-app --watch
   ```

   A check that fails or is cancelled: read section 6. A one-off failure (the CodeQL 404),
   re-run only the failed jobs. The run ID is in the check's link
   (`.../actions/runs/<run id>/job/...`):

   ```bash
   gh run rerun <run id> --repo pkprincekumar7/buddy-app --failed
   ```

7. **Check it's ready** (section 2): up to date, checks passed or skipped, `MERGEABLE`.

   ```bash
   gh pr view <PR> --repo pkprincekumar7/buddy-app --json mergeable,mergeStateStatus,reviewDecision
   ```

8. **Merge it**:

   ```bash
   gh pr merge <PR> --repo pkprincekumar7/buddy-app --merge --admin
   ```

9. **Check `main` after the merge**: its Check run on the merge commit should pass.

   ```bash
   gh run list --repo pkprincekumar7/buddy-app --branch main --workflow check.yml --limit 1
   ```

10. **Clean up** the local copy, if you checked the branch out in step 5:

    ```bash
    git branch -D <the PR's branch name>
    ```

Then go back to step 2 for the next PR.
