# Data residency — where personal data is stored and processed

The residency matrix for production-readiness review item PRIV-03: each kind of personal data,
where it's stored, who else processes it, and in which region. It describes the code and
configuration **as they are today**, then what changes later. Legal steps (contracts, transfer
basis, privacy policy) are listed at the end; they're the owner's to complete, not code.

## Today's setup, in one paragraph

stg and prod are **served from ap-south-1 (Mumbai) only** (`shared/routing.json` `served_from`,
DEC-01): every user, whatever their country, is handled there, and each environment has **one
Atlas M10 cluster in ap-south-1**, reached privately (PrivateLink, DEC-02). So every user's data
is stored in India. Each account still records its own `location` (`in`, `apac`, `me`, `eu`,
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
| Parent account: email, password hash (bcrypt), role, country, `location`, sessions | Atlas M10, `auth` database | ap-south-1 | — | The email is stored only in the `auth` collection. Auth's `email_index` keys it by an HMAC; `allowed_emails` keeps an HMAC plus an `email_hint` |
| Audit trail: `actor_id`, `subject_id`, `source_ip`, route, names of changed fields | Atlas M10, `auth` database (`audit`) | ap-south-1 | — | Field names only, never their values. Deleted after 365 days (TTL index) |
| Parent profile: first, middle and last name, address lines, preferences | Atlas M10, `users` database | ap-south-1 | — | Deleted with the account; never logged. No account export exists yet: it is planned in [cognito-auth-plan.md](cognito-auth-plan.md), 4.6 |
| Child profile: name, age, gender, school, emoji avatar, progress | Atlas M10, `children` database | ap-south-1 | — | Each circle service (onboarding, discover, grow, transform, release) keeps a copy of the name, age and gender in its `child_access` |
| Child photos (avatar, 90-day plan photos) | S3 uploads bucket | ap-south-1 | — | Read through short-lived presigned URLs only; HTTPS-only bucket policy (TF-05) |
| Onboarding answers (the seven questions about the child) | Atlas M10, `onboarding`, plus local copies in the circles that use them | ap-south-1 | LLM provider (below) | |
| Personality, growth areas, plans, observations | Atlas M10, `discover`, `grow`, `transform`, `release` | ap-south-1 | LLM provider (below) | Generated text about the child |
| Child view: stars, moods and notes, game times, shown wins (`kid_activity`); intros played (`child_intros`); quest counts (`kid_quests`); world scores (`world_runs`) | Atlas M10, `children`, `transform`, `grow` | ap-south-1 | LLM provider, world scores only (below) | What the child does in child view, on the parent's account. Only the world scores reach an LLM: the child's latest world run feeds grow's recommendations prompt, and its `child_games` lines go to Release. Mood notes are the child's own words and never logged. Deleted with the child (the 30-day purge) and with the account; in the backups below |
| **Generation prompts** | Not stored by the app | — | **OpenAI, Anthropic or Google (Gemini)**, global endpoints | Built on the server from the rows above: the child's **first name, age, pronouns**, onboarding answers, personality summary, growth-area answers and world-run game scores. No email, address or parent name |
| **Voice recordings** (speech-to-text) | Not stored by the app | — | **OpenAI** (`whisper-1`), global endpoint | Sent as `recording.<ext>`, the parent's filename dropped; up to 10 MB |
| Google Sign-In | — | — | Google | Only when a parent signs in with Google: Google verifies the ID token |
| Events between services (SNS/SQS) | AWS SNS/SQS, encrypted | ap-south-1 | — | Ids and the fields other services copy. Queues keep a message 7 days, DLQs 14. Each service's `outbox` keeps a published payload 7 days, `inbox` 15, `tombstones` 30 |
| Cache and rate limits | Valkey (ElastiCache) | ap-south-1 | — | Authorization cache by user id; rate-limit counters by user id or client IP (IPv6 by /64) |
| Application logs | CloudWatch Logs | ap-south-1 | — | Access lines carry a hashed `user` (`user_hash`); a few operational lines carry the raw user id (e.g. `shared.apk.link`, `auth.deletion.stuck`). No names, emails or answers (PRIV-01). 30 days in stg, 90 in prod |
| Traces | AWS X-Ray, through the OpenTelemetry collector | ap-south-1 | — | Errors, slow requests and a sample; no request bodies |
| ALB access logs | S3 regional logging bucket | ap-south-1 | — | Client IP, path, user agent |
| WAF logs (prod) | S3 global logging bucket | us-east-1 | — | Blocked or counted requests only; `Authorization` and `Cookie` redacted; deleted after 90 days (SEC-02) |
| Edge request handling | CloudFront and Lambda@Edge | Edge locations worldwide | — | Requests pass through the nearest edge; the validator logs no personal data |
| Database backups | Atlas Cloud Backup | ap-south-1, plus the snapshot-copy region | — | The copy region is a choice: **ap-south-2 (Hyderabad)** keeps backups in India; another country's region moves them abroad (`docs/infra-operations.md`, "Atlas clusters") |

dev and sbx: the same services and stores, test data only, in the region that serves each
location (ap-south-1, eu-west-1 or us-east-1), with each environment's database on its own Atlas M0 in ap-south-1.

## What leaves India today

1. **Generation prompts and voice recordings** go to the AI providers' global endpoints (mostly
   US-based), for every user. This doesn't depend on where the database is.
2. **WAF logs** (blocked requests, redacted) are stored in us-east-1.
3. **Backup copies**, if their copy region is outside India.
4. Requests briefly pass through CloudFront's edge locations wherever the user is.

Everything else stays in ap-south-1.

## Later: per-location storage

When users outside India are served from their own regions (DB-01 Stage 2: an Atlas Global
Cluster sharded by `location`, the decision today; or, once the Cognito plan has removed the shared
auth collections, one cluster per region, under consideration: DB-01 "Option B" and
[cognito-auth-plan.md](cognito-auth-plan.md), 2.3), remove stg and prod from `served_from` and apply
their other regions. The Global Cluster is a new database: each user's rows are written to their
location's zone from the start, because every row carries `location`. With one cluster per region,
today's ap-south-1 cluster stays, and the rows of `eu`, `us` and `br` users written there in the
meantime are moved to their region's cluster, with their objects in the ap-south-1 uploads bucket.
Prompts and recordings still go to the providers unless each location gets a provider with in-region
processing (for example Azure OpenAI or Amazon Bedrock in that region), chosen per location.

## For the owner: legal and contract steps (not code)

- [ ] **Processing agreements** with OpenAI, Anthropic and Google, with zero data retention where they offer it, since children's data reaches them.
- [ ] **The law that applies to your users.** For users in India, the Digital Personal Data Protection Act 2023: verifiable parental consent for anyone under 18, no tracking or targeted advertising of children, and transfers abroad allowed except to countries the government restricts. For EU users stored in India, GDPR needs a transfer basis (typically Standard Contractual Clauses plus a transfer risk assessment) and parental consent for children (Article 8). For US children under 13, COPPA.
- [ ] **Privacy policy** saying where data is stored (India), which processors receive it (the AI providers, Google Sign-In, AWS, MongoDB Atlas) and why.
- [ ] Have someone qualified review this matrix and the above before launch.

Related: [production-readiness-review.md](production-readiness-review.md) (PRIV-01, PRIV-02, PRIV-03, DB-01, DEC-01, DEC-02), [infra-architecture-multi-region.md](infra-architecture-multi-region.md).
