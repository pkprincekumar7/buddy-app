# Data residency — where personal data is stored and processed

The residency matrix for production-readiness review item PRIV-03: each kind of personal data,
where it's stored, who else processes it, and in which region. It describes the code and
configuration **as they are today**, then what changes later. Legal steps (contracts, transfer
basis, privacy policy) are listed at the end; they're the owner's to complete, not code.

## Today's setup, in one paragraph

stg and prod are **served from ap-south-1 (Mumbai) only** (`shared/routing.json` `served_from`,
DEC-01): every user, whatever their country, is handled there, and each environment has **one
Atlas M10 cluster in ap-south-1**, reached privately (PrivateLink, DEC-02). So every user's app data
is stored in India. Sign-in is the exception: each location's Amazon Cognito user pool is in
that location's own region (eu users' credentials in eu-west-1, us and br in us-east-1), whichever
region serves the API ([cognito-auth-plan.md](cognito-auth-plan.md) 2). Each account still records its own `location` (`in`, `apac`, `me`, `eu`,
`us`, `br`), and every document carries it, ready for per-location storage. dev and sbx
run in three regions, each against its own Atlas M0 cluster in ap-south-1, with test data only.

## The matrix (stg and prod)

When a backend service is added, the `add-backend-service` Claude skill (`.claude/skills/`) asks
for this page to be updated. Here, that means a row for any personal data the new service stores
or copies, with its database and region. Nothing checks that the row was written, and
`scripts/check-skill-paths.py` only fails if this file moves. So keep this page at
`docs/data-residency.md`, or fix the skill in the same change.

| Data | Where it's stored | Region | Also processed by | Notes |
|---|---|---|---|---|
| Sign-in credentials: email, `email_verified`, the `uid` (`custom:uid`), `custom:onboarded`, the password verifier, passkeys, MFA settings, linked Google identities | Amazon Cognito, the user pool of the user's location | The pool's own region: `in`, `apac`, `me` in ap-south-1; `eu` in eu-west-1; `us`, `br` in us-east-1 (also in stg and prod, where the backend runs in ap-south-1 only) | Amazon SES in the same region (invitation, password and verification emails); Google, for a linked Google sign-in | No names, address or country in Cognito ([cognito-auth-plan.md](cognito-auth-plan.md) 2.1). AWS-owned encryption key; no replicas (decision 5); WAF in stg and prod. A deleted account's Cognito user is deleted with it (4.9) |
| Parent account record: email, country, `location`, `locked`, consents, adult confirmation, dates, the open deletion | Atlas M10, `users` database (`accounts`) | ap-south-1 | — | The email is unique within a location, as in its pool. Deleted with the account |
| Deletion ledger: the `uid`, location and time of each account deletion | S3, the identity stack's ledger bucket (Object Lock, governance) | The pool's own region | — | No email or name. Kept at least as long as the oldest Atlas backup, so a restore can't bring an erased account back ([cognito-auth-plan.md](cognito-auth-plan.md) 4.9) |
| Audit trail of denials: `actor_id`, `check`, `subject_id`, status, method, route, `request_id`, `source_ip` | CloudWatch Logs, the service's own log group | The region serving the request (ap-south-1 in stg and prod) | — | Ids only, never values (`backend/common/audit.py`). Kept for the log group's retention |
| Cognito trigger logs: the pool, the trigger source and the outcome | CloudWatch Logs, `/<app>/<env>/identity/<trigger>` | The pool's own region | — | Never an email or a token |
| Parent profile: first, middle and last name, address lines, preferences | Atlas M10, `users` database | ap-south-1 | — | Deleted with the account; never logged. Exported by `GET /users/me/export` ([cognito-auth-plan.md](cognito-auth-plan.md), 4.6), from the user's own region: built, not yet applied |
| Child profile: name, age, gender, school, emoji avatar, progress | Atlas M10, `children` database | ap-south-1 | — | Each circle service (onboarding, discover, grow, transform, release) keeps a copy of the name, age and gender in its `child_access` |
| Child photos (avatar, 90-day plan photos) | S3 uploads bucket | ap-south-1 | — | Read through short-lived presigned URLs only; HTTPS-only bucket policy (TF-05) |
| Onboarding answers (the seven questions about the child) | Atlas M10, `onboarding`, plus local copies in the circles that use them | ap-south-1 | LLM provider (below) | |
| Personality, growth areas, plans, observations | Atlas M10, `discover`, `grow`, `transform`, `release` | ap-south-1 | LLM provider (below) | Generated text about the child |
| Child view: stars, moods and notes, game times, shown wins (`kid_activity`); intros played (`child_intros`); quest counts (`kid_quests`); world scores (`world_runs`) | Atlas M10, `children`, `transform`, `grow` | ap-south-1 | LLM provider, world scores only (below) | What the child does in child view, on the parent's account. Only the world scores reach an LLM: the child's latest world run feeds grow's recommendations prompt, and its `child_games` lines go to Release. Mood notes are the child's own words and never logged. Deleted with the child (the 30-day purge) and with the account; in the backups below |
| **Generation prompts** | Not stored by the app | — | **OpenAI, Anthropic or Google (Gemini)**, global endpoints | Built on the server from the rows above: the child's **first name, age, pronouns**, onboarding answers, personality summary, growth-area answers and world-run game scores. No email, address or parent name |
| **Voice recordings** (speech-to-text) | Not stored by the app | — | **OpenAI** (`whisper-1`), global endpoint | Sent as `recording.<ext>`, the parent's filename dropped; up to 10 MB |
| Google Sign-In | — | — | Google | Only when a parent signs in with Google: Google verifies the ID token |
| Events between services (SNS/SQS) | AWS SNS/SQS, encrypted | ap-south-1 | — | Ids and the fields other services copy. Queues keep a message 7 days, DLQs 14. Each service's `outbox` keeps a published payload 7 days, `inbox` 15, `tombstones` 30 |
| Cache and rate limits | Valkey (ElastiCache) | ap-south-1 | — | Rate-limit counters by user id or client IP (IPv6 by /64), the hourly LLM limit by user id; no account state |
| Application logs | CloudWatch Logs | ap-south-1 | — | Access lines carry a hashed `user` (`user_hash`); a few operational lines carry the raw user id (e.g. `shared.apk.link`, `users.deletion.stuck`). No names, emails or answers (PRIV-01). 30 days in stg, 90 in prod |
| Traces | AWS X-Ray, through the OpenTelemetry collector | ap-south-1 | — | Errors, slow requests and a sample; no request bodies |
| ALB access logs | S3 regional logging bucket | ap-south-1 | — | Client IP, path, user agent |
| WAF logs (prod) | S3 global logging bucket | us-east-1 | — | Blocked or counted requests only; `Authorization` and `Cookie` redacted; deleted after 90 days (SEC-02) |
| Edge request handling | CloudFront and Lambda@Edge: the JWT check on `/api/*` | Edge locations worldwide | — | Requests pass through the nearest edge. The JWT check verifies the access token there (with each pool's public keys, read at plan time) and routes it to the region of its pool; it stores nothing and logs no personal data, only the reason for a 503 (a pool or a region) |
| Web sign-in tokens (access and refresh tokens, the location) | The browser's HttpOnly cookies (`__Host-access`, `__Secure-refresh`; `__Host-loc`, not HttpOnly), set by the edge's token handler on `/auth/*` | The user's browser; the token handler runs at the nearest edge and talks to the pool's region | Amazon Cognito, the pool of the user's location (code exchange, refresh, revocation) | Built in phase 2b; the web app moves to it in phase 2c ([cognito-auth-plan.md](cognito-auth-plan.md) 5.1). The handler stores nothing and logs only the location and the error, never a token or an email; its logs are in CloudWatch in the edge's region. The mobile app keeps its tokens in the Keychain or Keystore (Amplify, phase 2d) |
| Database backups | Atlas Cloud Backup | ap-south-1, plus the snapshot-copy region | — | The copy region is a choice: **ap-south-2 (Hyderabad)** keeps backups in India; another country's region moves them abroad (`docs/infra-operations.md`, "Atlas clusters") |

dev and sbx: the same services and stores, test data only, in the region that serves each
location (ap-south-1, eu-west-1 or us-east-1), with each environment's database on its own Atlas M0 in ap-south-1.

## What leaves India today

1. **Generation prompts and voice recordings** go to the AI providers' global endpoints (mostly
   US-based), for every user. This doesn't depend on where the database is.
