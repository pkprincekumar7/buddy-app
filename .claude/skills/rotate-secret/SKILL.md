---
name: rotate-secret
description: Guide rotating a Superpower secret or key in one environment (an LLM API key, a MongoDB password, the JWT signing key, the origin-verify header, service-token keys, the scheduler's GitHub PAT, the Atlas API key, the email pepper). It identifies the procedure, gives the person the steps and commands in the right order, and never sees or prints the secret values.
---

# /rotate-secret

Each kind of secret has its own procedure, and doing the steps in the wrong order means 403s,
logged-out users or tasks that won't start. This skill picks the right procedure and walks through
it. The docs it names are the source of truth, so read the section before giving steps.

```
/rotate-secret [what] [env]
```

## Ground rules

- **Never handle secret values.** Don't generate, read, print, paste or store them. Don't run
  `get-secret-value`, and don't ask the person to paste a value into the chat. Give them the
  commands to run, and say how to make each new value (`openssl rand -hex 32`, `openssl genrsa`, the
  provider's console).
- **Don't set GitHub secrets or variables, dispatch workflows or run AWS writes.** The person does
  those. Make repo changes only when the procedure needs one (service-token versions), and leave
  them uncommitted.
- **One environment at a time, every active backend region.** Each region has its own Secrets
  Manager secret (stg and prod: `ap-south-1` only). Read the regions from the person or the last
  apply. Don't guess them.
- **Rollouts in prod are `promote-live-backend` from stg, never `deploy-live-backend`.**
- **A prod apply needs the same commit applied to stg first, through the same stack**
  (`check_stg_first` in `scripts/workflow-inputs.sh`). Rotate stg first, then prod.
- **If the secret leaked, say so first:** rotate now, then follow `CODE_QUALITY_STANDARDS.md`
  ("Gitleaks configuration": `git filter-repo`, push protection) if it was committed.

## 1. Identify what's being rotated

Ask what and which environment if not given. Then match it to a row:

| Secret | Where it lives | Procedure |
|---|---|---|
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` | GitHub secret, plus the service secrets of discover, grow, transform and release (shared: OpenAI only) | **A** |
| A service's `MONGODB_URI` (its Atlas user's password) | `MONGODB_URIS` GitHub secret, plus that service's secret | **A**, Atlas first |
| `GOOGLE_CLIENT_ID` | GitHub variable, plus auth's secret | **A** (also update `VITE_GOOGLE_CLIENT_ID`, then redeploy the frontend) |
| `JWT_PRIVATE_KEY` / `JWT_PUBLIC_KEYS` / `JWT_KEY_ID` | GitHub, auth's secret, the Lambda@Edge validator | **B** |
| `ORIGIN_VERIFY_SECRET` | GitHub secret, CloudFront origin header, each ALB rule | **C** |
| Service-token key pairs | SSM, made by `scripts/service-token-keys.sh` | **D** |
| `GIT_ACTIONS_PAT` | GitHub secret, the scheduler's Secrets Manager secret | **E** |
| `MONGODB_ATLAS_PUBLIC_KEY` / `_PRIVATE_KEY` | GitHub secrets (stg, prod) | **F** |
| `EMAIL_HMAC_PEPPER` | GitHub secret, auth's secret | **G**: stop and read it first |

Anything else (the iOS signing secrets, a variable that isn't a credential): read
`docs/ci-cd.md` ("Required GitHub environment variables and secrets") and say where it's used
before giving steps.

## 2. The procedures

**A. A value in a service secret** (`docs/infra-operations.md`, "Secrets Manager — service
secrets" and "Rotating a value"):
1. Make the new value at the provider. For a Mongo password, change that service's Atlas user.
   Its running tasks lose the database until step 4, so do it in a quiet window and restart
   straight away.
2. Update the GitHub secret or variable so a future fill uses it (`MONGODB_URIS`: that
   service's entry only).
3. **The GitHub value alone doesn't reach a running environment.** `fill-service-secrets.sh` only
   fills `REPLACE_ME` keys. So in every active region, the person updates that one key in
   `{app}/{env}/<service>-secrets` for each service that holds it. `put-secret-value` replaces
   the whole JSON. Give a command that changes one key without printing anything or leaving a file, for example:

   ```bash
   read -rs NEW_VALUE && export NEW_VALUE
   for region in <regions>; do
     aws secretsmanager get-secret-value --region "$region" --secret-id "<app>/<env>/<service>-secrets" \
       --query SecretString --output text \
     | jq -c --arg k "<KEY>" '.[$k] = env.NEW_VALUE' \
     | aws secretsmanager put-secret-value --region "$region" \
         --secret-id "<app>/<env>/<service>-secrets" --secret-string file:///dev/stdin >/dev/null
   done
   unset NEW_VALUE
   ```
4. Run `restart-live-backend` for those services' runtimes (e.g. `discover,discover-worker,…`)
   with the same region set. Tasks read secrets only when they start.
5. Revoke the old value at the provider once the restart is healthy.

**B. JWT signing key**: follow `docs/jwt-keys.md` "Key rotation (zero-downtime)" step by step.
It takes more than a day. Add the new public key everywhere and roll out, then switch the
private key and `JWT_KEY_ID` together, `put-secret-value` in each region, and roll out auth
straight away. **Wait `JWT_REFRESH_EXPIRE_HOURS` (24 h)**, then remove the old public key and roll
out again. An apply only registers revisions. The rollout is a deploy (or a promote in prod),
not a restart.

**C. Origin-verify secret**: follow `docs/infra-operations.md` "Rotating the origin-verify
secret". Set `ORIGIN_VERIFY_SECRET_NEXT`, apply the backend in **every** region, then edge
(the **full** `backend_regions`, since the default `ap-south-1` would drop the others, and the
same `bootstrap_region` as last time) and wait until the distribution is `Deployed`. Then move
the value to `ORIGIN_VERIFY_SECRET`, delete `_NEXT`, and apply the backend again. The new value
can't contain `*` or `?`.

**D. Service-token keys**: `docs/infra-operations.md` ("Service-token keys aren't here …").
Bump the service's version in `infra-live-backend/terraform/service-token-versions.json` (you
can make this edit). That file is shared by every environment, so each one rotates at its next
apply: tell the person. Then apply `terraform-live-backend` in every active region and **roll
out `all` immediately** (`deploy-live-backend`, or `promote-live-backend` in prod, with the same
`aws_regions`).
Until then, an old task that starts can't read its deleted key.

**E. Scheduler PAT**: `docs/ci-cd.md` (`GIT_ACTIONS_PAT`). Make a new **fine-grained** token,
for this repository only, with **Actions: Read and write**. Update the environment secret, then
run `terraform-live-scheduler` with `action = apply` and the **same** `schedule_enabled` and
**full** `target_aws_regions` as its last apply (the inputs of that run in the Actions tab). Its
defaults are `false` and `ap-south-1`, so leaving them would turn the schedule off or drop
regions. After Terraform, the workflow writes the token into Secrets Manager
(`scripts/scheduler-pat.sh`, a step of its own), so no `put-secret-value` by hand is needed;
the token is never in Terraform state. Revoke the old token and note the new expiry.

**F. Atlas API key** (stg, prod): create a new key with **Project Owner** on that environment's
project only. Update both GitHub secrets, run `terraform-live-backend` **plan** to prove the key
works, and only then delete the old key in Atlas.

**G. Email pepper**: `docs/auth-users-split.md` §6.5. Auth accepts a JSON map of versions
(`{"2": "…", "1": "…"}`, `backend/auth/emails.py`), but the re-key job that moves old rows to
the new version isn't in this repo, and `allowed_emails` can't be re-keyed. Don't start it as
an ordinary rotation. Explain this, and ask whether to plan the re-key job first. A lost pepper
makes every email lookup fail, so make sure the current value is backed up.

## 3. Give the plan, then follow it

Before the first step, show the steps for this environment, with the regions and the service and
runtime names filled in. Mark which are the person's actions (GitHub, AWS, provider console,
workflow runs) and where to wait. After each workflow run, ask for its result before the next step.

## 4. Finish

Summarise:
- what was rotated, in which environment and regions
- which old values are revoked and which are still to revoke (with the wait, for JWT)
- any repo change left uncommitted (service-token versions)
- every other environment still on the old value, if the same value is used there
