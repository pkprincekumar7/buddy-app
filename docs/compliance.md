# Compliance status

**As of 2026-12-30.** Every claim was checked against current sources that day; each row says
how well it could be confirmed (below). This page holds everything
about compliance for Superpower (the `buddy-app` repository): the laws in each market, the
security standards, the certifications, the AI providers' and app stores' own rules, and the
evidence. It says what is done, what isn't, and what to do next, in the clearance checklist in
[section 3](#3-the-clearance-checklist).

How things are built (the user pools, the token checks, the deletion and export code) is in
[cognito-auth-plan.md](cognito-auth-plan.md). Where each kind of personal data is stored is in
[data-residency.md](data-residency.md). The operator's procedures and the records they leave
are in [compliance-runbooks.md](compliance-runbooks.md).

**What "cleared" means here.** No document can give a clean chit on its own: regulators and courts
decide that. The route this page gives is:

1. every item in section 3 is done, with its record kept;
2. a qualified lawyer in each market signs off that market's rows (the 📋 items) before the first
   invitation there;
3. the watch list in [3.8](#38-watch-list-re-check-every-quarter) is re-checked each quarter, since
   several of these laws changed in 2025 and 2026 and more changes are already scheduled.

A market whose rows aren't all done and signed off doesn't get invitations. **None of this is
legal advice.**

**How it was checked.** On 2026-12-30, each claim was checked against the regulator's or
legislature's own text where it could be reached, and against law-firm summaries otherwise. Each
row says which:

- **✓P** checked against a primary source (the law, the regulator, the vendor's own page)
- **✓S** checked against secondary sources only (law firms, trackers): confirm with the lawyer
- **?** couldn't be confirmed: the lawyer decides

Status legend:

- ✅ done in code or configuration (built; applied only where it says so)
- 🔧 a code or configuration change in this repository
- 📋 the owner's step: a policy, a contract, a filing or a legal review
- 🔴 a blocker: it stops a launch or a market until it's settled
- ⏸ deferred by the owner
- ⬜ not started

---

## Contents

1. [Where things stand](#1-where-things-stand)
2. [The gates](#2-the-gates)
3. [The clearance checklist](#3-the-clearance-checklist)
4. [What AWS covers](#4-what-aws-covers)
5. [What Superpower owns](#5-what-superpower-owns)
6. [Proving it continuously](#6-proving-it-continuously)
7. [Security standards the design follows](#7-security-standards-the-design-follows)
8. [Your own audit: SOC 2 and ISO 27001](#8-your-own-audit-soc-2-and-iso-27001)
9. [Data residency and transfers](#9-data-residency-and-transfers)
10. [GDPR (EU and EEA)](#10-gdpr-eu-and-eea)
11. [The other laws, by location](#11-the-other-laws-by-location)
12. [App stores](#12-app-stores)
13. [The AI providers' own terms](#13-the-ai-providers-own-terms)
14. [Countries not to open yet](#14-countries-not-to-open-yet)
15. [What doesn't apply](#15-what-doesnt-apply)
16. [Accepted risks and deferred findings](#16-accepted-risks-and-deferred-findings)
17. [Open decisions](#17-open-decisions)
18. [Sources](#18-sources)

---

## 1. Where things stand

**Superpower isn't cleared in any market yet.** No environment has real users. The new sign-in
(Amazon Cognito) is built on `feature/amazon-cognito-auth` and applied nowhere, so none of the
controls below runs yet. No lawyer or auditor has reviewed it, and none of the legal steps is
done.

| Area | Status |
|---|---|
| Sign-in security (OAuth, NIST, OWASP) | ✅ Built to the standards in [section 7](#7-security-standards-the-design-follows). Not applied |
| GDPR: what code can do (rights, consent record, retention, security) | ✅ Built ([section 10](#10-gdpr-eu-and-eea)). Not applied |
| Parental consent | 🔴 The first-run checkbox isn't enough where a law asks for *verifiable* consent: India, the US (COPPA), the UAE, Korea, Vietnam and others (C-01) |
| Children's tracking and profiling | 🔴 India bans behavioural monitoring of children outright; Brazil, the UK, Australia and others restrict it. Child view and the AI profiles need a legal assessment, maybe a redesign (C-02) |
| The AI providers' terms | 🔴 OpenAI requires zero data retention before any under-13 data; Anthropic has rules for services used by minors: the owner's account settings and agreements (C-04). ✅ Gemini can't be used: its API terms forbid services likely to be accessed by under-18s, so the app's only providers, in every environment, are OpenAI and Anthropic, whose terms allow such services on the conditions above; OpenAI's calls send `store=False` (built, not applied; [section 13](#13-the-ai-providers-own-terms)) |
| App stores | ✅ Apple's explicit permission before personal data goes to third-party AI: the first-run step's AI screen (C-05), and Google Play's report button on AI content (C-22); built, not applied. 📋 The privacy labels, the Data safety form and the audience (C-21), the deletion link; 🔧 the age signals (C-76) ([section 12](#12-app-stores)) |
| Evidence tooling | ✅ Audit Manager removed (it takes no new accounts since 2026-04-30) and Security Hub's Cognito.3 suppressed with its reason (C-14, C-15); built, not applied. 📋 A compliance tool before an audit (C-134) ([section 6](#6-proving-it-continuously)) |
| India's CERT-In rules | 🔴 6-hour incident reporting and a Point of Contact apply now (C-30). ✅ prod keeps its logs 365 days (C-30d; built, not applied), but the WAF and CloudFront logs are in us-east-1 ([11.1](#111-in-india)) |
| Legal steps everywhere (notices, records, DPIA, agreements, registrations, representatives) | 📋 Not started |
| Runbooks (breach, requests, complaints, AI output reports, access review, recovery drill) | ✅ Written ([compliance-runbooks.md](compliance-runbooks.md)), the breach runbook with the clocks in [3.9](#39-breach-clocks) (C-09), and the complaints one (C-53) |
| AWS's certifications | ✅ Inherited for what AWS runs only ([section 4](#4-what-aws-covers)) |
| Superpower's own SOC 2 or ISO 27001 | ⬜ Needs an independent audit; three deferred findings come first ([section 8](#8-your-own-audit-soc-2-and-iso-27001)) |
| Countries that can't open as designed | 🔴 Kazakhstan and Turkmenistan require data stored in-country; others need a permit first ([section 14](#14-countries-not-to-open-yet)) |

---

## 2. The gates

| Gate | When | What it means |
|---|---|---|
| **G0: design decisions** | Before building further on child view and the AI features | The blockers whose answer may change the product: parental consent method, children's tracking and profiling, health data, the AI providers |
| **G1: before any real user** | Before the first invitation in prod (phase 4a, decision 6 in the plan), and the first store release | Everything that applies everywhere |
| **G2: before a market opens** | Before the first prod invitation in a location, or a country inside it | That market's own rows ([3.4](#34-before-a-market-opens-g2)). A market can open alone: for example India first |
| **G3: after launch, on a schedule** | From the first invitation | The recurring runbooks and the quarterly watch list |
| **G4: before an audit** | Before booking SOC 2 or ISO 27001 | The deferred findings and 3–12 months of records |
| **G5: per-location storage** | When phase 5's clusters are made and stg and prod leave `served_from` | The transfer position changes ([section 9](#9-data-residency-and-transfers)) |

---

## 3. The clearance checklist

Work down these lists. Each item's record goes where
[compliance-runbooks.md](compliance-runbooks.md) says (a folder per year, a file per record,
outside the app's databases). A step done without its record counts as not done.

### 3.1 Before any real user (G1)

The design decisions first (G0: C-01 to C-05), then everything that applies whichever market opens.

| ID | Item | Status | Record | Detail |
|---|---|---|---|---|
| C-01 | **Parental consent method.** Choose a verifiable method for the parent, replacing or adding to the first-run checkbox: COPPA's approved methods (a card transaction, a signed form, a call or video call, a government ID check, knowledge-based questions, a photo ID matched to a face); India's Rule 10 (identity and age details already held, or a DigiLocker-style token); the UAE's documented consent. One method that meets COPPA and DPDP covers most markets | 🔴 📋 🔧 | The decision, its reasoning, and the method built | [11.1](#111-in-india), [11.3](#113-us-the-united-states-canada-mexico-and-the-caribbean), [11.6](#116-me-the-middle-east) |
| C-02 | **Children's tracking and profiling.** A written assessment of child view (moods, notes, game times and scores) and the AI personality and growth profiles against India's ban on tracking and behavioural monitoring of children (DPDP s.9(3); no exemption fits) and its "no harm to a child's well-being" rule (s.9(2)); Brazil's ECA Digital; the UK Children's code; the EU AI Act's ban on exploiting age-related vulnerability (Art. 5(1)(b)). Redesign what fails | 🔴 📋 | The assessment | [11.1](#111-in-india), [11.4](#114-br-brazil-and-south-america), [10](#10-gdpr-eu-and-eea) |
| C-03 | **Health data.** Decide whether child-view moods and notes, and growth answers, are health data (the CJEU reads "health" broadly). If yes: explicit consent (GDPR Art. 9(2)(a)), sensitive-data rules in most markets, a DPO decision, and the US Health Breach Notification Rule check | 🔴 📋 | The decision | [10](#10-gdpr-eu-and-eea), [11.3](#113-us-the-united-states-canada-mexico-and-the-caribbean) |
| C-04 | **The AI providers.** Settle each provider for children's data: Gemini (its terms forbid services likely to be accessed by under-18s: drop it for children's data, or get a Google Cloud agreement that allows it); OpenAI (zero data retention approved for every endpoint used, Whisper included); Anthropic (its rules for services used by minors; zero data retention by arrangement). Paid tiers only. No training on the data, in writing. 🔧 Built: the app's only providers are OpenAI and Anthropic, in every environment, local included, because Gemini's terms rule out a service used by children while theirs allow it on conditions (`backend/common/generation/llm.py`; the backend workflow needs an OpenAI or Anthropic key, and there is no Gemini key, variable or SDK anywhere). OpenAI's calls send `store=False`. 📋 Left for the owner: zero data retention, an account setting with OpenAI (approval per endpoint, Whisper included) and with Anthropic (by arrangement); the paid tiers; no training, in writing | 🔴 📋; 🔧 ✅ built, not applied | The agreements and approvals | [13](#13-the-ai-providers-own-terms) |
| C-05 | **Apple's AI consent.** An in-app screen, before the first AI call, that names the AI providers (OpenAI and Anthropic, the app's only providers: C-04), says what's sent (children's data and voice included), records the parent's explicit permission and lets them withdraw it (App Review Guideline 5.1.2(i)). Built 2026-12-31 in both apps: a consent of its own, `ai_processing` (version 2026-12-31), asked on the first-run step's second screen, with no tick box (the "Allow and continue" button is the permission); the providers and what they get are one list (`frontend/src/lib/aiProcessing.ts`, copied to the mobile app). The `onboarded` gate enforces it: no service answers before it. Withdrawn from Account settings (`DELETE /users/me/consents/ai_processing`), which deletes nothing and brings the first-run step back. 📋 For the lawyer: the permission is a condition of using the app; GDPR Art. 7(4) and COPPA may prefer it optional | ✅ Built, not applied; 📋 the lawyer's view | The screen, shipped | [12](#12-app-stores) |
| C-06 | Privacy notice: a standalone notice listing each kind of data, each purpose, the legal basis, each processor and region (the AI providers by name), the retention periods (24 months for inactive accounts, the Atlas backup period, each log), the rights and how to use them, how to complain to each regulator, the contact person. Plus a short notice at collection, a children's version where a market asks for one, and each market's language | 📋 ⬜ | The published notice, versioned | [10](#10-gdpr-eu-and-eea), [11](#11-the-other-laws-by-location) |
| C-07 | Lawful basis per purpose: contract for the account, consent for children's data and AI generation (explicit if health data), legitimate interests for security logs | 📋 ⬜ | A table in the records of processing | [10](#10-gdpr-eu-and-eea) |
| C-08 | Records of processing: a row per purpose and processor (Cognito, SES and WAF per region, Google sign-in, each AI provider, MongoDB Atlas), and the breach register and request log | 📋 ⬜ | The register | [10](#10-gdpr-eu-and-eea) (Art. 30) |
| C-09 | **Breach runbook clocks.** Add to [compliance-runbooks.md](compliance-runbooks.md) the clocks in [3.9](#39-breach-clocks), CERT-In's 6 hours first. ✅ Done 2026-12-31: step 5's table, shortest deadline first; 📋 the reviewer confirms each row before that market opens | ✅ Written; 📋 the reviewer | The updated runbook | [3.9](#39-breach-clocks) |
| C-10 | DPIA, **required** (not just advisable): children, innovative technology and profiling meet the EDPB's criteria. Use the EDPB's 2026 template; it also serves Brazil's RIPD, Australia's PIA, Colorado's assessment and Singapore's expectations. Include the accepted risks in [section 16](#16-accepted-risks-and-deferred-findings) | 📋 ⬜ | The signed DPIA | [10](#10-gdpr-eu-and-eea) |
| C-11 | Processor agreements: AWS's data processing addendum (from AWS Artifact), MongoDB Atlas's, Google's for sign-in, and the AI providers' (C-04). Each with security clauses (India's Rule 6) and no-training assurances (COPPA §312.8) | 📋 ⬜ | The signed agreements | [9](#9-data-residency-and-transfers) |
| C-12 | Retention policy in writing: each kind of data, why it's kept, when it's deleted, published in the notice (COPPA §312.10). Check it against India's 1-year minimum for logs and processing records (Rule 8(3)) and CERT-In's 180 days | 📋 ⬜ | The policy | [11.1](#111-in-india), [11.3](#113-us-the-united-states-canada-mexico-and-the-caribbean) |
| C-13 | Written information security programme: a named coordinator, a yearly risk assessment, safeguards tested, a yearly review (COPPA §312.8; also India's Rule 6) | 📋 ⬜ | The programme | [11.3](#113-us-the-united-states-canada-mexico-and-the-caribbean) |
| C-14 | **Replace Audit Manager.** It can't be set up in new accounts since 2026-04-30. Done 2026-12-31: `aws_auditmanager_account_registration` and `enable_audit_manager` removed from `infra-live-identity/terraform/compliance.tf`, with their tests and docs; the runbook is now "Audit evidence". AWS Config conformance packs stay optional; Vanta or Drata for SOC 2, ISO 27001 and GDPR evidence is C-134 | ✅ Built, not applied | The change | [6](#6-proving-it-continuously) |
| C-15 | **Security Hub Cognito.3 and Cognito.5.** Cognito.3 fails the 15-character, no-class password policy (NIST's advice) under its default parameters. Done 2026-12-31: the `cognito_3` automation rule in `compliance.tf` suppresses it in stg and prod as an accepted deviation (the provider can set control parameters only through AWS Organizations). Cognito.5 isn't suppressed: the pools aren't password-only (passkeys and email codes too), so check it in the first stg review | ✅ Cognito.3 built, not applied; ⬜ Cognito.5 at the first stg review | The change; the review record | [6](#6-proving-it-continuously) |
| C-16 | Prod threat protection in audit-only mode at the first invitation; note the date | ⬜ | The date | [6](#6-proving-it-continuously) |
| C-17 | SES out of the sandbox in every stg and prod region | ⬜ | AWS's confirmation | Plan section 9, phase 4a |
| C-18 | AWS Artifact: download the SOC 2 report and the data processing addendum; map the SOC 2 report's "Complementary User Entity Controls" to [section 5](#5-what-superpower-owns) | 📋 ⬜ | The reports and the mapping | [4](#4-what-aws-covers) |
| C-19 | First access review | ⬜ | The review record | [compliance-runbooks.md](compliance-runbooks.md) |
| C-20 | Pool recovery drill in dev (phase 4b) | ⬜ | The drill record | [compliance-runbooks.md](compliance-runbooks.md) |
| C-21 | App store declarations: Apple's App Privacy details and Google Play's Data safety form, each naming the AI providers; Play's account-deletion web link; the store category and target audience (outside Apple's Kids category, unless decided otherwise) | 📋 ⬜ | The submitted forms | [12](#12-app-stores) |
| C-22 | Google Play's AI-generated content rule: a way in the app to report or flag offensive AI output, and those reports used in moderation. Built 2026-12-31: Report on every piece of AI content, in both apps, sends `POST /children/{id}/ai-reports` (where it was shown and a reason, never the text; `ai_reports`, deleted with the child and the account, in the export); `python -m children.ai_reports <location>` lists them for the weekly review ([compliance-runbooks.md](compliance-runbooks.md), "AI output reports") | ✅ Built, not applied; 📋 the weekly review | The feature, and the reviews' records | [12](#12-app-stores) |
| C-23 | AI transparency: tell users, where they meet AI output, that it's AI-generated (EU AI Act Art. 50 from 2026-08-02; Anthropic's minors rules; Brazil's ECA Digital). Built 2026-12-31: "Made by AI. It can be wrong." on each of the nine places AI content shows, in both apps (`shared/AiNotice`), and on the AI permission screen (C-05). 📋 The lawyer checks the wording, and whether Art. 50's marking duty asks for more than a label | ✅ Built, not applied; 📋 the wording checked | The wording, shipped | [10](#10-gdpr-eu-and-eea), [13](#13-the-ai-providers-own-terms) |
| C-24 | Device storage: list each browser `localStorage` key and why it's needed; anything not strictly necessary (UI preferences can be borderline) needs consent under the ePrivacy rules. ✅ Done 2026-12-31: [10.1](#101-device-storage-c-24) lists every cookie and key in both apps; each is strictly necessary, so no consent step was needed. 📋 The lawyer confirms, chiefly the passkey prompt's | ✅ Listed; 📋 the lawyer | The list | [10](#10-gdpr-eu-and-eea) |
| C-25 | Decide the DMARC policies (proposed: `none` in dev and sbx, `quarantine` in stg and prod) | 📋 ⬜ | The decision | [17](#17-open-decisions) |
| C-26 | A qualified lawyer reviews C-01 to C-13 and [data-residency.md](data-residency.md) | 📋 ⬜ | Their sign-off | — |

### 3.2 Code and configuration changes found by the check

The 🔧 items, collected for planning. C-14, C-15, C-30d, C-05, C-22, C-23, C-04 (its code part) and C-35 are built (not applied); the rest aren't made yet.

| ID | Change | Where | For |
|---|---|---|---|
| C-14 | ✅ Built: the Audit Manager registration removed; Config conformance packs stay optional | `infra-live-identity/terraform/compliance.tf`, its variable and tests, `infra-live-identity/CLAUDE.md`, the runbook in [compliance-runbooks.md](compliance-runbooks.md), and the plan's rows, phase 4b and cost section | AWS's availability change |
| C-15 | ✅ Built: Cognito.3's automation rule. Cognito.5 at the first stg review | `infra-live-identity/terraform/compliance.tf` | Security Hub |
| C-30d | ✅ Built: prod keeps its logs 365 days (180 for CERT-In, a year for DPDP's Rule 6): the backend's and edge's `log_retention_days`, and the edge's `waf_log_retention_days` and `cloudfront_log_retention_days`. stg stays at 30 days: no real users. 📋 By hand: the regional logging bucket (ALB access and VPC flow logs, made by hand) keeps a year or more; CloudTrail logs don't expire | `infra-live-backend`, `infra-live-edge` tfvars | CERT-In, DPDP |
| C-05 | ✅ Built: the AI permission, its own consent (`ai_processing`) on the first-run step's second screen; withdrawn in Account settings | `frontend/`, `frontend-app/` (`FirstRun`, `account/DataSection`, `lib/aiProcessing.ts`), `backend/users/app/` (`store.py`, `consents.py`, `withdrawal.py`, `main.py`) | Apple 5.1.2(i), COPPA |
| C-01 | The parental verification step | `frontend/`, `frontend-app/`, `users` | COPPA, DPDP, UAE |
| C-22 | ✅ Built: Report on AI content; `POST /children/{id}/ai-reports`, the `ai_reports` collection and `children.ai_reports` | `frontend/src/components/shared/AiNotice.tsx` and `frontend-app/src/components/shared/AiNotice.tsx`, `backend/children/app/reports.py`, `backend/children/ai_reports.py` | Google Play |
| C-23 | ✅ Built: "Made by AI. It can be wrong." at each AI-output place | both apps (`shared/AiNotice`) | EU AI Act, Anthropic, Brazil |
| C-76 | Age signals: Apple's Declared Age Range API and Google Play's Age Signals API | `frontend-app/` | US state app store laws, Brazil |
| C-04 | ✅ Built: OpenAI and Anthropic only (Gemini's terms forbid services used by under-18s); `store=False` on OpenAI's calls. Zero data retention stays an account setting | `backend/common/generation/llm.py`, `.github/workflows/terraform-live-backend.yml` | The providers' terms |
| C-35 | ✅ Built: "Questions and complaints" in Account settings, the contact and a 30-day answer period; 📋 the owner fills in the real address | `frontend/src/lib/contact.ts` (copied to `frontend-app/src/lib/contact.ts`), `account/ContactSection` in both apps | India |

### 3.3 Records the runbooks keep (G3)

| ID | Item | When | Detail |
|---|---|---|---|
| C-90 | Security Hub findings review | Weekly in prod; in stg before each promote | [compliance-runbooks.md](compliance-runbooks.md) |
| C-91 | Threat protection to full-function mode (Cognito.1) | prod, two weeks after the first invitation | [6](#6-proving-it-continuously) |
| C-92 | Access review | Quarterly | [compliance-runbooks.md](compliance-runbooks.md) |
| C-93 | AWS Artifact reports | Yearly, or when an auditor asks | [4](#4-what-aws-covers) |
| C-94 | Pool recovery drill | Yearly, and after a change to the recovery (plan 6.6) | [compliance-runbooks.md](compliance-runbooks.md) |
| C-95 | The yearly security risk assessment and programme review (C-13) | Yearly | [11.3](#113-us-the-united-states-canada-mexico-and-the-caribbean) |
| C-96 | Breaches, rights requests, restriction and objection, questions and complaints | When they happen; complaints acknowledged within 3 working days and answered within 30; India's grievance period at most 90 days, GDPR one month | [compliance-runbooks.md](compliance-runbooks.md) |
| C-97 | Registrations and fees renewed (the ICO fee yearly, Ghana every 2 years, and the others in 3.4) | As each requires | [3.4](#34-before-a-market-opens-g2) |
| C-98 | This page and [data-residency.md](data-residency.md) reviewed | Yearly, and when a service, processor or market is added | — |
| C-99 | The watch list | Quarterly | [3.8](#38-watch-list-re-check-every-quarter) |

### 3.4 Before a market opens (G2)

One table per location. Do the market's rows, then have its lawyer sign them off.

**`in`: India** ([11.1](#111-in-india))

| ID | Item | Due | Status |
|---|---|---|---|
| C-30 | CERT-In: name a Point of Contact to CERT-In; report listed incidents (data breaches and leaks, unauthorised access, attacks on cloud and AI systems among them) to `incident@cert-in.org.in` within 6 hours; keep logs of all systems for a rolling 180 days in India (C-30d); sync clocks to a traceable time source. ✅ The clocks: nothing here runs its own clock. The ECS tasks (Fargate), the Lambda functions, CloudWatch, CloudFront, WAF, Cognito and ElastiCache take their time from the Amazon Time Sync Service, which AWS keeps on satellite-linked atomic clocks; Atlas is MongoDB's to keep in time. The services log in UTC to the millisecond (`backend/common/logging.py`), so incidents line up across logs. 📋 The reviewer confirms this meets CERT-In's rule (its FAQ allows an accurate source other than NIC's or NPL's for infrastructure outside India); the Point of Contact and the 6-hour reports are the owner's (the breach runbook's step 1) | Now: before the first Indian user | 🔴 📋; ✅ the clocks |
| C-31 | Until 2027-05-13, the IT Act s.43A and the SPDI Rules 2011: a published privacy policy, reasonable security practices (ISO 27001-aligned), consent for sensitive data | Now | 📋 ⬜ |
| C-32 | DPDP Rule 10: verifiable consent from a parent for anyone under 18 (C-01) | 2027-05-13 | 🔴 ⬜ |
| C-33 | DPDP s.9(2) and 9(3): no harm to children's well-being; no tracking, behavioural monitoring or targeted advertising of children (C-02) | 2027-05-13; assess before launch | 🔴 ⬜ |
| C-34 | Rule 3 notice (standalone, itemised data, specific purposes, links to withdraw consent, use rights and complain to the Board), sent to existing Indian users when the Act takes effect (s.5(2)); withdrawal as easy as consent | 2027-05-13 | 📋 ⬜ |
| C-35 | Rule 9: publish a contact person in the app and on the website; Rule 14: publish a grievance response period of at most 90 days. 🔧 Built 2026-12-31: Account settings' "Questions and complaints" in both apps names the Grievance Officer's address and a 30-day answer period (GDPR's month, inside India's 90). 📋 Left: the real address in `frontend/src/lib/contact.ts` and its mobile copy (now `grievance@example.com`, which reaches no one), the same on the website and in the privacy notice (C-06); the request runbooks' one month matches it | 2027-05-13 | 🔧 ✅ built, not applied; 📋 the address |
| C-36 | Rule 6 security safeguards, with logs kept 1 year and security clauses in every processor contract (the AI providers included); Rule 8(3): keep processing records and logs at least 1 year | 2027-05-13 | 🔧 📋 ⬜ |
| C-37 | Rule 7 breach notice: each affected person without delay; the Board without delay, and a detailed report within 72 hours | 2027-05-13 (C-09) | ✅ In the breach runbook |
| C-38 | Check whether the government names Superpower a Significant Data Fiduciary (annual DPIA and audit, algorithmic due diligence, an India-based DPO) | Watch | ⬜ |

**`eu`: the EU and EEA** ([10](#10-gdpr-eu-and-eea))

| ID | Item | Status |
|---|---|---|
| C-40 | EU representative (Art. 27), in a member state where users are | 📋 ⬜ |
| C-41 | The transfer position, written: app data collected straight from users by a controller outside the EU is likely not a "transfer" (EDPB Guidelines 05/2021), so the GDPR applies in full but SCCs aren't the tool for it; assess India's risks in the DPIA (Art. 32, 35). SCCs (Module 4) for the EU-region processors (Cognito, SES) returning data to the controller, and DPF certification or SCCs for each US AI provider. Lawyer to confirm | 📋 ⬜ |
| C-42 | Digital consent age per member state (13 to 16, [10](#10-gdpr-eu-and-eea)) reflected in the consent step | 📋 🔧 ⬜ |
| C-43 | DPO: a reasoned decision (Art. 37), given children's profiling and, if C-03 says so, health data | 📋 ⬜ |
| C-44 | EU AI Act: record the role (likely the provider of an AI system built on general-purpose models), that it's not high-risk and why, the Art. 5 check (C-02), the Art. 50 transparency (C-23), and AI literacy for staff (Art. 4) | 📋 ⬜ |
| C-45 | Digital Services Act: record whether private per-account storage makes Superpower a "hosting service" (if so: points of contact, an EU legal representative, terms, notice-and-action) | 📋 ⬜ |
| C-46 | Profiling transparency in the notice: meaningful information about how the AI profiles are made (Art. 13(2)(f)), and that they decide nothing about the child (Art. 22, recital 71) | 📋 ⬜ |
| C-47 | Decide whether to wait for per-location storage (G5) before opening `eu` | 📋 ⬜ |

**`eu`: the UK** ([11.2](#112-eu-the-uk-switzerland-and-the-rest-of-the-location))

| ID | Item | Status |
|---|---|---|
| C-50 | UK representative (UK GDPR Art. 27) | 📋 ⬜ |
| C-51 | ICO data protection fee (tier 1 £52, tier 2 £78, tier 3 £3,763; confirm the tier and that a non-UK controller pays), renewed yearly | 📋 ⬜ |
| C-52 | Children's code: a review against its 15 standards; the Data (Use and Access) Act's "children's higher protection matters" in privacy by design | 📋 ⬜ |
| C-53 | A complaints procedure for data protection complaints (Data (Use and Access) Act, in force). ✅ Done 2026-12-31: the complaints route is Account settings' "Questions and complaints" (C-35), and the [Questions and complaints](compliance-runbooks.md#questions-and-complaints) runbook acknowledges within 3 working days and answers within 30. 📋 The reviewer confirms, and the real grievance address (C-35) | ✅ Built, not applied; 📋 the reviewer |
| C-54 | The transfer position as in C-41, with the UK's tools (the IDTA or the UK Addendum) where needed | 📋 ⬜ |
| C-55 | Online Safety Act: record that it doesn't apply (no user-to-user content, no search), using Ofcom's checker | 📋 ⬜ |

**`eu`: Switzerland** ([11.2](#112-eu-the-uk-switzerland-and-the-rest-of-the-location))

| ID | Item | Status |
|---|---|---|
| C-56 | Swiss representative: needed only if all four of Art. 14 FADP's conditions hold (offering to people in Switzerland, large scale, regular, high risk); record the decision | 📋 ⬜ |
| C-57 | Records of processing (FADP Art. 12), DPIA (Art. 22), breach notice to the FDPIC as soon as possible | 📋 ⬜ |
| C-58 | Transfers: India isn't on the Swiss adequacy list; EU SCCs with the Swiss changes; the Swiss–US DPF for US providers | 📋 ⬜ |

**`eu`: the rest of the location** ([11.2](#112-eu-the-uk-switzerland-and-the-rest-of-the-location), [14](#14-countries-not-to-open-yet))

| ID | Item | Status |
|---|---|---|
| C-60 | Don't open Kazakhstan or Turkmenistan (data stored in-country). Hold Uzbekistan (until India's transfer status is known), Rwanda (until NCSA permits storage abroad), Morocco, Tunisia and Algeria (until the regulator authorises the transfer) | 🔴 |
| C-61 | Turkey: register in VERBIS; Turkish standard contracts with each processor, each notified to the KVKK Authority within 5 business days; 72-hour breach notice | 📋 ⬜ |
| C-62 | South Africa: register the Information Officer; children (under 18) only with a competent person's consent; breach reports through the Information Regulator's eServices portal; a s.72 transfer basis | 📋 ⬜ |
| C-63 | Nigeria (registration if a "major importance" threshold is met; 72 hours), Kenya (registration thresholds; the ODPC's children's guidance; 72 hours), Ghana (registration before any processing, renewed every 2 years) | 📋 ⬜ |
| C-64 | Jersey, Guernsey and the Isle of Man: register and pay each fee; 72 hours | 📋 ⬜ |
| C-65 | Any other country in the location: a local review before opening it ([11.2](#112-eu-the-uk-switzerland-and-the-rest-of-the-location)) | 📋 ⬜ |

**`us`: the United States, Canada, Mexico, the Caribbean** ([11.3](#113-us-the-united-states-canada-mexico-and-the-caribbean))

| ID | Item | Status |
|---|---|---|
| C-70 | COPPA (amended rule; compliance date 2026-04-22, so in force): decide whether child view makes the app directed to children or mixed audience, or gives actual knowledge of under-13s; verifiable parental consent (C-01) | 🔴 📋 ⬜ |
| C-71 | COPPA notices: an online notice and a direct notice to the parent, naming the AI providers (or their categories), the purposes and the retention policy (§312.4, §312.10) | 📋 ⬜ |
| C-72 | COPPA third parties: the AI and voice providers kept to "support for internal operations" (no training, no other use, written assurances), or separate consent for the disclosure (§312.5(a)(2)) | 📋 ⬜ |
| C-73 | COPPA voice: transcripts stored as notes fall outside the audio exception, so consent covers them | 📋 ⬜ |
| C-74 | Health Breach Notification Rule: decide whether mood logs make Superpower a personal health record vendor; if so, 60 days to the FTC and the people affected | 📋 ⬜ |
| C-75 | State minors' laws with no size threshold: Colorado (a data protection assessment for minors' data), Connecticut (no engagement-extending design for minors), New York's Child Data Protection Act, Maryland's Kids Code, California's Age-Appropriate Design Code (partly in force). Review child view's games for engagement features | 📋 ⬜ |
| C-76 | App store age laws (Texas enforceable, Utah and Louisiana to follow): age ratings, and Apple's and Google's age and consent signals used as the laws allow | 🔧 📋 ⬜ |
| C-77 | State breach clocks in C-09 (California: 30 days to residents; the Attorney General within 15 days of that if over 500) | ✅ In the breach runbook |
| C-78 | Canada (PIPEDA; Bill C-36 pending): a breach record kept 2 years; reports to the OPC when there's a real risk of significant harm | 📋 ⬜ |
| C-79 | Quebec (Law 25): a published person in charge, a parent's consent under 14, the most private settings by default, telling users about profiling, a privacy impact assessment and a written agreement before data leaves Quebec, confidentiality incidents to the CAI | 📋 ⬜ |
| C-80 | Mexico (new law, 2025): a full and a simplified Spanish notice, consent for any new purpose, the right to object to automated decisions, a transfer acceptance clause | 📋 ⬜ |
| C-81 | The Caribbean and Central America: a local review per country before opening it | 📋 ⬜ |
| C-82 | Optional: an FTC-approved COPPA Safe Harbor programme | 📋 ⬜ |

**`br`: Brazil and South America** ([11.4](#114-br-brazil-and-south-america))

| ID | Item | Status |
|---|---|---|
| C-85 | ECA Digital (Law 15.211/2025; in force 2026-03-17; ANPD enforcement from January 2027): the most protective settings by default, parental supervision tools for child view, under-16 use linked to the parent's account, periodic review of the AI tools and a way to switch them off, no profiling for advertising, an impact report, whether a self-declared adult checkbox is enough, a legal representative in Brazil | 🔴 📋 🔧 ⬜ |
| C-86 | LGPD: consent from a parent for children under 12 (Art. 14), best interest documented; a DPO (encarregado), since children's data makes it high-risk processing; a RIPD (the DPIA) | 📋 ⬜ |
| C-87 | ANPD standard contractual clauses with each processor and recipient (AWS in India and the US, each AI provider) | 📋 ⬜ |
| C-88 | Breach notice to the ANPD and the people affected within 3 working days; every incident logged 5 years | ⬜ |
| C-89 | Chile (the old law until Law 21.719 starts on 2027-10-15), Colombia (registration above an asset threshold; 15 working days for breaches), Peru (48 hours; a data officer), Uruguay (72 hours), Ecuador (5 days), Argentina (consent or model clauses for transfers): a local review per country | 📋 ⬜ |

**`apac`: Asia-Pacific** ([11.5](#115-apac-asia-pacific))

| ID | Item | Status |
|---|---|---|
| C-100 | Australia: the Children's Online Privacy Code (registered 2026-12-10, starts 2027-12-10: under-18s are children, a parent consents under 15, a PIA and a public PIA register, consent refreshed every 12 months, a child-friendly policy); a ruling on the small-business exemption; the 30-day breach assessment; APP 8 for overseas recipients | 📋 ⬜ |
| C-101 | Singapore: a DPO; breach notice within 3 calendar days of deciding it's notifiable; a children's DPIA | 📋 ⬜ |
| C-102 | Japan: consent to foreign transfers with information about the destination; plan for the under-16 rule (Act 56 of 2026, within 2 years) | 📋 ⬜ |
| C-103 | South Korea: a guardian's consent under 14; consent naming the destination country for transfers | 📋 ⬜ |
| C-104 | New Zealand: the IPP3A notice for the child's data the parent gives; an IPP12 assessment of the AI providers | 📋 ⬜ |
| C-105 | Indonesia (from 2027-01-16): a DPO, verified parent consent, 3×24-hour breach notice, a transfer assessment | 📋 ⬜ |
| C-106 | Vietnam (in force 2026-01-01): consent from both the child (aged 7 and over) and the parent; DPIA and transfer impact dossiers to the Ministry of Public Security | 📋 🔧 ⬜ |
| C-107 | Thailand: a representative in Thailand (s.37(5)) or a documented exemption; consent for minors under 20 | 📋 ⬜ |
| C-108 | The Philippines: register and name a DPO once holding over 1,000 people's sensitive data (age counts); 72 hours | 📋 ⬜ |
| C-109 | Sri Lanka (Parts I and III from 2027-01-01): decide whether to serve it; if so, a notice, a lawful basis, a parent's consent under 18 | 📋 ⬜ |
| C-110 | Hold Bangladesh and Pakistan until their laws are settled; a local review for every other country before opening it | 🔴 📋 |

**`me`: the Middle East** ([11.6](#116-me-the-middle-east))

| ID | Item | Status |
|---|---|---|
| C-115 | UAE Child Digital Safety Law (from about 2027-01-01): explicit, documented, withdrawable parental consent for under-13s' data; no commercial use or tracking; age checks by risk; parental controls | 🔴 📋 🔧 ⬜ |
| C-116 | UAE PDPL: explicit consent for transfers abroad until adequacy decisions exist | 📋 ⬜ |
| C-117 | Saudi Arabia: register as an overseas controller with an authorised representative (likely mandatory with children's data); Saudi standard clauses and a transfer risk assessment; a DPO; 72 hours to SDAIA | 📋 ⬜ |
| C-118 | Egypt: don't open without a PDPC licence, a transfer licence, a registered DPO, a local representative and written Arabic guardian consent; 72 hours | 🔴 |
| C-119 | Qatar: prior permission for children's data (Art. 16), a children's notice and parental consent (Art. 17), a DPIA | 🔴 📋 |
| C-120 | Oman (express consent for each transfer; a permit if children's data counts as sensitive), Bahrain (India on the approved list, or consent), Israel (guardian consent; DPO and database thresholds), Lebanon (a declaration to the Ministry) | 📋 ⬜ |
| C-121 | Hold Jordan until approved countries are published | 🔴 |

### 3.5 Before an audit (G4)

| ID | Item | Status | Detail |
|---|---|---|---|
| C-130 | SEC-04: the deploy role's OIDC trust and its AdministratorAccess | ⏸ | [8](#8-your-own-audit-soc-2-and-iso-27001) |
| C-131 | SEC-09: the CloudTrail design | ⏸ | [8](#8-your-own-audit-soc-2-and-iso-27001) |
| C-132 | DR-01: prod destroy protection | ⏸ | [8](#8-your-own-audit-soc-2-and-iso-27001) |
| C-133 | 3–12 months of records from 3.3 | ⬜ | [8](#8-your-own-audit-soc-2-and-iso-27001) |
| C-134 | The auditor, and Vanta or Drata (needed now that Audit Manager is closed to new accounts) | 📋 ⬜ | [6](#6-proving-it-continuously) |

### 3.6 Per-location storage (G5)

| ID | Item | Status |
|---|---|---|
| C-140 | Make the eu-west-1 and us-east-1 clusters, move the data, leave `served_from` (phase 5 is built in code) | ⬜ |
| C-141 | Update the transfer assessments, the notices and [data-residency.md](data-residency.md); the ap-south-1 backups keep the moved rows until they expire | 📋 ⬜ |
| C-142 | An in-region AI provider per location where it matters: OpenAI offers EU and India data residency per project; Anthropic's own API is US-only, with Amazon Bedrock as the in-region option | 📋 🔧 ⬜ |

### 3.7 The order to work in

1. **The G0 decisions:** C-01 to C-05. They can change what gets built.
2. **The code changes in 3.2,** alongside the legal work.
3. **The rest of 3.1,** then the first market's rows in 3.4. India is the likely first: C-30 and
   C-31 apply from the first Indian user.
4. **The lawyer's sign-off** for that market, then the first invitation.
5. **3.3 from then on,** and the next market.

### 3.8 Watch list (re-check every quarter)

| What | Why |
|---|---|
| India: the DPDP Rules' 2027-05-13 date (MeitY proposed bringing it forward), Board appointments, any Significant Data Fiduciary notice | Dates and duties |
| The EU–US Data Privacy Framework appeal (C-703/25 P) | US transfers |
| The EU Digital Omnibus (GDPR and AI Act changes), and new SCCs for importers already under the GDPR | EU rules |
| Canada's Bill C-36 | Would replace PIPEDA's private-sector part |
| US: the COPPA FAQ, state minors' laws and the court cases about them, the app store age laws | US duties |
| Brazil's AI bill (PL 2338/2023) and the ANPD's rules under ECA Digital | Brazil |
| Saudi PDPL amendments (October 2026 draft), the UAE's executive regulations and its new AI and Data Authority, Jordan's approved countries, Palestine's new law | Middle East |
| Uzbekistan's approved countries, Ukraine's new law, Tunisia's and Morocco's bills | `eu` location |
| Hong Kong's breach bill, Taiwan's amendments, Bangladesh's ordinance, Pakistan's bill | Asia-Pacific |
| The AI providers' terms, and Apple's and Google's store rules | Sections 12, 13 |

### 3.9 Breach clocks

For [compliance-runbooks.md](compliance-runbooks.md), "Personal data breach" (C-09). Each
clock starts when Superpower becomes aware.

| Where | Who to tell | Deadline | Check |
|---|---|---|---|
| India | CERT-In (`incident@cert-in.org.in`) | **6 hours**, for listed incidents | ✓P |
| India (from 2027-05-13) | Each affected person; the Data Protection Board | Without delay; the Board's detailed report within 72 hours | ✓S |
| EU and EEA | The lead supervisory authority; people, when the risk is high | 72 hours | ✓P |
| UK | The ICO | 72 hours | ✓P |
| Switzerland | The FDPIC | As soon as possible | ✓P |
| US | Each state's rules; the FTC under the Health Breach Notification Rule if it applies (C-74) | Mostly "without unreasonable delay"; California 30 days to residents; HBNR 60 days | ✓S |
| Canada | The OPC and the people affected, when there's a real risk of significant harm; Quebec's CAI | As soon as feasible; records kept 2 years | ✓P |
| Brazil | The ANPD and the people affected | 3 working days | ✓S |
| Peru | The authority and the people affected | 48 hours | ✓S |
| Uruguay | The URCDP | 72 hours | ✓S |
| Ecuador | The SPDP; the people affected | 5 days; 3 days | ✓S |
| Colombia | Through the RNBD | 15 working days | ✓S |
| Turkey, Nigeria, Kenya, Georgia, Serbia, Jersey, Guernsey, the Isle of Man | The regulator | 72 hours | ✓S |
| South Africa | The Information Regulator, through its eServices portal | As soon as reasonably possible | ✓S |
| Singapore | The PDPC | 3 calendar days after deciding it's notifiable | ✓S |
| Australia | The OAIC and the people affected | Assess within 30 days, then notify | ✓S |
| Indonesia | The authority and the people affected | 3×24 hours | ✓S |
| Korea, Thailand, the Philippines | The regulator | 72 hours | ✓S |
| Japan | The PPC | Promptly; the final report within 30 days (60 for malicious attacks) | ✓S |
| Saudi Arabia, Egypt | SDAIA; the PDPC (and the people within 3 days) | 72 hours | ✓S |

---

## 4. What AWS covers

AWS's reports cover what AWS runs, and nothing else: Cognito's, SES's and WAF's servers,
storage, encryption, patching, physical security, network protection and availability, and
Cognito's own credential storage, token signing and key rotation.

| Certification | Cognito | SES, WAF | Check |
|---|---|---|---|
| SOC 1, 2 and 3 | In scope | ? | ✓P (Cognito) |
| ISO/IEC 27001 | In scope | ? | ✓P (Cognito) |
| ISO/IEC 27017, 27018 | ? | ? | Check the ISO tab of AWS's services-in-scope page |
| PCI DSS | In scope | ? | ✓P (Cognito) |
| HIPAA | Eligible, with a signed Business Associate Agreement | — | ✓P |
| FedRAMP | Moderate, US East and West only | Moderate, US East and West | ✓P |

**Evidence:** AWS's reports and agreements, downloaded from **AWS Artifact** (C-18, C-93).

**Read the "Complementary User Entity Controls" section of AWS's SOC 2 report.** It lists the
controls AWS assumes each customer runs. Map each to a row in [section 5](#5-what-superpower-owns);
any without a row is a gap.

```
 Compliance for Superpower
 ├─ AWS's part     → inherited: AWS's SOC 2 / ISO 27001 reports, from AWS Artifact (this section)
 ├─ Your part      → the controls in section 5, with evidence (section 6)
 └─ Your own audit → an independent auditor tests both and issues Superpower's own report (section 8)
```

---

## 5. What Superpower owns

| Area | Control | Where | Status |
|---|---|---|---|
| Cognito configuration | Password policy, MFA, passkeys, token lifetimes, rotation, revocation, enumeration protection, threat protection, the two triggers | `modules/cognito` | ✅ Built |
| Token checks | Issuer, client, token use, expiry and signature, at the edge and in every service; the web token handler and its cookies | Plan section 5 | ✅ Built |
| Access control | Admin actions through IAM with MFA only; no standing access to the databases; least-privilege roles | `iam.tf`, plan 4.10 | ✅ Built; access review C-19 |
| Residency | A pool per location, regional SES, WAF in stg and prod | Plan 2.1 | ✅ Built |
| Resilience | Each pool in one region, no replica (plan decision 5); a lost pool rebuilt from `users` | Plan 6.6 | ✅ Built; drill C-20 |
| Data subject rights | Export, email change, consent record and withdrawal, deletion, inactive accounts, restriction | Plan 4.6–4.10, decision 11 | ✅ Built |
| Parental verification | Verifiable consent where a law asks | — | 🔴 C-01 |
| AI consent and transparency | Permission before data goes to the AI providers; "made by AI" wording; a way to report AI output | First-run step, `AiNotice`, `ai_reports` | ✅ C-05, C-22, C-23, built, not applied; 📋 the lawyer's view (C-05, C-23) and the weekly review (C-22) |
| Personal data in logs | The identity WAF logs keep client IPs (personal data): in the register and the notice; the query string, `authorization` and `cookie` redacted | `infra-live-identity/terraform/waf.tf` | ✅ Redaction; 📋 C-06, C-08 |
| Clock sync | CERT-In: clocks synced to a traceable source | The Amazon Time Sync Service, for every AWS service used; logs in UTC | ✅ C-30; 📋 the reviewer |
| Log retention | 180 days in India for CERT-In, 1 year for DPDP: prod keeps 365 days | Backend and edge tfvars | ✅ C-30d, built; the WAF and CloudFront logs are in us-east-1 (C-30) |
| Logging | CloudTrail event history everywhere, a trail in stg and prod; Plus activity logs in prod | | ⏸ SEC-09 |
| Change management | Every change through Terraform and CI, with plans and tests | `.github/workflows`, `check.sh` | ✅ |
| Vulnerability management | SBOMs, Trivy, CodeQL, pip-audit, retire.js; patching the token-check libraries | CI | ✅ |
| Backup and teardown | Pools excluded from destroy; Atlas backups in-region; the deletion ledger with Object Lock | Plan 4.9, 6.2, 6.6 | ✅ Built |
| Incident response | The breach runbook | [compliance-runbooks.md](compliance-runbooks.md) | ✅ Written, with the clocks (C-09) |
| Security programme | A coordinator, a yearly risk assessment and review | — | 📋 C-13 |
| Vendor management | AWS, MongoDB Atlas, Google, the AI providers: agreements and reports on file | Owner | 📋 C-04, C-11, C-18 |

---

## 6. Proving it continuously

| Tool | What it does | Setup | Status |
|---|---|---|---|
| **AWS Security Hub** | Checks against the AWS Foundational Security Best Practices standard | stg and prod, every region (`infra-live-identity/terraform/compliance.tf`); not dev or sbx, for cost | ✅ Built, not applied |
| **AWS Config** | Records configuration; runs the rules behind Security Hub's checks | With Security Hub; IAM and other global resources recorded in us-east-1 only, as AWS advises | ✅ Built, not applied |
| **AWS Audit Manager** | Was to collect SOC 2 and GDPR evidence in prod | **Closed to new accounts and regions since 2026-04-30** (maintenance mode). Its SOC 2 framework automates 15 of 61 controls; its GDPR framework automates none of 378 | ✅ Removed (C-14) |
| AWS Config conformance packs | Technical evidence for frameworks such as NIST CSF or NIST 800-53; AWS has none for SOC 2, GDPR or ISO 27001 | Optional, in place of Audit Manager | ⬜ Optional (C-14) |
| Vanta or Drata | Evidence, policies and the audit workflow for SOC 2, ISO 27001 and GDPR | Paid; needed for an audit now | 📋 C-134 |
| AWS Artifact | AWS's reports and agreements | Yearly, or when an auditor asks | 📋 C-18 |

**The Cognito checks in Security Hub** (✓P):

| Control | Checks | Here |
|---|---|---|
| Cognito.1 | Threat protection in full-function mode for standard authentication | prod: audit-only for two weeks from the first invitation, then full function (C-16, C-91); until then a Security Hub automation rule in `compliance.tf` suppresses the finding as a dated exception. stg (Essentials): suppressed as "Non-production, Essentials by design" |
| Cognito.2 | Identity pools | None here: not applicable |
| Cognito.3 | Password policy: by default all four character classes and 8+ characters | **Fails by design:** the pools use 15+ characters with no class rules, as NIST SP 800-63B-4 advises. Suppressed in stg and prod by the `cognito_3` automation rule, with that reason (C-15) |
| Cognito.4 | Custom authentication flows | None here: not applicable |
| Cognito.5 | MFA on pools that allow password-only sign-in | The pools allow passwords and passkeys, so they aren't password-only, and AWS says the control doesn't apply to passwordless sign-in; whether optional MFA (decided 2026-12-29) passes isn't documented. Not suppressed: check it in the first stg review (C-15) |
| Cognito.6 | Deletion protection | Passes (`deletion_protection = "ACTIVE"`) |

---

## 7. Security standards the design follows

Following these makes the design ready for an audit; it doesn't make Superpower compliant by
itself.

| Standard | What it asks | How Superpower meets it | Check |
|---|---|---|---|
| OAuth 2.0 Security Best Current Practice (RFC 9700, January 2025) | Authorization code with PKCE, no implicit flow, refresh tokens rotated or sender-bound, exact redirect URIs | Code + PKCE only, rotation on, fixed callback and sign-out URLs (plan 6.1) | ✓P |
| OAuth 2.0 for Browser-Based Applications (RFC 10017, BCP 212, August 2026; formerly an IETF draft) | Tokens out of the page's JavaScript: a backend-for-frontend, or a token-mediating backend with `HttpOnly` cookies | The edge token handler (plan 5.1) | ✓P (confirm the RFC number on rfc-editor.org) |
| OAuth 2.0 for Native Apps (RFC 8252) | The system browser, never an embedded web view; PKCE | ASWebAuthenticationSession and Custom Tabs through Amplify (plan 4.3) | ✓P |
| NIST SP 800-63B-4 (final, July 2025) | 15+ characters when a password is the only factor (8+ within MFA), breached-password checks, phishing-resistant options, throttling | 15+ characters with no class rules (plan decision 9), passkeys, lockout and WAF; breached-password checks on Plus (prod) | ✓P |
| OWASP ASVS 5.0.0 (May 2025) | Short-lived tokens checked on every request; CSRF defence; secure cookie attributes | 5-minute access tokens checked at the edge and in every service; `SameSite`, the `__Host-` prefix and the `Origin` check | ✓P |
| Defence in depth, least privilege | No single layer trusted alone; narrow roles | WAF → edge check → ALB locked to CloudFront → service check → `{uid, location}` on every query; an account per environment; narrow trigger roles | — |

The full control list is the plan's section 8.

### 7.1 How users authenticate

Every way Amazon Cognito can authenticate a user, and whether Superpower uses it (checked
2027-01-02 against `modules/cognito/main.tf`, `infra-live-identity/terraform/` and the users
service). A change to the pools, the app clients or the MFA routes updates these tables.

**Ways to sign in:**

| # | Method (Cognito name) | Used? | Where and how | Compliance note |
|---|---|---|---|---|
| 1 | Password by SRP (`ALLOW_USER_SRP_AUTH`, `PASSWORD_SRP`) | ✅ Every environment | Every app client. The password itself never leaves the device. Policy: 15+ characters, no character-class rules, the last 5 can't be reused | NIST SP 800-63B-4. Fails Security Hub **Cognito.3** by design, suppressed with its reason (C-15) |
| 2 | Plain password (`ALLOW_USER_PASSWORD_AUTH`, `PASSWORD`) | ❌ No | Dropped from the clients on 2027-01-02: managed login signs in by SRP alone (confirmed on `local` that day; plan 9, "How 3 was built"). Only Moto's pools allow it, for the dev-only local sign-in | Keeps the password off the network |
| 3 | Choice-based sign-in (`ALLOW_USER_AUTH`) | ✅ Every environment | On whenever passkeys are. Managed login uses it to offer the password or a passkey | — |
| 4 | Passkeys (`WEB_AUTHN`) | ✅ Optional per user | Bound to each pool's managed login domain. Added from Account settings (Add a passkey) and the prompt on Home after the first sign-in. **Offered only while the user has no MFA on:** with the authenticator app on, Cognito offered the password only (seen on `local`, 2027-01-02; plan 13.1 item 1) | Phishing-resistant, as NIST SP 800-63B-4 asks for |
| 5 | Emailed code instead of a password (`EMAIL_OTP` as a first factor) | ❌ No | Dropped on 2027-01-02: managed login skipped the password (plan 13.1 item 1) | — |
| 6 | Text-message code instead of a password (`SMS_OTP` as a first factor) | ❌ No | No SMS configuration | Avoids SIM-swap risk |
| 7 | Google (social sign-in, OIDC) | ✅ Where configured | Only in an environment whose Google client is set (`COGNITO_GOOGLE_CLIENT_ID`). It links to an invited account only; anyone else is refused (the Pre sign-up trigger, plan 4.11) | Keeps sign-up invite-only |
| 8 | Apple, Facebook, Amazon sign-in | ❌ No | — | — |
| 9 | Enterprise federation (SAML, OIDC) | ❌ No | — | — |
| 10 | Custom challenges run by Lambda (`CUSTOM_AUTH`) | ❌ No | — | **Cognito.4**: not applicable |
| 11 | Server-side password sign-in (`ADMIN_USER_PASSWORD_AUTH`) | ❌ No | — | — |
| 12 | Machine-to-machine (client credentials) | ❌ No | The services call each other with their own service tokens | — |
| 13 | Identity pools (AWS credentials for users) | ❌ No | — | **Cognito.2**: not applicable |

**The second step at sign-in (MFA):**

| # | Method | Used? | Where and how | Compliance note |
|---|---|---|---|---|
| 14 | Authenticator app (TOTP) | ✅ Optional per user | Account settings, Authenticator app (`POST` / `DELETE /users/me/mfa/totp`, built 2027-01-02). The preferred second step when the email code is on too. No recovery codes: a user who loses the app uses the email code, or has their MFA reset by hand | If replicas come (decision 5, deferred), TOTP users must also get the email code |
| 15 | Emailed code (`EMAIL_OTP` as MFA) | ✅ Optional per user | Account settings, Email code at sign-in (`PUT /users/me/mfa`). Needs SES out of the sandbox in stg and prod | — |
| 16 | Text-message code | ❌ No | No SMS configuration | — |
| — | The MFA policy | Optional (`mfa_configuration = "OPTIONAL"`) | Decided 2026-12-29 (plan 13.1 item 1). Turning an MFA method on turns passkey sign-in off for that user (row 4) | **Cognito.5** covers only pools that allow password-only sign-in; these also allow passkeys. Whether to require MFA for children's data is open (section 17, the DPIA) |

**Around sign-in:**

| # | Cognito feature | Used? | Setting | Compliance note |
|---|---|---|---|---|
| 17 | Managed login, authorization code with PKCE | ✅ Yes | `allowed_oauth_flows = ["code"]`. The web page never holds a token (the edge token handler, plan 5.1); the mobile app signs in through Amplify in the system browser | RFC 9700, RFC 10017, RFC 8252 (table above) |
| 18 | Token lifetimes, rotation and revocation | ✅ Yes | Access and ID tokens 5 minutes, refresh tokens 30 days, rotated (10-second grace) and revocable; `ALLOW_REFRESH_TOKEN_AUTH` never allowed. Sign out everywhere revokes them all | OWASP ASVS 5.0.0, RFC 9700 |
| 19 | Threat protection (adaptive authentication, compromised credentials) | ⚠️ prod only | Plus plan in prod, audit-only (`AUDIT`) for two weeks from the first invitation, then full function (C-91). The other environments are on Essentials, without it | **Cognito.1**: suppressed until then, with its reason |
| 20 | Invite-only accounts (`allow_admin_create_user_only = true`) | ✅ Yes | No self sign-up. Users come from `users.invite` or the Invite User workflow | Decision 6, to revisit before public launch |
| 21 | Account recovery | ✅ Email only | A reset code to the verified email; no phone recovery. A user still on a temporary password can't reset | — |
| 22 | User existence errors hidden (`prevent_user_existence_errors`) | ✅ Yes | A made-up email gets the same answers as a real one | Stops probing for accounts |
| 23 | Case-insensitive usernames (`case_sensitive = false`) | ✅ Yes | — | — |
| 24 | Remembered devices (device tracking) | ❌ No | Not configured | — |
| 25 | WAF on the pools | ⚠️ stg and prod | A per-IP rate limit on sign-in and password reset, and AWS managed rules; Count mode first, then Block (plan 6.1) | The open parts of WAF-01 are ⏸ Deferred |
| 26 | Deletion protection | ✅ Yes | `deletion_protection = "ACTIVE"` | **Cognito.6**: passes |

---

## 8. Your own audit: SOC 2 and ISO 27001

Only an independent auditor can give Superpower its own **SOC 2 Type II** report (controls tested
over 3–12 months) or **ISO 27001** certificate (audited yearly). Neither is required by law;
schools, larger customers or partners may ask for one. India's SPDI Rules accept ISO 27001 as
"reasonable security practices" until 2027-05-13.

Before booking one (G4), an auditor will raise these production-readiness findings, all ⏸
deferred by the owner in [production-readiness-review.md](production-readiness-review.md):

- **SEC-04:** the deploy role trusts any branch and has AdministratorAccess (C-130).
- **SEC-09:** the CloudTrail design: per-region trails, gaps, no `SourceArn` (C-131).
- **DR-01:** prod destroy protection; a prod destroy already needs `confirm = destroy prod` (C-132).

The other deferred findings (CI-02, CI-05, SEC-08, MOB-01, TF-02, CI-01's `main`-only branch
rule, and the open parts of WAF-01 and CI-13) stay the owner's to schedule.

---

## 9. Data residency and transfers

The full matrix is [data-residency.md](data-residency.md). For stg and prod today:

- **Every user's app data is stored in India** (ap-south-1): stg and prod are served from there
  only (`served_from` in `shared/routing.json`).
- **Sign-in data is in each location's region:** `in`, `apac` and `me` in ap-south-1, `eu` in
  eu-west-1, `us` and `br` in us-east-1.

**What leaves India:**

1. **Generation prompts and voice recordings** go to the AI providers' global endpoints (mostly
   US), for every user. Prompts carry the child's first name, age, pronouns, onboarding answers,
   personality and growth-area answers and game scores; never an email, an address or a parent's
   name. This is the most sensitive flow: [section 13](#13-the-ai-providers-own-terms).
2. **WAF logs** (blocked requests, redacted) are stored in us-east-1. CERT-In wants logs held in
   India for 180 days: keep a copy in India, or confirm they can be produced from there (C-30).
3. **Backup copies**, if their copy region is outside India (ap-south-2 keeps them in India).
4. **Sign-in data of `eu`, `us` and `br` users**, by design.
5. Requests briefly pass through CloudFront's edge locations, where the JWT check and the web
   token handler run.

**What each market needs for data leaving it:**

| From | Rule | Check |
|---|---|---|
| EU, EEA | App data collected straight from users by a controller outside the EU is likely not a "transfer" (EDPB Guidelines 05/2021): the GDPR applies in full, and India's risks go in the DPIA. Chapter V does apply to the EU-region processors returning data (SCCs Module 4) and to the US AI providers (DPF certification, or SCCs). India has no EU adequacy decision. The DPF stands (the General Court dismissed *Latombe* on 2025-09-03), with an appeal pending | ✓P; lawyer to confirm |
| UK | The same reasoning; the IDTA or the UK Addendum where a tool is needed; the UK–US data bridge for certified US providers | ✓P |
| Switzerland | India not adequate; EU SCCs with Swiss changes; the Swiss–US DPF | ✓P |
| India | Transfers allowed unless the government restricts a country (none yet); from 2027-05-13 | ✓S |
| Brazil | ANPD standard clauses (mandatory for clause-based transfers since 2025-08-23) | ✓S |
| Turkey | Turkish standard contracts, notified within 5 business days | ✓S |
| Saudi Arabia | Saudi standard clauses and a risk assessment | ✓S |
| UAE, Oman | Explicit or express consent, until adequacy lists exist | ✓S |
| Egypt | A transfer licence before any data leaves | ✓S |
| Japan, Korea | Consent with information about the destination country | ✓S |
| Vietnam | A transfer impact dossier to the Ministry of Public Security; storage abroad counts as a transfer | ✓S |
| Quebec | A privacy impact assessment and a written agreement | ✓S |
| Kazakhstan, Turkmenistan | **Data stored in-country:** can't open as designed | ✓S |

---

## 10. GDPR (EU and EEA)

Applies to the `eu` location's EU and EEA countries (Norway, Iceland and Liechtenstein through
the EEA agreement). The UK and Switzerland are in [11.2](#112-eu-the-uk-switzerland-and-the-rest-of-the-location).

| Article | Requirement | Status | Check |
|---|---|---|---|
| 3(2) Reach | Applies to a controller outside the EU offering services to people in the EU | Applies | ✓P |
| 5(1)(c) Minimisation | Only the data needed | ✅ Cognito holds email, credentials, MFA settings, Google identities and `custom:uid` only | ✓P |
| 5(1)(e) Storage limitation | Not longer than needed | ✅ Warned after 23 months without activity, deleted at 24 (plan decision 11); locked accounts left alone. 📋 In the notice (C-06) | ✓P |
| 6, 7 Lawful basis, consent | A basis per purpose; consent provable, and as easy to withdraw | ✅ The consent record; withdrawing child-data consent purges the children's data. 📋 C-07 | ✓P |
| 8 Children | Parental consent below the digital consent age: 16 by default; 13 in Belgium, Denmark, Estonia, Finland, Latvia, Malta, Portugal, Sweden; 14 in Austria, Bulgaria, Cyprus, Italy, Lithuania, Spain; 15 in Czechia, France, Greece, Slovenia | ✅ Adult and parent confirmation. 📋 C-42 | ✓P (the ages ✓S: confirm each) |
| 9 Special categories | Explicit consent for health data | 🔴 C-03 | ✓P |
| 12–14 Transparency | A notice, including the logic of profiling (13(2)(f)) | 📋 C-06, C-46 | ✓P |
| 15, 20 Access, portability | A copy, machine-readable | ✅ Account export | ✓P |
| 16 Rectification | Correct the data | ✅ Email change; names in the profile | ✓P |
| 17 Erasure | Delete on request | ✅ Deletion across services and Cognito; the deletion ledger replays after a restore. 📋 The backup period in the notice | ✓P |
| 18, 21 Restriction, objection | Stop processing on request | ✅ `users.lock`, with a runbook | ✓P |
| 22 Automated decisions | Children shouldn't be subject to solely automated decisions with significant effects (recital 71) | 📋 Record that the profiles inform parents and decide nothing (C-46) | ✓P |
| 25 Privacy by design | Built in | ✅ A pool per jurisdiction, no global email index, `uid` in logs | ✓P |
| 27 Representative | Needed with no EU establishment | 📋 C-40 | ✓P |
| 28 Processors | An agreement with each | 📋 C-11 | ✓P |
| 30 Records | A register; the small-business exemption doesn't apply (the processing isn't occasional, and it's risky) | 📋 C-08 | ✓P |
| 32 Security | Appropriate measures, including restoring availability in time | ✅ Built; recovery rather than failover (section 16) | ✓P |
| 33, 34 Breaches | 72 hours to the authority; people when the risk is high | ✅ Runbook, with the clocks (C-09) | ✓P |
| 35 DPIA | Required: children, innovative technology, profiling | 📋 C-10 | ✓P |
| 37 DPO | Required for large-scale monitoring, or special categories as a core activity | 📋 C-43 | ✓P |
| 44–49 Transfers | Safeguards for data leaving the EU | 📋 C-41, [section 9](#9-data-residency-and-transfers) | ✓P |

**Beyond the GDPR, for the EU:**

| Law | What applies | Status | Check |
|---|---|---|---|
| ePrivacy Directive, Art. 5(3) | Device storage only if strictly necessary, or with consent. The sign-in cookies qualify; each `localStorage` key needs the same test | ✅ Listed in [10.1](#101-device-storage-c-24): each one strictly necessary, no consent banner needed; 📋 the lawyer confirms (C-24) | ✓P |
| EU AI Act (Regulation 2024/1689) | Reaches non-EU providers whose AI output is used in the EU. AI literacy (Art. 4) and the prohibitions (Art. 5) since 2025-02-02; transparency (Art. 50) since 2026-08-02, its marking duty from 2026-12-02 after the Digital Omnibus on AI; high-risk duties from 2027-12-02. The profiles are likely not high-risk (education in Annex III means institutions): record why | 📋 C-44, C-23, C-02 | ✓P (the Omnibus details ✓S) |
| Digital Services Act | Not an "online platform" (nothing is shared publicly), so its minors' protection article doesn't apply; whether it's a "hosting service" is open | 📋 C-45 | ✓P / ? |


### 10.1 Device storage (C-24)

The ePrivacy test (Art. 5(3)): storing or reading anything on the device needs consent, unless
it's strictly necessary for a service the user asked for. Everything the apps keep is listed
here, from the code on 2026-12-31. Each item passes that test, so the apps need no consent
banner. There are no analytics, advertising or third-party cookies, and no tracking SDKs. 📋 The
lawyer confirms the reasoning, chiefly for the passkey prompt; the privacy notice (C-06) lists
the same items.

**Web: cookies**, set by the edge's token handler
(`infra-live-edge/functions/token-handler-lambda.js.tpl`) on the app's own domain, all
`Secure` and `SameSite`, and all but `__Host-loc` `HttpOnly`:

| Name | Holds | Kept | Why it's strictly necessary |
|---|---|---|---|
| `__Host-access` | The Cognito access token | 5 minutes | Signs every API request; the page never sees a token (RFC 10017) |
| `__Secure-refresh` | The Cognito refresh token, sent only to `/auth/*` | 30 days | Keeps the user signed in; gone at sign-out |
| `__Host-loc` | The account's location (`in`, `eu`…) | 1 year | Which location's pool to refresh and sign out with: no personal data |
| `__Host-pkce-<state>` | One sign-in's PKCE verifier | 10 minutes, cleared at the callback | The sign-in's protection against a forged callback |

Managed login, on the Cognito domain, sets Amazon Cognito's own session cookies while the user
signs in there: part of the sign-in the user asked for.

**Web: `localStorage` and `sessionStorage`**

| Key | Where | Holds | Kept | Why |
|---|---|---|---|---|
| `superpower.signin` | `localStorage` (`frontend/src/lib/signIn.ts`) | The country chosen at sign-in | Until changed | The sign-in screen remembers the country the user chose, so it opens the right location's pool |
| `superpower.signin.return` | `sessionStorage` (same file) | The page to return to after sign-in | This tab | Brings the user back where they were |
| `superpower.view` | `localStorage` (`frontend/src/lib/ViewModeContext.tsx`) | Parent or child view, and which child, for whose session | Until left | Child view, a mode the parent turns on for this device: keeps the child out of parent view after a reload |
| `superpower.seen` | `sessionStorage` (`frontend/src/lib/seenThisSession.ts`) | Which entry videos played in this tab | This tab | Plays each intro once, as the user expects; the server keeps the lasting record |
| `superpower.passkeyPrompt` | `localStorage` (`frontend/src/lib/passkeyPrompt.ts`) | `done` | Until cleared | Remembers that the user dismissed or followed Home's passkey prompt, so it isn't shown again: the user's own choice, kept. 📋 The borderline one for the lawyer |
| `superpower-theme` | `localStorage` (next-themes, `frontend/src/lib/theme.tsx`) | — | — | Never written: the theme is forced to dark, and next-themes stores it only through `setTheme`, which nothing calls |

**Mobile app**: the same items, kept by the platform's storage instead.

| Key | Where | Holds | Why |
|---|---|---|---|
| The sign-in tokens (Amplify's keys, listed in `superpower.secure.keys`; `superpower.local.*` in the test build only) | The Keychain or Android Keystore (`expo-secure-store`, `frontend-app/src/api/client.ts`) | Cognito's tokens | Keeps the user signed in, encrypted on the device |
| `superpower:installed` | AsyncStorage (same file) | `1` | Clears tokens a previous install left in the Keychain, which survives an uninstall on iOS |
| `superpower.session.location` | AsyncStorage (`frontend-app/src/api/session.ts`) | The account's location | As `__Host-loc` |
| `superpower.signin`, `superpower.view`, `superpower.passkeyPrompt` | AsyncStorage (`frontend-app/src/lib/`) | As on the web | As on the web |
| The data export's file | The app's cache (`frontend-app/src/lib/exportFile.ts`) | The account export the user asked for | Handed to the share sheet; removed at the next export or at sign-out |

The entry videos played (the web's `superpower.seen`) stay in the app's memory for one run.

A new key or cookie gets a row here first, and passes the same test or waits for a consent
step.
---

## 11. The other laws, by location

Each location covers many countries (`shared/routing.json`). What every review starts from:

- **The first-run step** records adult and parent confirmation and each consent, with its version
  and time. It's a self-declaration, which most children's laws below don't accept as
  *verifiable* consent (C-01).
- **Export, deletion and consent withdrawal** give a parent access to, and deletion of, their
  child's data.
- **Children have no accounts;** child view runs on the parent's account and device. Child view
  (moods and notes in the child's words, game times and scores) and the **AI-generated profiles**
  are where most of the laws below bite.
- **No advertising, analytics or selling of data.**

Blocked countries, served nowhere: Belarus, China, Cuba, Iran, North Korea, Russia and Syria.

### 11.1 `in`: India

| Law | What applies to Superpower | Due | Check |
|---|---|---|---|
| CERT-In Directions (April 2022, under IT Act s.70B(6)) | Apply to bodies serving Indian users, foreign ones included (CERT-In's FAQs, as law firms read them). Report listed incidents within **6 hours**; a Point of Contact; logs of all systems kept 180 days in India; clocks synced to a traceable source | **Now** (C-30) | ✓P (foreign reach ✓S) |
| IT Act s.43A and the SPDI Rules 2011 | A privacy policy, reasonable security practices, consent for sensitive data; repealed when the DPDP Act's main parts start | Now until 2027-05-13 (C-31) | ✓S |
| DPDP Act 2023 and DPDP Rules 2025 (notified 2025-11-13) | The Board and some Rules applied at once; consent managers from 2026-11-13; notice, consent, children, security, breaches, rights and transfers from **2027-05-13** (MeitY proposed bringing this forward) | 2027-05-13 | ✓P/✓S |
| DPDP: children (s.9, Rule 10) | A child is under 18. Verifiable consent from an identifiable adult parent (Rule 10: details already held, or a virtual token such as DigiLocker), so a checkbox likely isn't enough. **Tracking, behavioural monitoring and targeted advertising of children are prohibited** (s.9(3)); the exemptions (health services, educational institutions, crèches, transport, safety, email accounts, age checks) don't fit. No processing likely to harm a child's well-being (s.9(2)), with no exemption | C-32, C-33 | ✓P/✓S |
| DPDP: notice and rights | A standalone notice (Rule 3); withdrawal as easy as consent; a published contact person (Rule 9); a published grievance period of at most 90 days (Rule 14); notice to existing users at the start (s.5(2)) | C-34; ✅ C-35 built, not applied (📋 the real address) | ✓S |
| DPDP: security and retention | Reasonable safeguards, with logs kept 1 year and security clauses in processor contracts (Rule 6); processing records and logs kept at least 1 year (Rule 8(3)). The 3-year inactivity erasure applies only to large e-commerce, social media and gaming platforms | C-36 | ✓S |
| DPDP: breaches (Rule 7) | Each affected person without delay; the Board without delay, then a detailed report within 72 hours | C-37 | ✓S |
| DPDP: Significant Data Fiduciary (s.10, Rule 13) | Named by the government (none yet): an annual DPIA and audit, algorithmic due diligence, data the government names kept in India | Watch (C-38) | ✓S |
| DPDP: the Board | Exists in law; no members appointed as of 2026-12-21 | Watch | ✓S |
| Penalties | Up to ₹250 crore (security), ₹200 crore (breach notice; children), ₹150 crore (SDF), ₹50 crore (other) | — | ✓P |

### 11.2 `eu`: the UK, Switzerland and the rest of the location

The `eu` location has 122 countries: the EU and EEA, the UK, Switzerland, the rest of Europe,
Turkey, the Caucasus and Central Asia, and Africa (except Egypt, which is in `me`).

**United Kingdom** (✓P unless marked)

| Law | What applies |
|---|---|
| UK GDPR and the Data Protection Act 2018, as amended by the Data (Use and Access) Act 2025 (royal assent 2025-06-19; its data protection changes in force by 2026-06-19) | As the GDPR, plus "children's higher protection matters" in privacy by design, and a duty to run a complaints procedure (C-52; C-53 ✅ the complaints runbook and Account settings' contact) |
| UK GDPR Art. 27 | A UK representative (C-50) |
| The ICO data protection fee | £52, £78 or £3,763 by tier, yearly; whether a non-UK controller must pay is ✓S (C-51) |
| The Children's code (Age Appropriate Design Code) | 15 standards, for services likely to be accessed by UK children, wherever based (C-52) |
| Transfers | The IDTA or the UK Addendum; the UK–US data bridge; the EU renewed the UK's adequacy on 2025-12-19 (C-54) |
| Online Safety Act 2023 | Only user-to-user and search services: likely out of scope; record it (C-55) |

**Switzerland** (✓P)

| Law | What applies |
|---|---|
| Revised FADP (in force 2023-09-01) | Records (Art. 12), DPIA (Art. 22), breaches to the FDPIC as soon as possible (Art. 24); a Swiss representative only if all four Art. 14 conditions hold (C-56, C-57) |
| Transfers | India not adequate; EU SCCs with Swiss changes; the Swiss–US DPF since 2024-09-15 (C-58) |

**The rest of the location** (✓S; a local review before opening any)

| Country | Law | What matters |
|---|---|---|
| Turkey | KVKK (Law 6698; transfer rules since 2024-07-10) | VERBIS registration for foreign controllers; standard contracts notified in 5 business days; 72 hours (C-61) |
| South Africa | POPIA | Children's data (under 18) prohibited by default: a competent person's consent or the Regulator's authorisation; the Information Officer registered; breaches through eServices; s.72 transfers (C-62) |
| Nigeria | NDPA 2023, GAID 2025 | Registration if of "major importance"; under 18 with parental consent; 72 hours (C-63) |
| Kenya | DPA 2019 | Registration by thresholds; under 18 with parental consent; the ODPC's children's note (November 2025); 72 hours (C-63) |
| Ghana | DPA 2012 | Registration before processing, foreign controllers included, every 2 years (C-63) |
| Morocco, Tunisia, Algeria | Law 09-08; Organic Law 2004-63; Law 18-07 (amended 2025) | A declaration or authorisation, and **prior authorisation for transfers** (C-60) |
| Rwanda | Law 058/2021 | **Data stored in Rwanda** unless NCSA permits otherwise (C-60) |
| Kazakhstan | Law 94-V | **Data stored in Kazakhstan** (C-60) |
| Turkmenistan | Law 519-V | **A copy kept in Turkmenistan** (C-60) |
| Uzbekistan | Law 1125 (2026) | Localisation narrowed to biometric, genetic and telecom data; transfers to 49 approved countries; India's status unknown (C-60) |
| Georgia | Law of 2024 | A DPO for many controllers; 72 hours |
| Serbia | Law of 2018 | A representative for foreign controllers (?); 72 hours |
| Moldova | Law 195/2024 (in force 2026-08-23) | GDPR-like |
| Ukraine | Law of 2010; a GDPR-style bill pending | Watch |
| Jersey, Guernsey, the Isle of Man | Their own GDPR-style laws | Registration and fees; 72 hours (C-64) |
| Monaco, Andorra, San Marino | Monaco's Law 1.565 (2024); Andorra's Law 29/2021; San Marino's Law 171/2018 | GDPR-like |
| Kyrgyzstan, Tajikistan, Azerbaijan | The Digital Code (2026); Law 1537 (2018); a law of 2010 | Azerbaijan registers information systems |
| The rest of Africa | Most have a law with registration or declaration duties; several francophone countries also require transfer authorisation; Mauritius requires registration | ? (C-65) |

### 11.3 `us`: the United States, Canada, Mexico and the Caribbean

| Law | What applies | Check |
|---|---|---|
| COPPA Rule, amended (90 FR 16918, 2025-04-22; compliance date **2026-04-22**) | Under-13s' personal information, for services directed to children, mixed-audience services, or with actual knowledge (a parent's report can give it). Verifiable parental consent by an approved method (a signed form, a card transaction, a call or video call, a government ID check, knowledge-based questions, a photo ID matched to a face; email-plus only when nothing is disclosed); a checkbox isn't one. Separate consent before disclosing to third parties unless it's integral; AI training is never integral; providers that only support internal operations need written assurances. An online and a direct notice; parental access and deletion (§312.6); a written retention policy in the notice (§312.10); a written security programme (§312.8). Voice: transcripts kept as notes need consent | ✓P (C-70 to C-73) |
| Health Breach Notification Rule (since 2024-07-29) | Health apps that hold "PHR identifiable health information": whether mood logs count is open | ✓P / ? (C-74) |
| State comprehensive privacy laws (about 20; Indiana, Kentucky and Rhode Island since 2026-01-01) | Thresholds (often 100,000 consumers) that a small invite-only app likely doesn't meet | ✓S |
| State minors' laws without thresholds | Colorado (minors' data, from 2025-10-01), Connecticut (from 2026-07-01), New York's Child Data Protection Act (from 2025-06-20, under 18), Maryland's Kids Code (in force, in court), California's AADC (most provisions in force since April 2026; some still enjoined) | ✓P/✓S (C-75) |
| App store accountability laws | Texas (enforceable after the courts' 2026 rulings), Utah and Louisiana (2027, ?): age ratings and store age signals | ✓S (C-76) |
| State breach laws | All 50 states, DC, Puerto Rico, Guam and the US Virgin Islands; California 30 days | ✓S (C-77) |
| Canada: PIPEDA | Still in force (Bill C-27 died 2025-01-06; Bill C-36 introduced 2026-06-15); breaches with a real risk of significant harm to the OPC and the people; records kept 2 years | ✓P (C-78) |
| Quebec: Law 25 | A person in charge, published; a parent's consent under 14; the most private defaults; profiling disclosed; a PIA and an agreement before data leaves Quebec; incidents to the CAI | ✓S (C-79) |
| Mexico: new federal law (in force 2025-03-21; regulator: the Secretaría Anticorrupción y Buen Gobierno) | Full and simplified notices, consent for new purposes, objection to automated decisions, a transfer acceptance clause; minors' rules ? | ✓P/✓S (C-80) |
| The Caribbean and Central America | Jamaica (2023), Barbados (2021), the Bahamas, the Cayman Islands (2019), Panama (2021), Trinidad and Tobago (partly in force); Costa Rica, the Dominican Republic, Bermuda ? | ✓S (C-81) |

### 11.4 `br`: Brazil and South America

| Law | What applies | Check |
|---|---|---|
| Brazil: LGPD, Art. 14 | Children under 12: consent from at least one parent, in their best interest; the ANPD's statement 1/2023 allows other legal bases if the best interest prevails. The ANPD is now an autonomous agency | ✓S (C-86) |
| Brazil: ECA Digital (Law 15.211/2025, in force **2026-03-17**) | For services directed at, or likely to be accessed by, children and adolescents in Brazil, wherever based: the most protective defaults, parental supervision tools, under-16s linked to a parent's account, AI tools reviewed and able to be switched off, no profiling for advertising, impact reports, age checks without self-declaration (for adult content), store age signals, a legal representative in Brazil; fines up to 10% of Brazilian revenue or R$50 million per infraction. ANPD enforcement from January 2027 | ✓P/✓S (C-85) |
| Brazil: transfers (Resolution 19/2024) | ANPD standard clauses, mandatory since 2025-08-23 | ✓S (C-87) |
| Brazil: DPO (Resolution 2/2022) | Children's data makes the processing high-risk, so the small-business exemption likely doesn't apply | ✓S (C-86) |
| Brazil: breaches (Resolution 15/2024) | 3 working days to the ANPD and the people; a 5-year incident log | ✓S (C-88) |
| Brazil: the AI bill (PL 2338/2023) | Not law; in the Chamber | ✓P (watch) |
| Chile | Law 19.628 until Law 21.719 starts on **2027-10-15** (moved by Law 21.855); then a parent's consent under 14, and a new agency | ✓P (C-89) |
| Argentina | Law 25.326 (bills to replace it); consent or model clauses for transfers | ✓S (C-89) |
| Colombia | Law 1581: minors' data in their best interest; registration above an asset threshold; 15 working days | ✓S (C-89) |
| Peru | Law 29733 and its 2024 regulation: a data officer; 48 hours | ✓S (C-89) |
| Uruguay | Law 18.331 (EU adequacy): 72 hours | ✓S (C-89) |
| Ecuador | LOPDP (2021): a DPO; 5 days to the authority, 3 to the people | ✓S (C-89) |
| Paraguay | Law 7593/2025, from about the end of 2027 | ✓S (watch) |
| Guyana, Bolivia, Venezuela, Suriname, the Falkland Islands | Guyana's Act of 2023 not clearly in force; no general law found in the others | ? |

No country in this location requires data to stay in-country.

### 11.5 `apac`: Asia-Pacific

| Country | What applies | Check |
|---|---|---|
| Australia | Privacy Act 1988 (amended 2024; a statutory privacy tort since 2025-06-10). **The Children's Online Privacy Code, registered 2026-12-10, starts 2027-12-10:** under 18 is a child, a parent consents under 15, age checks, best interests, privacy by default, a PIA with a public register, consent refreshed every 12 months, a child-friendly policy. The small-business exemption may cover an overseas app (lawyer). Breaches assessed within 30 days. The under-16 social media ban likely doesn't apply (no user interaction) | ✓S (C-100) |
| Singapore | PDPA: a DPO; breach notice within 3 calendar days; the children's guidelines (2024): under 13, a parent consents | ✓P/✓S (C-101) |
| Japan | APPI: consent to foreign transfers with destination information; Act 56 of 2026 adds a representative's consent under 16, within 2 years | ✓S (C-102) |
| South Korea | PIPA: a guardian's consent under 14; transfer consent naming the country; fines up to 10% of revenue from 2026-09-11; a local representative only above thresholds far beyond Superpower | ✓S (C-103) |
| New Zealand | Privacy Act 2020; IPP3A (the indirect collection notice) since 2026-05-01; IPP12 transfers | ✓P (C-104) |
| Indonesia | PDP Law 27/2022; its regulation (GR 33/2026) from 2027-01-16: verified parent consent, a DPO, 3×24 hours | ✓S (C-105) |
| Vietnam | PDP Law 91/2025 and Decree 356/2025 (from 2026-01-01): consent from the child (7 and over) and the parent; DPIA and transfer dossiers; storage abroad is a transfer | ✓S (C-106) |
| Thailand | PDPA: a parent consents under 10, with limits to 20; a representative in Thailand | ✓S (C-107) |
| The Philippines | DPA 2012: registration and a DPO above 1,000 people's sensitive data; 72 hours | ✓S (C-108) |
| Malaysia | PDPA applies only to businesses established, or using equipment, in Malaysia: likely not | ✓S |
| Hong Kong, Taiwan, Macau | PDPO (a breach bill expected in 2027); PDPA amendments not yet in force; Law 8/2005 | ✓S |
| Sri Lanka | PDPA 2022: Parts I and III from **2027-01-01** | ✓S (C-109) |
| Bangladesh, Pakistan | An ordinance of 2025 whose ratification is unclear; a bill only | ? (C-110) |
| Nepal, Brunei, Mongolia, Laos | Laws of 2018, 2025, 2021 and 2017 | ? |
| The Pacific islands and small territories | Australia's and France's territories follow their laws; most island states have no general privacy law | ? |

### 11.6 `me`: the Middle East

| Country | What applies | Check |
|---|---|---|
| UAE | PDPL (Decree-Law 45/2021): in force, executive regulations unpublished, a new AI and Data Authority taking over; transfers by adequacy or explicit consent. **The Child Digital Safety Law (Decree-Law 26/2025; in force 2026-01-01, with a one-year grace period):** explicit documented parental consent for under-13s' data, no commercial use or tracking, age checks, parental controls; applies to foreign platforms aimed at the UAE | ✓S (C-115, C-116) |
| Saudi Arabia | PDPL (enforced since 2024-09): overseas controllers register with an authorised representative (likely mandatory with children's data); a DPO; 72 hours to SDAIA; Saudi standard clauses and a risk assessment for transfers; draft amendments (October 2026) | ✓S (C-117) |
| Israel | Privacy Protection Law, Amendment 13 (in force 2025-08-14): guardian consent; DPO and notification thresholds; a contract for transfers | ✓S (C-120) |
| Egypt | PDPL 151/2020 and its regulations (2025; enforced from about November 2026): a licence, a **transfer licence**, a registered DPO, a local representative, written Arabic guardian consent, 72 hours | ✓S (C-118) |
| Qatar | Law 13/2016: **prior permission** for children's data (Art. 16), a children's notice and parental consent (Art. 17) | ✓S (C-119) |
| Oman | Royal Decree 6/2022 (enforced 2025-02-05): express guardian consent, express consent for transfers, a permit for sensitive data | ✓S (C-120) |
| Bahrain | PDPL 30/2018: transfers only to listed countries, or with consent | ✓S (C-120) |
| Jordan | PDPL 24/2023 (in force 2024-03-17): transfers barred until approved countries are published | ✓S (C-121) |
| Lebanon | Law 81/2018: a declaration to the Ministry of Economy and Trade | ✓S (C-120) |
| Kuwait | No general data protection law (the 2024 regulation covers telecoms only) | ✓S |
| Palestine, Iraq, Yemen | A 2026 decree-law reported (?); a draft only; none found | ? |

---

## 12. App stores

| Store | Requirement | Status | Check |
|---|---|---|---|
| Apple | **5.1.2(i): "clearly disclose where personal data will be shared with third parties, including with third-party AI, and obtain explicit permission before doing so"** | ✅ C-05, built | ✓P |
| Apple | 5.1.1(v): account deletion inside the app | ✅ Account settings | ✓P |
| Apple | 5.1.4: apps that collect minors' data need a privacy policy and must follow children's privacy laws, in any category | 📋 C-06 | ✓P |
| Apple | Kids category (1.3): no third-party analytics or ads, parental gates. List outside it unless the owner decides otherwise | 📋 C-21 | ✓P |
| Apple | App Privacy details, naming the AI providers | 📋 C-21 | ✓P |
| Apple | The Declared Age Range API, for the state app store laws | 🔧 C-76 | ✓P |
| Google Play | The Data safety form | 📋 C-21 | ✓P |
| Google Play | Account deletion in the app, and a web link to request it, given in the Data safety form | ✅ In the app; 📋 the link | ✓P |
| Google Play | Target audience: the Families policy applies if children are in it | 📋 C-21 | ✓P |
| Google Play | AI-generated content: users can report or flag offensive output in the app | ✅ C-22, built | ✓P |
| Google Play | The Play Age Signals API, for the state app store laws | 🔧 C-76 | ✓P |

---

## 13. The AI providers' own terms

Children's data reaches the AI providers in every generation prompt, and voice in every
recording. Each provider's terms set conditions of their own, beyond the law (✓P):

| Provider | What its terms say | What to do (C-04) |
|---|---|---|
| Google Gemini API | Users must be 18 or over, and the API may not be used in a client "directed towards or likely to be accessed by individuals under the age of 18" (from 2026-03-23). On the unpaid tier, prompts may be used for training and read by reviewers | Don't send children's data to Gemini under these terms: drop it for those features, or move to a Google Cloud (Vertex AI) agreement that allows the use. Paid tier only. ✅ Not used, in any environment |
| OpenAI API | Its under-18 guidance: don't process personal data of children under 13 without zero data retention, which needs OpenAI's approval and isn't available on every endpoint (check Whisper); OpenAI may audit. Data residency per project, the EU and India included | Get zero data retention approved for each endpoint used; consider an India project (C-142) |
| Anthropic API | Its guidelines for organisations serving minors apply where minors interact with the output: age assurance, content moderation, telling users it's AI, COPPA compliance, periodic audits. Zero data retention by arrangement. Inference in the US only on the first-party API | Decide whether child view counts; follow the guidelines; arrange zero data retention; Amazon Bedrock for in-region processing later |

None of them may train on the data: get it in writing (COPPA §312.8, C-11).

---

## 14. Countries not to open yet

| Country | Why | Until |
|---|---|---|
| Kazakhstan | Citizens' data stored in Kazakhstan | Storage there, or never |
| Turkmenistan | A copy kept in Turkmenistan | The same |
| Uzbekistan | Transfers only to approved countries; India's status unknown | India confirmed on the list |
| Rwanda | Data stored in Rwanda unless NCSA permits | NCSA's permission |
| Morocco, Tunisia, Algeria | The regulator authorises transfers first | The authorisation |
| Egypt | A licence, a transfer licence, a DPO and a local representative | All held |
| Qatar | Prior permission for children's data | The permission |
| Jordan | Transfers barred until approved countries are published | The list, with India on it |
| Bangladesh, Pakistan | The law's status is unsettled | It settles |
| Any country without a local review | — | The review and sign-off |

---

## 15. What doesn't apply

| Standard | Why not |
|---|---|
| PCI DSS | No card payments. If paid plans come, use a payment provider's hosted checkout |
| HIPAA | No US health records; not a covered entity or business associate. (The FTC's Health Breach Notification Rule is separate: C-74) |
| FedRAMP | Only for US government customers |
| EU AI Act high-risk duties | Likely not high-risk (C-44): record the reasoning |
| The UK Online Safety Act, Australia's under-16 social media ban | No user-to-user features (C-55; 11.5) |

---

## 16. Accepted risks and deferred findings

For the DPIA (C-10) and the risk register:

- **No user pool replicas (plan decision 5, accepted 2026-12-28).** A regional outage stops
  sign-in and token refresh for that region's locations until AWS restores the region. A pool
  lost for good is back once `users.recover_pool` has re-invited everyone; no user data is lost,
  but every password, passkey, MFA setting and session is. GDPR Art. 32(1)(b)–(c) is met through
  recovery rather than failover; the drill is C-20.
- **Customer-managed encryption key:** not used; the pools have Cognito's AWS-owned key (plan 2.1
  rule 5), since the Terraform AWS provider can't set one yet.
- **Withdrawal timing:** a token issued in the same second as a consent withdrawal is refused too:
  it fails closed.
- **Deferred findings:** SEC-04, SEC-09 and DR-01 matter for an audit ([section 8](#8-your-own-audit-soc-2-and-iso-27001)).

---

## 17. Open decisions

| Decision | Options | Affects |
|---|---|---|
| Parental verification method (C-01) | A card check, an ID check, knowledge-based questions, or a DigiLocker-style token; one that meets COPPA and DPDP | Most markets |
| Child view and the AI profiles (C-02) | Keep, change, or limit per market | India, Brazil, the UK, Australia, the UAE |
| Health data (C-03) | Treat moods and notes as health data or not | Consent, the DPO, HBNR |
| Gemini (C-04) | Decided and built: not a provider, in any environment, local included, because its terms forbid services likely to be used by under-18s; a Google Cloud agreement and Vertex AI would be new code | Generation |
| Which markets open first | India alone first needs 3.1 and India's rows | The order of 3.4 |
| DMARC policies (C-25) | `none` in dev and sbx, `quarantine` in stg and prod (proposed), or `reject` in prod | Email |
| The prod identity deploy's "stg first" check | Compare the commit only (today), or the regions too | Change management |
| MFA (decided 2026-12-29: optional) | Keep optional, or require MFA or a passkey given children's data; Cognito.5 (C-15). Cognito offers no passkey to a user with MFA on (seen 2027-01-02, 7.1), so required MFA would also end passkey sign-in | Security, the DPIA |
| Passkeys and MFA together | Cognito offers the passkey only while MFA is off (7.1): both MFA settings now warn (2027-01-02); still open: offer one or the other | The apps' settings |
| The store category and audience (C-21) | Parents only, or children too | Section 12 |

---

## 18. Sources

Checked 2026-12-30. Primary sources first in each group.

**AWS, standards and stores**

- [Compliance validation for Amazon Cognito](https://docs.aws.amazon.com/cognito/latest/developerguide/compliance-validation.html)
- [AWS services in scope by compliance program](https://aws.amazon.com/compliance/services-in-scope/)
- [AWS services in scope: FedRAMP](https://aws.amazon.com/compliance/services-in-scope/FedRAMP/)
- [Security Hub controls for Amazon Cognito](https://docs.aws.amazon.com/securityhub/latest/userguide/cognito-controls.html)
- [AWS Audit Manager availability change](https://docs.aws.amazon.com/audit-manager/latest/userguide/audit-manager-availability-change.html)
- [Audit Manager SOC 2 framework](https://docs.aws.amazon.com/audit-manager/latest/userguide/SOC2.html), [GDPR framework](https://docs.aws.amazon.com/audit-manager/latest/userguide/GDPR.html)
- [AWS Config: recording resources](https://docs.aws.amazon.com/config/latest/developerguide/select-resources.html)
- [NIST SP 800-63B-4](https://csrc.nist.gov/pubs/sp/800/63/b/4/final), [its authenticator requirements](https://pages.nist.gov/800-63-4/sp800-63b/authenticators)
- [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700), [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252), [OAuth 2.0 for Browser-Based Applications](https://datatracker.ietf.org/doc/draft-ietf-oauth-browser-based-apps/)
- [OWASP ASVS](https://owasp.org/www-project-application-security-verification-standard/)
- [Apple App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/), [Apple: age assurance updates](https://developer.apple.com/news/?id=2ezb6jhj)
- [Google Play: account deletion](https://support.google.com/googleplay/android-developer/answer/13327111), [AI-generated content](https://support.google.com/googleplay/android-developer/answer/14094294), [Age Signals](https://developer.android.com/google/play/age-signals), [age laws](https://support.google.com/googleplay/android-developer/answer/16569691)

**AI providers**

- [Gemini API terms](https://aistudio.google.com/docs/terms)
- [OpenAI: under-18 API guidance](https://developers.openai.com/api/docs/guides/safety-checks/under-18-api-guidance), [data residency](https://developers.openai.com/api/docs/guides/data-residency)
- [Anthropic: organisations serving minors](https://support.claude.com/en/articles/9307344), [data residency](https://platform.claude.com/docs/en/build-with-claude/data-residency)

**EU, UK, Switzerland**

- [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj), [the ePrivacy Directive](https://eur-lex.europa.eu/eli/dir/2002/58/oj), [the EU AI Act](https://eur-lex.europa.eu/eli/reg/2024/1689/oj), [the Digital Services Act](https://eur-lex.europa.eu/eli/reg/2022/2065/oj), [SCCs 2021/914](https://eur-lex.europa.eu/eli/dec_impl/2021/914/oj)
- [Adequacy decisions](https://commission.europa.eu/law/law-topic/data-protection/international-dimension-data-protection/adequacy-decisions_en), [the Latombe judgment](https://eur-lex.europa.eu/eli/C/2025/6610/oj)
- [EDPB: SCCs](https://www.edpb.europa.eu/topics/international-transfers-and-international-cooperation/standard-contractual-clauses_en), [EDPB DPIA template (2026)](https://www.edpb.europa.eu/system/files/2026-04/edpb_dpia_template_explainer_2026_v1_en.pdf)
- [European Parliament: Digital Omnibus on AI](https://www.europarl.europa.eu/legislative-train/package-digital-package/file-digital-omnibus-on-ai), [AI literacy FAQ](https://digital-strategy.ec.europa.eu/en/faqs/ai-literacy-questions-answers)
- [ICO: Data (Use and Access) Act 2025](https://ico.org.uk/about-the-ico/what-we-do/legislation-we-cover/data-use-and-access-act-2025/), [the Act, Part 5](https://www.legislation.gov.uk/ukpga/2025/18/part/5), [the ICO fee](https://ico.org.uk/for-organisations/data-protection-fee/), [the Children's code](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/childrens-information/childrens-code-guidance-and-resources/)
- [FDPIC: representatives (Art. 14 FADP)](https://www.edoeb.admin.ch/en/representatives-in-accordance-with-article-14-fadp)

**India**

- [PIB: DPDP Rules backgrounder](https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf), [MeitY data protection framework](https://www.meity.gov.in/data-protection-framework)
- [CERT-In Directions (April 2022)](https://www.cert-in.org.in/PDF/CERT-In_Directions_70B_28.04.2022.pdf)
- Secondary: [DPDP Rules text and notes](https://dpdpa.com/dpdparules/rule10.html), [AZB: the phased rollout](https://www.azbpartners.com/bank/indias-digital-personal-data-protection-act-phased-rollout-and-key-compliance-milestones/), [Nishith Desai: CERT-In FAQs](https://nishithdesai.com/research-and-articles/hotline/technology-law-analysis/cert-in-releases-faqs-explaining-the-direction-on-cybersecurity-6139), [Is the Board operational?](https://indiadatalaw.org/is-the-board-operational/)

**United States, Canada, Mexico**

- [COPPA Rule amendments, 90 FR 16918](https://www.govinfo.gov/content/pkg/FR-2025-04-22/html/2025-05904.htm), [FTC COPPA FAQ](https://www.ftc.gov/business-guidance/resources/complying-coppa-frequently-asked-questions), [COPPA Safe Harbor](https://www.ftc.gov/safe-harbor-program)
- [Health Breach Notification Rule](https://www.federalregister.gov/documents/2024/05/30/2024-10855/health-breach-notification-rule)
- [Ninth Circuit: California AADC (2026-03-12)](https://cdn.ca9.uscourts.gov/datastore/opinions/2026/03/12/25-2366.pdf), [NY Child Data Protection Act](https://ag.ny.gov/child-data-protection-act-guidance)
- [OPC: breaches](https://www.priv.gc.ca/en/privacy-topics/business-privacy/breaches-and-safeguards/privacy-breaches-at-your-business/gd_pb_201810/), [Mexico's federal law](https://www.diputados.gob.mx/LeyesBiblio/ref/lfpdppp.htm)
- Secondary: [IAPP: state laws in 2026](https://iapp.org/news/a/new-year-new-rules-us-state-privacy-requirements-coming-online-as-2026-begins), [FPF: app store acts](https://fpf.org/blog/comparing-enacted-app-store-accountability-acts/), [Gowling: Bill C-36](https://gowlingwlg.com/en/insights-resources/articles/2026/understanding-bill-c36), [Hunton: California SB 446](https://www.hunton.com/privacy-and-cybersecurity-law-blog/california-updates-data-breach-notification-timeline-requirements)

**Brazil and South America**

- [Law 15.211/2025 (ECA Digital)](https://www2.camara.leg.br/legin/fed/lei/2025/lei-15211-17-setembro-2025-797997-normaatualizada-pl.html), [Chile's Law 21.719](https://www.bcn.cl/balance-legislativo/detalle/ficha_LEY_21719_2024-12-13), [Brazil's AI bill](https://www25.senado.leg.br/web/atividade/materias/-/materia/157233)
- Secondary: [Mayer Brown: ECA Digital enforcement](https://www.mayerbrown.com/pt/insights/publications/2026/04/enforcement-of-brazils-eca-digital-introduces-new-obligations-for-companies), [Mayer Brown: Brazil's SCCs](https://www.mayerbrown.com/en/insights/publications/2025/08/end-of-grace-period-implementation-of-brazils-standard-contractual-clauses-in-international-transfers-of-personal-data), [Garrigues: Chile's new start date](https://www.garrigues.com/node/16427)

**Asia-Pacific**

- [OAIC: Children's Online Privacy Code](https://www.oaic.gov.au/news/media-centre/landmark-code-sets-new-standard-for-childrens-online-privacy), [PDPC: children's guidelines](https://www.pdpc.gov.sg/organisations/regulations-decisions/regulatory-guidance/advisory-guidelines-on-the-pdpa-for-childrens-personal-data-in-the-digital-environment), [NZ: IPP3A](https://www.privacy.org.nz/resources-and-learning/a-z-topics/ipp3a/)
- Secondary: [PwC Japan: APPI amendment](https://www.pwc.com/jp/en/knowledge/news/legal-news/legal-20260827-6.html), [EY Vietnam: Decree 356](https://www.ey.com/en_vn/technical/tax/tax-and-law-updates/legal-alert-march-2026-decree-no-356-2025-nd-cp-providing-detailed-guidance-for-implementation-of-personal-data-protection-law), [PwC Indonesia: GR 33/2026](https://www.pwc.com/id/en/pwc-publications/services-publications/digital-publications/government-regulation-33-2026-personal-data-protection.html), [Sri Lanka: the PDPA's start](https://www.ft.lk/front-page/Data-protection-compliance-regime-takes-effect-on-1-Jan-2027/44-795776)

**The rest of the `eu` location, and the Middle East** (secondary)

- [KVKK](https://www.kvkk.gov.tr/Icerik/6647/), [Information Regulator (South Africa)](https://inforegulator.org.za/wp-content/uploads/2025/08/Fact-Sheet-on-security-compromises-2.pdf), [NDPC: GAID 2025](https://ndpc.gov.ng/wp-content/uploads/2026/01/NDP-ACT-GAID-2025-MARCH-20-1.pdf), [ODPC: children's data](https://www.odpc.go.ke/wp-content/uploads/2025/11/ODPC-–-Guidance-Note-for-Processing-Childrens-Data.pdf), [US Commercial Service: Kazakhstan](https://www.trade.gov/country-commercial-guides/kazakhstan-digital-economy)
- [Latham: UAE Child Digital Safety Law](https://www.lw.com/en/insights/uaes-child-digital-safety-law-what-every-digital-platform-and-isp-should-know), [Clyde & Co: SDAIA overseas registration](https://www.clydeco.com/en/insights/2026/10/sdaia-opens-controller-registration-for-overseas-o), [CMS: Egypt's regulations](https://cms.law/en/are/legal-updates/egypt-s-pdpl-executive-regulations-issued-one-year-compliance-countdown-begins), [Library of Congress: Israel's Amendment 13](https://www.loc.gov/item/global-legal-monitor/2025-11-17/israel-amendment-to-privacy-protection-law-goes-into-effect/)