2. **WAF logs** (blocked requests, redacted) are stored in us-east-1.
3. **Backup copies**, if their copy region is outside India.
4. **Sign-in data of `eu`, `us` and `br` users**, by design: their Cognito pools, SES and
   deletion ledgers are in eu-west-1 and us-east-1, in their own jurisdictions.
5. Requests briefly pass through CloudFront's edge locations wherever the user is, where the
   JWT check and the web token handler run.

Everything else stays in ap-south-1.

## Later: per-location storage

When users outside India are served from their own regions (DB-01 Stage 2: one cluster per
region, decided 2026-12-30, DB-01 "Option B" and [cognito-auth-plan.md](cognito-auth-plan.md), 2.3,
its code built in phase 5; the clusters are still to be made), remove stg and prod from
`served_from` and apply their other regions. Today's ap-south-1 cluster stays, and the rows of
`eu`, `us` and `br` users written there in the meantime are moved to their region's cluster, with
their objects in the ap-south-1 uploads bucket, then deleted from ap-south-1. The steps are the
runbook, [GLOBAL_ROUTING_MONGO_ATLAS.md](../GLOBAL_ROUTING_MONGO_ATLAS.md). After the move,
update this matrix (the stored-data rows by location), and note that the ap-south-1 cluster's
backups still hold the moved rows until their retention passes. Each new cluster's snapshot copy,
if on, goes to a region in the same jurisdiction (eu-west-1 → an EU region, us-east-1 → a US
region).
Prompts and recordings still go to the providers unless each location gets a provider with in-region
processing (for example Azure OpenAI or Amazon Bedrock in that region), chosen per location.

## For the owner: legal and contract steps (not code)

- [ ] **Processing agreements** with OpenAI, Anthropic and Google, with zero data retention where they offer it, since children's data reaches them.
- [ ] **The law that applies to your users.** For users in India, the Digital Personal Data Protection Act 2023: verifiable parental consent for anyone under 18, no tracking or targeted advertising of children, and transfers abroad allowed except to countries the government restricts. For EU users stored in India, GDPR needs a transfer basis (typically Standard Contractual Clauses plus a transfer risk assessment) and parental consent for children (Article 8). For US children under 13, COPPA.
- [ ] **Privacy policy** saying where data is stored (India), which processors receive it (the AI providers, Google Sign-In, AWS, MongoDB Atlas) and why.
- [ ] Have someone qualified review this matrix and the above before launch.

Related: [production-readiness-review.md](production-readiness-review.md) (PRIV-01, PRIV-02, PRIV-03, DB-01, DEC-01, DEC-02), [infra-architecture-multi-region.md](infra-architecture-multi-region.md).
