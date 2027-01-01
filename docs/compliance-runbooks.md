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
| [Audit evidence](#audit-evidence) | Before booking an audit (compliance.md 3.5) | The tool's connection and its evidence |
| [Pool recovery drill](#pool-recovery-drill) | Once in dev (phase 4b), then yearly and after a change to 6.6 | The drill record |
| [Access review](#access-review) | Quarterly | The review record |
| [AWS Artifact](#aws-artifact) | Yearly, or when an auditor asks | The downloaded reports |
| [Personal data breach](#personal-data-breach) | On any suspected breach | The breach register entry |
| [Restriction and objection requests](#restriction-and-objection-requests) | On a request | The request log entry |
| [Questions and complaints](#questions-and-complaints) | On each message to the grievance address | The complaints log entry |
| [AI output reports](#ai-output-reports) | Weekly in prod, from the first invitation | The week's review line |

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
| Cognito.3 (password policy) | stg and prod | Accepted deviation: 15+ characters with no character-class rules, as NIST SP 800-63B-4 advises (plan decision 9). The control's parameters can't be set through Terraform without AWS Organizations, so it's a rule |

**Cognito.5** (MFA on pools with password-only sign-in) isn't suppressed. The pools offer
passwords, passkeys and email codes, so they aren't password-only, and AWS says the control
doesn't apply to passwordless sign-in; whether optional MFA passes isn't documented. Check it in
the first stg review: if it fails, decide with compliance.md 17 (optional or required MFA)
whether to require MFA or add a rule with the reason.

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

## Audit evidence

AWS Audit Manager isn't used: it has taken no new accounts or regions since 2026-04-30
(compliance.md 6, C-14), so `compliance.tf` doesn't register it. The technical evidence is
Security Hub's findings and AWS Config's record, both in the evidence bucket and the consoles.
For SOC 2, ISO 27001 or GDPR evidence collected against each control, use a compliance tool
(Vanta or Drata, compliance.md C-134):

1. Before booking the audit (G4), choose the tool and connect it to the prod account with the
   read-only role it asks for, made in Terraform like any other role.
2. Upload these runbooks' records as the evidence for the controls that need a person's work:
   the reviews, the drills, the breach register and the request log. Most SOC 2 controls are
   of that kind.
3. A SOC 2 Type II period (compliance.md 8) starts only once evidence is being collected, so
   connect the tool 3 to 12 months before the audit.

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

## AI output reports

Weekly in prod (compliance.md C-22: Google Play asks that the reports are used in moderation).
A parent's Report on AI content (`shared/AiNotice` in both apps) keeps where it was shown
(the circle, the section, the growth area, the item) and why (offensive, harmful, inaccurate,
other); never the text, which was generated for that child and is the child's data.

1. List the week's reports, per location, on the children task ([infra-operations.md](infra-operations.md),
   "Inviting users to an environment", with `"children"` in place of `"users"`):
   `python -m children.ai_reports <location> --days 7`. It prints the counts by section and
   reason, then the newest 50 with their ids.
2. Read the counts first. A section or reason that rises week on week is the finding: one
   prompt (the circle's `app/prompts.py` or its module) is producing it.
3. For a `harmful` or `offensive` report, read that item in the circle's own collection by the
   report's ids, in Atlas, read-only. Change the prompt, the output checks
   (`common/generation/`) or the model, through a normal change; if it can't wait, the generation
   kill switch (`backend/common/generation/switch.py`, offered by `/diagnose-incident`) stops
   generation meanwhile.
4. Don't contact the parent from here: the reports hold no contact details on purpose.

**Record:** the date, the counts, what was read and what was changed (a commit), or "nothing
needed". Reports are deleted with the child (the 30-day purge, a consent withdrawal) and with
the account, so a record names only ids.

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
reported or not, goes in the breach register (Article 33(5)). Other countries set their own
clocks, some much shorter: the table in step 5 lists them ([compliance.md](compliance.md)
3.9, C-09). The shortest is India's CERT-In, at **6 hours**.

**Detection** comes from GuardDuty (in Security Hub), CloudTrail, the alarms (SNS ops email),
Cognito's Plus user activity logs and risk events (prod), the WAF logs, and reports from users
or providers. `/diagnose-incident` takes a symptom to its cause.

1. **Start the clock.** Write down when and how you became aware. Every deadline below runs
   from then, not from when the breach happened. If anyone in India may be affected, or the
   incident is of a kind CERT-In lists (a compromised system or account, a data leak, a
   ransomware or malware attack, an attack on a server, an application or the cloud), the
   CERT-In report is due **6 hours** from now: start it before anything else but containing.
2. **Contain**, with the existing tools: lock affected accounts (`users.lock`); rotate what
   leaked (`/rotate-secret`); pause AI generation (the kill switch, `/diagnose-incident`); block
   at the WAF; stop a compromised task (`/restart-environment`).
3. **Keep the evidence.** Don't delete logs, tasks or buckets involved; CloudTrail and the log
   groups keep what happened. CERT-In expects logs kept for 180 days and shared when it asks.
4. **Assess:** which locations and countries, and how many people; which data (email and
   sign-in only, or children's profiles and AI-generated profiles, which raise the risk);
   whether it was encrypted or already contained.
5. **Decide and notify.** The owner decides, and records why. Report to each authority whose
   people are affected, by its deadline, even if the facts are still incomplete (GDPR Article
   33(4) allows the rest later, and most others do too). Work down this table in deadline
   order, shortest first:

   | Deadline from awareness | Where | Who to tell | Notes |
   |---|---|---|---|
   | **6 hours** | India | CERT-In (`incident@cert-in.org.in`), for listed incidents | Its incident form; the rest can follow |
   | **48 hours** | Peru | The authority, and the people affected | |
   | **72 hours** | EU and EEA | The lead supervisory authority (where the EU representative is, Article 27), and others whose residents are affected | People too, without undue delay, when the risk is high |
   | **72 hours** | UK | The ICO | |
   | **72 hours** | India (from 2027-05-13) | The Data Protection Board: an intimation without delay, the detailed report within 72 hours | Each affected person without delay (DPDP Rule 7) |
   | **72 hours** | Uruguay; Turkey, Nigeria, Kenya, Georgia, Serbia, Jersey, Guernsey, the Isle of Man; Korea, Thailand, the Philippines; Saudi Arabia (SDAIA), Egypt (the PDPC) | The regulator | Egypt: the people within 3 days |
   | **72 hours** (3×24) | Indonesia | The authority, and the people affected | |
   | **3 working days** | Brazil | The ANPD, and the people affected | |
   | **3 calendar days** after deciding it's notifiable | Singapore | The PDPC | Decide within 30 days |
   | **5 days** | Ecuador | The SPDP; the people affected within 3 days | |
   | **15 working days** | Colombia | Through the RNBD | |
   | **30 days** to assess, then as soon as practicable | Australia | The OAIC, and the people affected | |
   | **Promptly**; the final report within 30 days (60 for a malicious attack) | Japan | The PPC | |
   | **As soon as possible** | Switzerland | The FDPIC | |
   | **As soon as feasible** | Canada | The OPC and the people affected, when there's a real risk of significant harm; Quebec's CAI | Keep each breach's record 2 years |
   | **As soon as reasonably possible** | South Africa | The Information Regulator, through its eServices portal | |
   | **Without unreasonable delay**, by state | US | Each state whose residents are affected (California: 30 days to residents, and the Attorney General within 15 days of that if over 500); the FTC within 60 days if the Health Breach Notification Rule applies (C-74); the FTC where COPPA applies | Owner, with the reviewer |

   Confirm each row with the reviewer before the first invitation in that market: the table is
   a summary, not legal advice, and the deadlines change.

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
     the account (decision 12); point them to it. An objection to AI generation is the same:
     the user withdraws the AI permission in Account settings ("Withdraw permission to use
     AI", C-05), which deletes nothing and stops every AI call until they allow it again.
   - **Erasure instead**, if that's what they want: the user deletes the account in Account
     settings, or `python -m users.delete <location> <uid>`.
5. **Answer** with what was done, and record the answer's date.

---

## Questions and complaints

Every message to the grievance address that Account settings shows ("Questions and
complaints", `frontend/src/lib/contact.ts`, C-35) is handled here: a question, a complaint
about how data is used, or a rights request. It covers the UK's complaints duty (the Data
(Use and Access) Act 2025, DPA 2018 s.164A: help people complain, for example electronically;
acknowledge within 30 days; deal with it without undue delay; tell them the outcome; C-53),
India's grievance redressal (DPDP Rules 9 and 14: the published contact, and an answer within
the published period, at most 90 days; C-35), and GDPR Art. 12(3) (one month). The apps
promise an answer within 30 days, which meets all three. In India someone must use this route
before going to the Board (DPDP Act s.13(3)); in the UK the ICO may turn down a complaint that
wasn't made here first.

1. **Log it** in the complaints log (a file per message in the evidence folder, as the request
   log): when it came, from which email, what it's about, and the date 30 days on. The log is
   personal data: keep it to what's needed, and delete entries three years after closing
   unless a regulator's case is open (a proposal: the owner sets the period, and the privacy
   notice states it).
2. **Acknowledge it within 3 working days** from the grievance address: received, the date by
   which you'll answer (at most the 30 days), and that they can complain to their data
   protection authority. This acknowledgment meets the UK's 30 days with room to spare.
3. **Sort it:**
   - **A rights request** (access, a copy, correction, deletion, restriction, objection, a
     withdrawal): follow its own path. Most are in Account settings (the export, the profile,
     the email change, deletion, the two withdrawals); restriction and objection are
     [their runbook](#restriction-and-objection-requests). Check it's them first: the message
     comes from the account's email, or ask for a reply from it.
   - **A complaint about the AI's output**: as an [AI output report](#ai-output-reports).
   - **A suspected breach** (someone saw another person's data, an account taken over): the
     [breach runbook](#personal-data-breach), whose clocks are much shorter. Start it now.
   - **A complaint about how data is used** (what's collected, who gets it, how long it's
     kept): look into it, with the privacy notice (C-06) and the register (C-08) as the
     reference.
4. **Answer within the 30 days**, in the language they wrote in where the location's apps
   offer it: what was looked at, what was found, what was done or why nothing was, and how to
   complain to their authority if they're not satisfied (the ICO in the UK, the Data
   Protection Board in India, the lead supervisory authority in the EU, as in the breach
   runbook's table). If it truly can't be done in 30 days, tell them why and when, before the
   30 days end; India's 90 days are the outer limit.
5. **Close the entry**: the dates of the acknowledgment and the answer, and the outcome. A
   complaint that shows a fault gets fixed through the usual change path, and the fix is
   noted. Once a year, read the log for patterns (the access review is a good time).

None of this is legal advice: the reviewer confirms each market's complaint rules before the
first invitation there.
