# Compliance runbooks

The operator's procedures behind [compliance.md](compliance.md) (what buddy-app owns and how
it proves it, sections 5 and 6, and GDPR, section 10), built in phase 4b of
[cognito-auth-plan.md](cognito-auth-plan.md). Each says when it runs and what record to keep;
compliance.md's clearance checklist (section 3) names each one. The records are the evidence an
auditor asks for (compliance.md 8), so a step done without its record counts as not done.

None of this is legal advice. The breach and request runbooks name decisions the owner makes
with someone qualified, before the first invitation in prod (cognito-auth-plan.md, decision 6).

| Runbook | When | Record |
|---|---|---|
| [Security Hub findings](#security-hub-findings) | Weekly in prod; in stg before each promote to prod | The week's review line |
| [Threat protection to full function](#threat-protection-to-full-function) | prod, two weeks after the first invitation | The commit and the date |
| [Audit Manager assessments](#audit-manager-assessments) | Once per prod region; reports when an auditor asks | The assessments' names |
| [Pool recovery drill](#pool-recovery-drill) | Once in dev (phase 4b), then yearly and after a change to 6.6 | The drill record |
| [Access review](#access-review) | Quarterly | The review record |
| [AWS Artifact](#aws-artifact) | Yearly, or when an auditor asks | The downloaded reports |
| [Personal data breach](#personal-data-breach) | On any suspected breach | The breach register entry |
| [Restriction and objection requests](#restriction-and-objection-requests) | On a request | The request log entry |

Keep the records in one place the owner controls, outside the app's databases: a folder per
year, a file per record. Records about a person (a breach, a request) are personal data
themselves: keep them only as long as the register needs them and list them in the records of
processing (PRIV-03).

---

## Security Hub findings

Security Hub runs the AWS Foundational Security Best Practices standard in every region of stg
and prod, on AWS Config's record (`infra-live-identity/terraform/compliance.tf`). Phase 4b's
done-when is "no unexplained failures": every failed control is either fixed or suppressed with
its reason.

1. In each account, open Security Hub in each region (ap-south-1, eu-west-1, us-east-1) →
   **Security standards** → AWS Foundational Security Best Practices, or list the failures:
   ```bash
   aws securityhub get-findings --region "$REGION" \
     --filters '{"ComplianceStatus":[{"Value":"FAILED","Comparison":"EQUALS"}],"WorkflowStatus":[{"Value":"NEW","Comparison":"EQUALS"},{"Value":"NOTIFIED","Comparison":"EQUALS"}],"RecordState":[{"Value":"ACTIVE","Comparison":"EQUALS"}]}' \
     --query 'Findings[].[Compliance.SecurityControlId,Resources[0].Id,Title]' --output table
   ```
2. For each failed control, in order of severity:
   - **Fix it in Terraform** when it's a real gap, through the usual stg-then-prod path.
   - **Suppress it** when it's by design: an automation rule in `compliance.tf`, like
     `cognito_1`, with the reason in its note and a test assertion. Never suppress in the
     console: a console change has no review and no history in the repo. A control that only
     names a deferred finding (SEC-04, SEC-09, DR-01; `docs/production-readiness-review.md`)
     is suppressed with that finding's ID as the reason.
   - **GuardDuty findings** also arrive in Security Hub: follow `/diagnose-incident`, and the
     [breach runbook](#personal-data-breach) if personal data may be involved.
3. Record the week's line: the date, the failed count per region, what was fixed or suppressed.

**The first review after the first apply** will find every control that fails today, most of
them in the backend and edge stacks (ECS, ALB, S3, CloudFront). Work through them once, with
each fix or suppression as its own change; until then, the done-when isn't met.

The suppressions in place:

| Control | Where | Reason |
|---|---|---|
| Cognito.1 (threat protection in full-function mode) | stg | Essentials by design: threat protection needs Plus (compliance.md 6) |
| Cognito.1 | prod, while `threat_protection_mode` isn't `ENFORCED` | Audit-only for two weeks from the first invitation (compliance.md 6); the rule goes with the switch below |

---

## Threat protection to full function

prod's pools start with threat protection in audit-only mode (`threat_protection_mode = "AUDIT"`,
`infra-live-identity/terraform/tfvars/prod.tfvars`), as AWS advises, so its risk decisions can
be checked before they block anyone (compliance.md 6).

1. **Two weeks after the first invitation in prod**, look at what it would have blocked: in each
   prod region, Cognito → each pool → **Threat protection** → the risk events (and the Plus
   user activity logs). A risky sign-in that was really a user (a new country, a shared office
   address) is a reason to adjust the risk configuration first, not to stay in audit mode.
2. Set `threat_protection_mode = "ENFORCED"` in `prod.tfvars`, and the prod test's assertions
   (`infra-live-identity/terraform/tests/envs/prod.tftest.hcl`) to match: they check `AUDIT`
   and the Cognito.1 rule's note. Run `terraform test` in the stack.
3. Apply the commit through stg (stg's pools are unchanged), then `terraform-live-identity.yml`
   in prod. The apply removes the Cognito.1 automation rule; Security Hub marks Cognito.1
   passed at its next check.
4. Record the commit and the date. The audit-only period is the dated exception compliance.md 6 asks for:
   from the first invitation to this date.

---

## Audit Manager assessments

> **Don't use this runbook yet.** AWS Audit Manager hasn't accepted new accounts or regions
> since 2026-04-30, so prod's registration will fail. [compliance.md](compliance.md) C-14
> removes it and replaces this runbook (section 6 there).

Terraform registers prod's account with AWS Audit Manager in each region
(`enable_audit_manager`, `compliance.tf`). The assessments are made by hand, once, since each
names its owner (a person's role) and its scope:

1. In each prod region, Audit Manager → **Assessments** → **Create assessment**, from the
   framework library's standard frameworks: one assessment from the SOC 2 framework, one from
   the GDPR framework.
2. **Report destination:** `s3://<app>-prod-compliance-<account id>-<region>/audit-manager/`
   (the evidence bucket `compliance.tf` makes in that region).
3. **Scope:** the prod account, and the services the app uses (Cognito, IAM, S3, ECS, Elastic
   Load Balancing, CloudFront, WAF, Lambda, SES, Secrets Manager, KMS, CloudTrail, Config,
   Security Hub, GuardDuty).
4. **Owner:** the role the owner signs in with (the process owner); there are no other
   delegates.
5. Record the assessments' names. Evidence collection starts from creation, and a SOC 2 Type II
   period (compliance.md 8) can only start once it runs, so create them as soon as prod's identity stack
   is applied.

Most controls need evidence uploaded by hand (the SOC 2 framework automates 15 of 61, compliance.md 6): the
records from these runbooks are that evidence. Upload each to its control as manual evidence,
or generate an assessment report into the bucket when an auditor asks.

---

## Pool recovery drill

Proves 6.6 works: a lost pool is rebuilt from `users`, and every user signs in again to their own
data. Phase 4b's done-when needs one drill in dev; repeat it yearly and after any change to
`users.recover_pool`, the Pre sign-up trigger or 6.6 itself. dev only: never on a pool whose
users are real.

**Before:**
1. Pick one dev location (one pool), for example `me` in ap-south-1.
2. Have two invited test users there with data: a password user, and a Google user (Google
   sign-in set up in dev, "How 3 was built"), each with a child profile and some journey data.
   Note each one's `uid` (its account export, or `custom:uid` in the pool) and what data each
   has.
3. Note the pool's ID: `/<app>/dev/identity/<location>/user_pool_id` in SSM, us-east-1.

**Lose the pool** (as a mistake would): in the console, Cognito → the pool → turn deletion
protection off → delete its managed login domain (Cognito refuses to delete a pool that still
has one) → delete the pool. Terraform doesn't know yet.

**Recover** (6.6, as written there, with nothing added from memory):
1. `terraform-live-identity.yml`, apply, dev, that region: it recreates the pool, its clients,
   its domain and the SSM parameters, with new IDs.
2. `terraform-live-all.yml`, apply, dev: the edge and the backend take the new IDs. A mobile
   build for dev takes them too (`build-android-apk.yml`, `build-ios-ipa.yml`: they're built in).
3. `python -m users.recover_pool <location>` as a one-off ECS task, as in
   [infra-operations.md](infra-operations.md), "Inviting users to an environment", in the
   region that serves the location. dev's SES is in the sandbox, so it sends no email: set the
   password user's password (`aws cognito-idp admin-set-user-password --permanent`) by hand.
4. Sign in as the password user and as the Google user (Google links to the re-created account
   through the Pre sign-up trigger, 4.11), on the web and in the new mobile build.

**Passes when** both users see the data they had, under the same `uid`, with no first-run step
again, and no other pool or location changed.

**Record:** the date, the commit, the pool IDs before and after, the time each step took, the
count `users.recover_pool` reports, and what didn't go as 6.6 says (fix 6.6 in the same week).

---

## Access review

Quarterly. "Least privilege, no standing access" (compliance.md 5) is only true if someone checks.

| Where | Check |
|---|---|
| Each AWS account (dev, sbx, stg, prod) | IAM users (ideally none), their access keys' age and use, and MFA on each and on the root user: `aws iam generate-credential-report` then `get-credential-report`. Roles: each has an owner in the repo's Terraform or in `docs/environments.md` §4, service-linked roles (`aws-service-role/`) aside; one that doesn't is removed |
| The deploy roles | Still trusted only by this repository's GitHub environments (`docs/environments.md` §4). Their broad permissions are deferred (SEC-04): note it, don't change it here |
| GitHub | Admins and collaborators of the repository; each environment's secrets and variables match `docs/ci-cd.md`; the scheduler's PAT (`/rotate-secret`) hasn't expired |
| MongoDB Atlas | Organization and project users, API keys and their IP access lists, the database users per service; the dev and sbx IP access lists hold only the current NAT IPs |
| Google Cloud | Who can edit the OAuth clients (sign-in) |
| The AI providers | Who has keys, and whether each key is still used |

**Record:** the date, what was found, what was removed or rotated.

---

## AWS Artifact

Yearly, or when an auditor asks: download AWS's SOC 2 Type II report and ISO 27001 certificate
from AWS Artifact in the prod account, and accept the GDPR data processing addendum there once.
Read the report's "Complementary User Entity Controls" and map each to a row of compliance.md 5; a control
without a row is a gap to add (compliance.md 4). **Record:** the reports with their dates, and the mapping.

---

## Personal data breach

GDPR Articles 33 and 34: a personal data breach is reported to the supervisory authority within
72 hours of becoming aware of it, unless it's unlikely to result in a risk to people, and the
people affected are told without undue delay when the risk to them is high. Every breach,
reported or not, goes in the breach register (Article 33(5)).

**Detection** comes from GuardDuty (in Security Hub), CloudTrail, the alarms (SNS ops email),
Cognito's Plus user activity logs and risk events (prod), the WAF logs, and reports from users
or providers. `/diagnose-incident` takes a symptom to its cause.

1. **Start the clock.** Write down when and how you became aware. The 72 hours run from then,
   not from when the breach happened.
2. **Contain**, with the existing tools: lock affected accounts (`users.lock`); rotate what
   leaked (`/rotate-secret`); pause AI generation (the kill switch, `/diagnose-incident`); block
   at the WAF; stop a compromised task (`/restart-environment`).
3. **Keep the evidence.** Don't delete logs, tasks or buckets involved; CloudTrail and the log
   groups keep what happened.
4. **Assess:** which locations and how many people; which data (email and sign-in only, or
   children's profiles and AI-generated profiles, which raise the risk); whether it was
   encrypted or already contained.
5. **Decide and notify.** The owner decides, and records why. Report to each authority whose
   people are affected, within 72 hours, even if the facts are still incomplete (Article 33(4)
   allows the rest later).

   | Location | Authority to tell | Confirm before the first invitation there |
   |---|---|---|
   | `eu` (EU) | The supervisory authority of the EU member state where the EU representative is (Article 27), and others whose residents are affected | Owner, with the representative |
   | `eu` (UK) | The ICO (UK GDPR) | Owner |
   | `eu` (Switzerland) | The FDPIC (revised FADP) | Owner |
   | `in` | The Data Protection Board of India (DPDP Act and its rules) | Owner, with the reviewer: its own deadlines |
   | `br` | The ANPD (LGPD) | Owner, with the reviewer: its own deadlines |
   | `us` | The states whose residents are affected (state breach laws), and the FTC where COPPA applies | Owner, with the reviewer |
   | `apac`, `me` | Each country's authority, where one applies | Owner, with the reviewer |

6. **Tell the people affected** when the risk to them is high (Article 34): what happened, what
   it means for them, what was done, what they should do (a new password, watching for
   phishing), and how to reach you. In each location's language and through the email they
   signed in with.
7. **Register it:** what happened, its effects, what was done (Article 33(5)), and the times of
   each step. Then fix the cause through the usual change path, and add what was learned here.

---

## Restriction and objection requests

GDPR Articles 18 (restriction) and 21 (objection): a user asks that their data stop being
processed. `users.lock` restricts the account: Cognito disables the user, every refresh token
is revoked, and the lock is recorded in `users` (4.10); the inactivity deletion leaves a locked
account alone (decision 11).

1. **Log the request:** when it came, from which email, what it asks. Answer within one month
   (Article 12(3)).
2. **Check it's them:** the request comes from the account's email, or ask for a reply from it.
3. **Find the account:** the location's pool, in the location's own region
   (`shared/routing.json`), holds `custom:uid`:
   ```bash
   POOL_REGION=$(jq -r --arg l "$LOCATION" '.regions | to_entries[] | select(.value.locations | index($l)) | .key' shared/routing.json)
   POOL=$(aws ssm get-parameter --region us-east-1 \
     --name "/$APP/$ENV/identity/$LOCATION/user_pool_id" --query Parameter.Value --output text)
   aws cognito-idp list-users --region "$POOL_REGION" --user-pool-id "$POOL" \
     --filter "email = \"$EMAIL\"" --query 'Users[].Attributes[?Name==`custom:uid`].Value'
   ```
4. **Act:**
   - **Restriction:** `python -m users.lock <location> <uid>` as a one-off task
     ([infra-operations.md](infra-operations.md), "Inviting users to an environment"). Lifting
     it is `users.unlock`, when the reason ends; tell the user before (Article 18(3)).
   - **Objection to the children's data:** that processing is on consent, so the user
     withdraws it themselves in Account settings, which purges the children's data and keeps
     the account (decision 12); point them to it. The apps have no separate withdrawal for AI
     generation: an objection to it is a restriction (lock), until the owner decides otherwise.
   - **Erasure instead**, if that's what they want: the user deletes the account in Account
     settings, or `python -m users.delete <location> <uid>`.
5. **Answer** with what was done, and record the answer's date.
