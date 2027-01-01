# Backend design: the services, their data and how they talk

**Status:** built. The design of the backend services as they are (`backend/<service>/app/`, `backend/common/`, `infra-live-backend/terraform/`, `modules/`). Decisions taken are in section 17.
**Scope:** backend services that each own their code and their database: the user's account and profile, the child, each journey circle and a stateless shared service. Cross-service data moves by **events into local copies**. Each region keeps its own locations' data in its own Atlas cluster (section 14).

**Sign-in is Amazon Cognito's** ([cognito-auth-plan.md](cognito-auth-plan.md)): one user pool per location, and no `auth` service. This doc was the design of the split that first built an `auth` service (it was `docs/backend-design.md`). Phase 2a of that plan deleted the service; the sections about it (5, 6, 9, 10.1, 10.3, 11) now say what replaced it and point to the plan, and keep their numbers so the references elsewhere still hold.

Related: [cognito-auth-plan.md](cognito-auth-plan.md), [infra-operations.md](infra-operations.md#adding-a-backend-service), [getting-started.md](getting-started.md), [production-readiness-review.md](production-readiness-review.md) (DB-01 database plan, DB-02 connection budget).

**Section numbers are referenced elsewhere.** The Claude skills (`.claude/skills/`) cite them:
`add-backend-service` uses §7 (events, §7.4 for handlers safe to run twice), §10.3 (deletion) and
§13 (internal calls). `backend/CLAUDE.md` cites them too, in its headings ("Events (section 7)",
"Access policy (… 11.2)"), and so do code comments.
`scripts/check-skill-paths.py` (`./check.sh scripts`, and in CI) fails if this file moves, but not
if a section is renumbered or rewritten. So when you renumber a section, or change what §10.3
says, fix those in the same change: `grep -rn "backend-design" .claude/skills`, and the
headings of `backend/CLAUDE.md`.
Also, when a service is added, `add-backend-service` asks for this doc to be updated.

---

## 1. How the circles depend on each other

The seven circles are separate screens, but their AI generation reads earlier circles' data, and each unlocks only after the previous one:

| Circle | Its generation reads |
|---|---|
| Discover (personality) | Onboarding answers and traits |
| Grow (questions, life pathway, recommendations) | Personality traits, onboarding `strengths` / `hobbies`, growth answers |
| Transform (90-day plan, tracker) | Onboarding/discover `strengths`, growth data |
| Release (observations) | Onboarding answers, growth answers |
| All | The progress chain: profile → conversation → discover → grow → transform → release → connect |

These dependencies are why cross-service data moves by events into **local copies** (section 7), not by calls between services at request time.

---

## 2. Target shape

| Service | Owns | Runtimes (ECS services) |
|---|---|---|
| **users** | The account record (5.1), the user profile (names, address, preferences), invitations and account deletion; the Cognito admin calls | `users`, `users-worker` (outbox relay, deletion events and sweep, the inactive-account rule) |
| **children** | The child (name, age, gender, school, avatar) and **journey progress** | `children`, `children-worker` (events) |
| **onboarding** | Conversational onboarding: the seven answers (traits) and the conversation's progress. The profile step's data (name, age, gender, school, avatar) is the child itself, so children owns it. | `onboarding`, `onboarding-worker` (outbox relay, events; **no AI generation**) |
| **discover** | AI personality | `discover`, `discover-worker` |
| **grow** | Growth areas: questions, answers, recommendations, child activity | `grow`, `grow-worker` |
| **transform** | The Transform circle's page: the Life Pathway (milestones per completed growth area) and the 90-day plan (main page, tracking, 3-month plan, event, photos) | `transform`, `transform-worker` |
| **release** | Observations | `release`, `release-worker` |
| **connect** | Connect circle (future). Its page has no data of its own yet, so until it does, children records the visit (13.4) and no connect service, database or queue exists. | `connect`, `connect-worker` (when built) |
| **shared** | Stateless shared capabilities: speech-to-text (voice input is used by several circles) and app downloads. **No database.** Named `platform` in earlier drafts; renamed because a `platform` package shadows Python's standard library. | `shared` |

The `-worker` runtimes come from the same image as their service. They run AI generation, the outbox relay and event consumers, so slow LLM work never competes with page requests. Every service that owns data has one, because it must at least relay its own events and handle `user.deletion_requested`. Shared, which owns no data, doesn't.

```mermaid
flowchart LR
    browser["Browser / mobile app"] --> cf["CloudFront + Lambda@Edge<br/>(token check, routes by the token's pool)"]
    cf --> alb["Public ALB (per region)<br/>one path rule per service"]

    subgraph services["Services (each from its own image)"]
        users["users<br/>+ users-worker"]
        children["children<br/>+ children-worker"]
        onboarding["onboarding<br/>+ worker"]
        discover["discover<br/>+ worker"]
        grow["grow<br/>+ worker"]
        transform["transform<br/>+ worker"]
        release["release<br/>+ worker"]
        shared["shared<br/>(speech, downloads; HTTP only)"]
    end

    alb -->|"/api/v1/users/*"| users
    alb -->|"/api/v1/children, /children/*"| children
    alb -->|"/children/*/onboarding*"| onboarding
    alb -->|"/children/*/personality*"| discover
    alb -->|"/children/*/growth-areas*"| grow
    alb -->|"/children/*/transform*"| transform
    alb -->|"/children/*/observations*"| release
    alb -->|"/api/v1/speech/*, /downloads/*, /api/health"| shared

    subgraph mongo["MongoDB Atlas (one database per service, one DB user each)"]
        usersdb[("users DB<br/>accounts, users, outbox")]
        childrendb[("children DB")]
        onbdb[("onboarding DB")]
        discdb[("discover DB")]
        growdb[("grow DB")]
        transdb[("transform DB")]
        reldb[("release DB")]
    end

    users --- usersdb
    children --- childrendb
    onboarding --- onbdb
    discover --- discdb
    grow --- growdb
    transform --- transdb
    release --- reldb

    bus["One SNS topic per producing service, per env per region<br/>→ one SQS queue + DLQ per consumer"]
    services <-->|"publish via outbox / consume into local copies"| bus

    services -.->|"rate limits, LLM limit"| redis[("Valkey per region<br/>rate limits, leader locks")]
    users -.->|"admin calls"| cognito["Amazon Cognito<br/>one user pool per location"]

    cmap["Cloud Map DNS<br/>{service}.{app}-{env}.internal:8001"]
    services -.->|"read-through, confirm-before-deny, account export (direct to task IPs)"| cmap

    llm["LLM providers"]
    services -->|"generating workers, shared speech-to-text"| llm

    otel["otel-collector<br/>(shared, per region)"]
    services -.->|"OTLP traces"| otel
    otel -.-> xray["X-Ray"]
```

Labelled arrows from the public ALB are request routes (section 13.1). Each service box includes its worker, which runs from the same image. Plain lines to the databases show that each service uses only its own. The two-way arrow is events (section 7). Dotted arrows are Valkey (9.3), the Cognito admin calls (10.3), the internal calls (13.2) and traces (15.5).

### Components and flow (one region)

The same system as a request and event flow, for one environment in one backend region. Other regions repeat everything inside the "Backend region" box; MongoDB Atlas and the edge are shared.

```mermaid
flowchart TB
    user["Browser / mobile app"]

    subgraph edge["Edge (global)"]
        cf["CloudFront + WAF"]
        lae["Lambda@Edge<br/>token check, route by the token's pool"]
    end

    subgraph region["Backend region (e.g. ap-south-1)"]
        alb["Public ALB<br/>path rule per service, port 8000"]

        subgraph http["HTTP services (ECS Fargate)"]
            users["users"]
            children["children"]
            onboarding["onboarding"]
            discover["discover"]
            grow["grow"]
            transform["transform"]
            release["release"]
            shared["shared<br/>speech, downloads, /api/health"]
        end

        subgraph workers["Workers (same image as their service)"]
            circlew["users / children / onboarding /<br/>discover / grow / transform / release workers<br/>generation, outbox relay, consumers"]
        end

        cmap["Cloud Map DNS<br/>service.app-env.internal:8001"]
        redis[("Valkey<br/>rate limits, leader locks")]

        subgraph bus["Events"]
            sns["SNS topic per producer<br/>app-env-service-events"]
            sqs["SQS queue + DLQ<br/>per consuming service"]
        end

        otel["otel-collector"]
    end

    subgraph data["MongoDB Atlas (global)"]
        dbs[("One database per service<br/>data + outbox + jobs + local copies")]
    end

    llm["LLM providers"]
    obs["CloudWatch + X-Ray"]

    user -->|"1 HTTPS request"| cf
    cf --> lae
    lae -->|"2 to the user's home region"| alb
    alb -->|"3 route by path"| http

    http -->|"4 token check (the pool's JWKS), rate limits"| redis

    http -->|"5 read / write own DB, plus outbox row"| dbs

    http -.->|"6 sync only: read-through, confirm-before-deny, account export"| cmap

    dbs -->|"7 change stream: outbox rows for this region"| circlew
    circlew -->|"8 publish"| sns
    sns -->|"9 fan out by event_type filter"| sqs
    sqs -->|"10 long poll"| circlew
    circlew -->|"11 version-checked update of the local copy"| dbs

    circlew -->|"generation jobs"| llm
    shared -->|"speech-to-text"| llm

    sqs -->|"user.data_deleted to users-worker"| circlew

    http -.->|"OTLP traces"| otel
    circlew -.->|"OTLP traces"| otel
    otel -.-> obs
    http -.->|"logs, PutMetricData"| obs
    circlew -.->|"logs, PutMetricData"| obs
```

| Steps | Flow |
|---|---|
| 1–3 | A request goes through CloudFront and WAF, then Lambda@Edge checks the token and sends it to the user's home region. The ALB passes it to the service that owns the path (13.1). |
| 4 | Every service checks the Cognito access token itself, against its pool's keys (9.3); nothing is cached per user. Rate limits are counted in Valkey. |
| 5 | The service reads and writes only its own database. If others need to know about a change, it writes the change and an outbox row in one transaction (7.3). **The response goes back to the browser here.** |
| 6 | The few synchronous calls go directly to the callee's task IPs through Cloud Map, on port 8001: read-through on a missing copy, confirm-before-deny on a stale one, and the account export's calls to each service (7.5, 13.2). |
| 7–8 | The worker's relay sees this region's outbox rows and publishes each one to SNS. |
| 9–10 | SNS copies the message into every queue whose filter matches. Each consuming service's worker long-polls its own queue (7.2). |
| 11 | The consumer updates its local copy only if the event's version is newer, so a duplicate or late event changes nothing (7.4). Pages then read local data only. |
| Side flows | Generating workers and shared call the LLM providers (8). `users-worker` collects `user.data_deleted` confirmations and finishes deletions with Cognito (10.3). Traces go through the collector to X-Ray; logs and the 20 alarm metrics go straight to CloudWatch (15.5). |

### Ownership rules

- **A service never reads or writes another service's database.** For data it needs from elsewhere, it keeps a **local copy** fed by events. It calls another service's internal API only on a cache miss or a synchronous step of a saga.
- **One Atlas database user per service**, with access to its own database only.
- **One Secrets Manager secret and one ECS execution role per service** (section 15.1). No service holds a token signing key: Cognito signs the tokens. Only generating workers and shared (speech-to-text) get LLM provider keys.
- **Services import only `common`**, never each other. CI enforces this with `import-linter`.
- **`common` is the protocol layer, not shared business logic.** Services stay isolated in data, runtime and access; `common` is a library built into each image, never something they share while running. It holds only code that **must behave identically in every service**, where copies would drift into security holes or broken events:
  - the token check and the access policies;
  - the event envelope, outbox, versions, tombstones and topic check;
  - the internal-call client and service tokens;
  - telemetry, logging and metrics conventions.

  Code used by one service lives in that service, even if another might want it one day. Code used by a few (uploads; generation) is an **optional extra** that only those services install.
- **Rules for `common`:**
  - **Versioned:** each service pins an exact `common` version (`buddy-common[...]==X.Y.Z`). Images build `common` from the tree (`backend/Dockerfile`), so every pin must equal `common.__version__`: bumping `common` means bumping every service's pin (`backend/common/pyproject.toml`).
  - **Backward-compatible changes only,** like event schemas (7.8). A breaking change is a new function next to the old one, until every service has moved.
  - **No circle rules:** anything about one circle belongs in that circle.
  - **One owner and full test coverage:** a bug there affects every service, so every change is reviewed by its owner.

---

## 3. User and child ids — **decided: UUIDv4 strings**

The `uid` claim in the token, `_id` in `users.accounts` and `users.users`, and `user_id` everywhere else are the **same UUIDv4 string**, created by `users.invite` (10.1). Cognito's own `sub` is never used as the id ([cognito-auth-plan.md](cognito-auth-plan.md) 5.3). Children get UUIDv4 `child_id`s from the children service.

Why not `ObjectId`:
- **Less change:** the current ids, code and tests already use UUID strings.
- **No timestamp leak:** an `ObjectId`'s first 4 bytes are its creation time.

---

## 4. Conventions for every database

- **Shard-key-ready:** every per-user or per-child collection has `location` and a unique `{location: 1, _id: 1}` index, ready for Atlas Global Writes (section 14).
- **Validators:** each collection gets a `$jsonSchema` validator, so a buggy writer can't store a malformed document.
- **Timestamps:** MongoDB doesn't generate `created_at` / `updated_at`. The owning service sets them on insert and on every write.
- **`schema_version`** (int) on every document. Code can then handle old and new shapes side by side when a schema changes.
- **Per-child documents carry `user_id`, `child_id` and `location`.** A query filtered by all three returns nothing for someone else's child, so ownership checks cost no extra read (section 12.3).
- **Every service that publishes events** has an `outbox` collection (section 7.3), and every generating service a `jobs` collection (section 8). An `inbox` exists only where a consumer has a side effect that can't safely run twice (7.3).
- **Every event handler is safe to run twice** (7.4). That's what makes at-least-once delivery harmless without an inbox.

### 4.1 Shared collection shapes

These collections appear in several databases with the same shape. `common` owns their models, validators and indexes.

**`outbox`** (every service that publishes, 7.3):

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string (UUIDv4) | ✅ | The event id |
| `event_type` | string | ✅ | e.g. `child.changed`; the SNS filter attribute |
| `schema` | string | ✅ | e.g. `child.changed.v1` (7.8) |
| `aggregate_id` | string | ✅ | The record the event is about (child id, user id, …) |
| `location` | string | ✅ | Same as the record's, so the relay and account deletion find it by location, and the "change + outbox row" transaction stays in one region's cluster (7.3, section 14) |
| `version` | int | ✅ | The record's version after this write (7.4) |
| `payload` | object | ✅ | Only what consumers need (7.6) |
| `region` | string | ✅ | Region of the task that wrote it; each relay publishes only its own (7.3) |
| `traceparent` | string | — | Trace context, sent as an SNS message attribute (15.5) |
| `created_at` | date | ✅ | |
| `published_at` | date \| null | — | Set by the relay; TTL deletes the row 7 days later |

**`inbox`** (opt-in: only for a consumer whose handler can't safely run twice, 7.3). No service needs one yet:

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string (UUIDv4) | ✅ | The event id; a duplicate is skipped |
| `event_type` | string | ✅ | |
| `processed_at` | date | ✅ | TTL 15 days |

**`child_access`** (every circle; one per child, fed by `child.changed` and `child.deleted`, 7.7):

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string (UUIDv4) | ✅ | The child id |
| `user_id`, `location` | string | ✅ | Ownership check (12.3) |
| `name`, `age`, `gender` | | — | For page headings and generation prompts |
| `progress` | object | ✅ | Same shape as children's `progress`; unlock checks (12.4) |
| `confirmed` | object | — | `{<circle>: true}` for unlocks confirmed with the circle that owns them (confirm-before-deny, 7.5). Kept apart from `progress` and **never touches `version`**, which is children's counter. |
| `is_deleted` | bool | ✅ | |
| `version` | int | ✅ | Children's version; older events are ignored (7.4) |
| `updated_at` | date | ✅ | |

**`*_inputs`** (local copies of other circles' data, 7.7). Each is keyed by the child (`growth_inputs` by `{child_id}:{area_id}`), carries `user_id`, `location`, the owner's `version` and `updated_at`, and holds only these fields:

| Collection | `_id` | Fields | From |
|---|---|---|---|
| `onboarding_inputs` | child id | The seven answers: `strengths`, `hobbies`, `thinking_pattern`, `communication_style`, `energy_level`, `social_behaviour`, `emotional_behaviour` | `onboarding.conversation_completed`, `onboarding.answers_updated` |
| `personality_inputs` | child id | `traits` (summary), `strengths` | `discover.personality_finalised` |
| `growth_inputs` | `{child_id}:{area_id}` (one per area) | `child_id`, `area_id`, `area_name`, `answers`, `child_activity_results`, `recommendations`, `ai_three_month_recommendations`, `reflections`, `child_games` (what the Life Pathway and observation prompts need; the Life Pathway prefers the AI recommendations; `child_games` is the child's child view game results, the observations' child evidence) | `grow.area_completed`, `grow.area_updated` |

**`tombstones`** (every service that holds per-child or per-user data or copies; 7.4):

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string | ✅ | `child:<child_id>` or `user:<user_id>` |
| `location` | string | ✅ | |
| `version` | int | ✅ | The final version from `child.deleted`; for a user, the account record's `version` that `user.deletion_requested` carries |
| `deleted_at` | date | ✅ | TTL **30 days**, longer than SQS's retention (7 days on a queue, 14 on its DLQ) plus the DLQ redrive window |

Written in the same transaction as the deletion. Before any upsert of a copy, a read-through write, or storing a generation job's result, the service checks for a tombstone of that child or user, and drops the write if there is one.

**`guards`** (next to `tombstones`): one document per `child:<id>` / `user:<id>`, `{_id, location, touched_at}`, TTL 1 day after the last touch. MongoDB doesn't see a conflict between reading a tombstone that isn't there yet and writing it, so a copy write that checked "not deleted" could commit after the deletion and bring the copy back. Every write that checks tombstones (a copy, a job's start, a new child) and every tombstone write also write the key's guard in their transaction, so the two conflict and one runs again: it then sees the tombstone, or the deletion sees the copy.

**`jobs`** (every generating service: discover, grow, transform, release; section 8):

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string (UUIDv4) | ✅ | The job id the page polls |
| `user_id`, `child_id`, `location` | string | ✅ | |
| `type` | enum | ✅ | The service's own job types only (below). The API calls it `kind`, with a short name (`plan` for `generate_ninety_day_plan`, …). |
| `target` | object | — | Which of the service's own documents receives the result, e.g. `{area_id}` for grow |
| `status` | enum `pending` / `processing` / `completed` / `failed` | ✅ | The server validates and stores the result itself; no client step finalises it |
| `input_version` | int | ✅ | Version of the local inputs the prompt was built from |
| `llm_attempt`, `max_llm_attempts` | int | ✅ | Retries with backoff |
| `retry_after` | date | — | |
| `claimed_at` | date | — | Set when a worker takes the job |
| `claim_id` | string | — | New on every claim. Ending or retrying a job matches it, so a worker whose job was retaken (stale after 10 minutes) changes nothing. A job retaken more often than `max_llm_attempts` allows is failed instead of run again; a job whose processing crashes is failed at once |
| `error` | string | — | Short reason; never the prompt or user data |
| `created_at`, `updated_at` | date | ✅ | |
| `completed_at` | date | — | Set when the job ends as `completed` **or** `failed`; the TTL index deletes it 7 days later (section 14) |

**Region scope:** a region's workers claim only jobs whose `location` is in `locations_for_region(region)`, and the pending-job count is scoped the same way. Without it, every region would claim, and count, every region's jobs from the global database.

A job carries no prompt and no write target from the client: the server builds the prompt from its own data, and the job can write only to its own service's documents.

| Service | Job types |
|---|---|
| discover | `generate_personality_analysis` |
| grow | `generate_growth_parent_questions`, `generate_recommendations` |
| transform | `generate_life_pathway`, `generate_ninety_day_plan`, `generate_event_tracker` |
| release | `generate_observations` |

---

## 5. Accounts and users

### 5.1 `users.accounts` — the account record

Cognito holds the credentials (password, Google link, MFA), in the user's own location's pool. The `users` service keeps one record per account, in the user's region's cluster (`backend/users/app/store.py`):

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string (UUIDv4) | ✅ | The `uid`, in every token as the `uid` claim ([cognito-auth-plan.md](cognito-auth-plan.md) 5.3); not Cognito's `sub` |
| `location` | string | ✅ | The pool the account is in. **Immutable**: moving a user means moving their documents |
| `email` | string | ✅ | The verified email, as in the pool. Unique per location; never logged |
| `username` | string \| null | ✅ | The Cognito username; null only between the record and `AdminCreateUser` (`users.invite`) |
| `locked` | bool | ✅ | Locked with `users.lock` (the user is disabled in Cognito) |
| `invited_at`, `onboarded_at` | date | ✅ | Sign-up is invite-only (plan 4.2); `onboarded_at` is the first-run step (4.8), also the token's `onboarded` claim |
| `country_code`, `adult_confirmed_at`, `consents`, `consent_withdrawals` | | — | The first-run step's answers and the evidence of each consent and withdrawal (4.8) |
| `last_seen_at`, `inactivity_warned_at`, `inactive_deletion_at` | date | — | The inactive-account rule (plan decision 11) |
| `deletion` | object | — | Set once deletion starts: who must confirm, who has, and whether the Cognito user is disabled (10.3) |
| `version`, `schema_version` | int | ✅ | |

### 5.2 What isn't stored any more

There are no sessions, refresh tokens, email lookup keys, allow-list, roles or permission cache: Cognito issues and revokes the tokens, sign-up is by invitation (`users.invite`), and every caller is a parent who reaches only their own data (11). The old `auth` database (`auth`, `sessions`, `email_index`, `allowed_emails`, `deletions`, `audit`, `admin_count`) is gone with the service.

### 5.3 `users.users` — profile

Users also has `outbox`, `tombstones` and `guards` (4.1): it publishes `user.data_deleted`.

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string (UUIDv4) | ✅ | The `uid`, as in `accounts` |
| `version` | int | ✅ | Incremented on every write (7.4) |
| `first_name` | string | ✅ | |
| `middle_name`, `last_name` | string | — | |
| `location` | string | ✅ | As in `accounts`; immutable |
| `preferences.tts_enabled` | bool | ✅ | Default `true` |
| `address_line_one` / `_two` / `_three` | string | — | Personal data: export, deletion, never logged |
| `created_at`, `updated_at`, `schema_version` | | ✅ | |

**Deliberately absent:**
- **`email`:** the account record (5.1) and the pool hold it, and no other service needs it.
- **`full_name`:** it isn't stored, returned by the APIs or put in tokens. The apps join the non-empty name parts with single spaces where they show a name; no service needs a full name.
- **`dark_mode`:** neither app reads or writes it: the web theme is locked to dark on purpose (`frontend/src/lib/theme.tsx`). Add it when theming is turned on.
- **`last_visited_path`:** nothing would read it, so it isn't stored and neither app writes it.

---

## 6. Email lookup with HMAC — removed

The `auth` service found an account by an HMAC of its email, with a pepper, so its lookup table held no plain email. With Cognito there's nothing to look up: an email is unique within its location's pool, and `users.accounts` keeps it in the user's own region's cluster, unique per location (5.1). The location comes first ([cognito-auth-plan.md](cognito-auth-plan.md) 4.1), so no cross-region lookup is needed, and there's no pepper to keep or rotate.

---

## 7. Events and local copies

### 7.1 Why

Each circle needs a few fields from earlier circles, and every service needs to know which children belong to whom. Calling the owner on every request would couple services at runtime: a grow outage would break transform's page. Instead:
- **Owners publish an event** whenever data that others rely on changes.
- **Consumers keep a local copy** of only the fields they need, in their own database.
- **Pages and generation read local data only.**

### 7.2 Transport: SNS + SQS per region

| Piece | Choice |
|---|---|
| Bus | **One SNS topic per producing service**, per environment per region (`{app}-{env}-{service}-events`): 8 topics. A service may publish only to its own topic, which IAM can enforce, unlike event types: SNS has no IAM condition on message attributes. |
| Who may publish what | Each event type has one producer (7.6), **except `user.data_deleted`**, which every service with user data publishes. For that one, `common.events` accepts any producer topic, and users takes the confirming `service` **from the `TopicArn`, never from the payload**, so grow can't confirm deletion on behalf of users. `common.events` rejects an event whose `event_type` doesn't belong to the topic it came from (the message's `TopicArn`), so a compromised service can't, for example, publish `user.deletion_requested` or `discover.completed`. For the check to hold: every subscription keeps **raw message delivery off** (the SNS envelope, with `TopicArn`, is delivered), and each queue's **queue policy** allows `sqs:SendMessage` only from its subscribed topic ARNs (`aws:SourceArn`), so nothing can put a forged envelope straight into a queue. |
| Per consumer | One **SQS queue per consuming service**, subscribed with a **filter policy** on `event_type`, plus a dead-letter queue (DLQ) after 5 failed attempts |
| Ordering | Not guaranteed (standard SNS/SQS). Consumers handle it with versions (7.4). |
| Region | Events are published and consumed in the region that handled the write. MongoDB is global, so the local copies a consumer writes are global too. Only Valkey is regional, and it holds nothing a request depends on but its rate limits (9.3). |
| Why not EventBridge or Kafka (MSK) | SNS+SQS is the simplest managed fan-out with per-consumer retries and DLQs. EventBridge adds routing features this design doesn't need. **MSK** charges for brokers by the hour: about $66 a month for the smallest 2-broker cluster, about $460 for 3 × `m5.large`, per region. So it's far more expensive until roughly 10M–100M monthly active users. It also has no built-in DLQ or filtering; its advantages are replay and per-partition ordering. Revisit it above about 1,000 events per second. `common.events` keeps the transport swappable. |

### 7.3 Reliable publishing: the outbox

A service must never save a change and then fail to publish its event, or the reverse.
1. **One transaction, one database:** the change and an `outbox` document `{_id: event_id, event_type, schema, payload, aggregate_id, location, version, region, traceparent, created_at, published_at: null}` (fields in 4.1) are written together. `region` is the AWS region of the task that handled the request.
2. **The relay** in the service's worker watches `outbox` (change stream, with a polling fallback), publishes to SNS and sets `published_at`. On a crash it publishes again, so delivery is **at least once**.
   - **Each region's relay handles only rows with its own `region`** (in the change-stream filter and the polling query). MongoDB is global, so without that filter every region's relay would see every region's outbox writes and publish each event once per region.
   - If a region is down, its unpublished rows wait. An operator can let another region's relay take them over by changing their `region`.
3. **`outbox` has a TTL index** on `published_at`: rows are deleted 7 days after publishing.

Consumers make duplicates harmless. The outbox and SQS both deliver **at least once**, so any event can arrive twice.
- **The rule: every handler is safe to run twice** (7.4). Then a duplicate changes nothing, and no extra bookkeeping is needed.
- **`inbox`, opt-in:** only for a handler with a side effect that can't be repeated safely, such as sending an email or notification, or incrementing a counter.
  - It's `{_id: event_id, event_type, processed_at}`, written in the same transaction as the handler's change. An event already there is acknowledged and skipped.
  - TTL of 15 days, longer than SQS keeps a message (7 days on a queue, 14 on its DLQ), so a redelivered message is always recognised.
  - Turned on per handler in `common.events`, e.g. `@consumer.handler("user.profile_updated", dedupe=True)`. That creates the collection in that service only.
  - **No service needs it yet.** Every handler in the event catalogue (7.6) is a version-checked upsert, a one-way flag, a set operation or a delete.

### 7.4 Versions and ordering

- Every event carries the owner's **`version`** for that record: a counter incremented on every write.
- A consumer applies an event only if its `version` is higher than the one stored on its local copy. Older or duplicate events are ignored.
- **Tombstones:** a deletion event carries the final version, and the consumer keeps a **tombstone** row after deleting its copy or data (4.1). A late update, a read-through or a finishing generation job for that child or user finds the tombstone and is dropped, so deleted data can't come back.

**Every handler is safe to run twice.** It must be one of these kinds, and a test replays each event twice to check it:

| Kind | Example | Why a duplicate is harmless |
|---|---|---|
| Version-checked upsert | Update `child_access` or `personality_inputs` from `child.changed` / `discover.personality_finalised` | Applied only if the event's `version` is newer than the stored one |
| One-way flag | Children sets `progress.discover = true` | Setting `true` again changes nothing |
| Set operation | Auth adds the service to `deletions.confirmed` (`$addToSet`) | A set can't hold the same value twice |
| Delete | A circle deletes a child's data on `child.deleted` | Deleting again finds nothing to delete |

- **Follow-up events only on a real change:** a handler publishes a follow-up event only if its update actually modified the document. For example, children publishes `child.changed` only when a flag goes from `false` to `true`, so a duplicate `discover.completed` doesn't create a second event.
- **One snapshot event per write:** when one write changes several things, the owner publishes **one** event with the whole current state, not one partial event per change. Two partial events would carry the same `version`, and because delivery isn't ordered, a consumer could apply one and drop the other as "not newer". Children, for example, publishes a single `child.changed` with every `child_access` field, including progress.
- **Anything else** (an email, a notification, a counter) uses the opt-in `inbox` (7.3).

**One event, end to end** (discover finishes a personality; grow and transform need it, and children later marks Discover done when the parent passes the reveal):

```mermaid
sequenceDiagram
    autonumber
    participant DW as discover-worker
    participant LLM as LLM provider
    participant DDB as discover DB
    participant SNS as SNS discover topic
    participant QG as SQS grow-events
    participant QT as SQS transform-events
    participant GW as grow-worker
    participant B as Browser
    participant DS as discover
    participant QC as SQS children-events
    participant CW as children-worker

    DW->>LLM: run the personality generation job (prompt built server-side)
    LLM-->>DW: analysis
    DW->>DDB: one transaction: validate + save personality (status ready), job done, outbox row (region = this region)
    DW->>DDB: relay: change stream sees the outbox row for my region
    DW->>SNS: Publish(event_type = discover.personality_finalised)
    DW->>DDB: set published_at
    SNS-->>QG: copy (filter matches)
    SNS-->>QT: copy (filter matches)
    Note over SNS: children and release aren't subscribed to discover.personality_finalised
    GW->>QG: long-poll ReceiveMessage
    GW->>GW: skip if version is not newer (duplicate or out of order)
    GW->>GW: update personality_inputs (version-checked upsert)
    GW->>QG: DeleteMessage
    B->>DS: parent passes the reveal splash: POST /children/{id}/personality/viewed
    DS->>DDB: one transaction: viewed_at (only if status is ready) + outbox discover.completed
    DS-->>B: 200
    DW->>SNS: relay publishes discover.completed
    SNS-->>QC: copy (filter matches)
    CW->>QC: long-poll ReceiveMessage
    CW->>CW: one transaction: progress.discover = true, plus outbox child.changed (full snapshot) only if the flag changed
    CW->>QC: DeleteMessage
    Note over QG,GW: on failure the message reappears after the visibility timeout, and after 5 tries it moves to the DLQ and an alarm fires
```

### 7.5 Missing or stale copies: read-through

The frontend never waits for events: an API call returns as soon as the service has saved its own data and outbox row, and events reach other services afterwards, usually within a second. A local copy can therefore be **missing** or **behind** for a moment, for example right after a child is created or a circle is completed.

**Missing copy:** for example, the onboarding page opens before the first `child.changed` has arrived.
1. The service calls the owner's internal API once (`GET /internal/children/{id}`, …).
2. It stores the result with the owner's `version`.
3. It continues. Later events with higher versions overwrite it.

**Stale copy: confirm before you deny.** A local copy may be used to **allow** something, but never on its own to **refuse** it, because a "no" may only mean the copy is behind.
1. If a check against a local copy would refuse the request (circle locked, item not found, not yet completed), the service asks the **owner of that fact** once, over Cloud Map (13.2).
2. If the owner says yes, the service records it and continues as if the copy had been current. **It doesn't overwrite the copy with the owner's version**, which counts something else: for an unlock it sets `child_access.confirmed.<circle> = true`, and for a missing copy it stores what read-through returned (step above). A later event with a higher version still applies normally.
3. Only a "no" from the owner returns the refusal (403, 404 or 409).
4. If the owner is unreachable, the service returns **503** with `Retry-After`, not the refusal, so a short outage doesn't show the parent a wrong "locked" screen. The frontend retries once, then shows a "try again" message.

This costs one internal call only in the rare case where the copy is behind; normal page loads still read local data only.

**Out of scope for this rule:**
- **Revocations** (lock, deletion) don't depend on local copies. Cognito disables the user and revokes their refresh tokens, and their access token expires within 5 minutes (9.3).
- **Stale "allow" answers** are accepted. For example, a child deleted a second ago may still pass a `child_access` check for that second. Its data is being deleted anyway, and only its own parent could make the request.
- **Display-only staleness**, such as Home's progress rings or another circle's summary a second behind, is accepted. The next load shows the update.

### 7.6 Event catalogue

| Event | Producer | Payload (beyond ids, `location`, `version`) | Consumers |
|---|---|---|---|
| `user.deletion_requested` | users | — | every service holding user data |
| `user.data_deleted` | each service | — (the confirming service is the producer topic it came from, 7.2) | users (deletion, 10.3) |
| `user.profile_updated` | users | `first_name`, `middle_name`, `last_name` | **Reserved, not published yet:** its only planned consumer is connect (display names), which doesn't exist. Publish it when connect is built. |
| `child.changed` | children | **The full `child_access` snapshot:** `user_id`, `name`, `age`, `gender`, `is_deleted` (soft delete, 10.2) and all seven `progress` flags. One event per write, whatever changed (7.4); there are no separate created / updated / progress events. | onboarding, discover, grow, transform, release (and connect once built): copies, unlock checks (12.4). Transform also clears Life Pathway milestones when `age` or `gender` differs from its copy. |
| `child.deleted` | children | `user_id` | every circle (delete that child's data; published by the purge, 30 days after the soft delete) |
| `onboarding.conversation_completed` | onboarding | `strengths`, `hobbies`, `thinking_pattern`, `communication_style`, `energy_level`, `social_behaviour`, `emotional_behaviour` (the seven answers; add new ones as optional fields, 7.8) | discover (starts the personality), grow, transform, release; children (progress) |
| `onboarding.answers_updated` | onboarding | the same seven answers | grow, transform, release. Not discover: the personality isn't regenerated when answers change (12.1). |
| `discover.personality_finalised` | discover | `traits` (summary), `strengths` | grow, transform (copies) |
| `discover.completed` | discover | — | children (progress): the parent has passed the reveal splash |
| `grow.area_completed`, `grow.area_updated` | grow | `area_id`, `area_name`, `answers`, `child_activity_results`, `recommendations`, `ai_three_month_recommendations`; optional `reflections`, `child_choices`, `child_games` (`area_updated` also when the AI recommendations of a completed area are generated) | transform (Life Pathway; an update clears that area's milestones), release |
| `grow.completed` | grow | — | children (progress) |
| `grow.world_played` | grow | `world` | children (child view: Grow done), published with the world run |
| `transform.completed` | transform | — | children (progress) |
| `transform.quest_logged` | transform | `interest`, `quest` | children (child view: the quest's star, Transform done), published with the counted quest log |
| `release.completed` | release | — | children (progress) |
| `connect.visited` | connect | — | **Reserved, not published yet:** children records the Connect visit itself until a connect service exists (13.4). |

**An event is published only once a service consumes it:** an outbox write and a publish with no subscriber cost something and help nothing. Reserved events stay in the catalogue so their names and payloads are agreed in advance.

**Payloads carry only what consumers need.** Each payload field is someone's local copy, so fewer fields means less duplicated personal data.

### 7.7 Local copies, service by service

| Service | Local copies (collection) | From |
|---|---|---|
| every circle | `child_access {_id = child id, user_id, location, name, age, gender, is_deleted, progress}` (fields in 4.1) | `child.changed`, `child.deleted` |
| discover | `onboarding_inputs` | `onboarding.conversation_completed` |
| grow | `onboarding_inputs`, `personality_inputs` | `onboarding.*`, `discover.*` |
| transform | `onboarding_inputs`, `personality_inputs`, `growth_inputs` | `onboarding.*`, `discover.*`, `grow.*` |
| release | `onboarding_inputs`, `growth_inputs` | `onboarding.*`, `grow.*` |
| children | (none; it owns progress and consumes completion events) | |

Local copies:
- are **read-only** for the consumer;
- are **deleted** on `child.deleted` and `user.deletion_requested`, leaving a tombstone so a late event or read-through can't recreate them (7.4, 4.1);
- follow the same encryption and retention rules as the source.

**How the circles feed each other:**

```mermaid
flowchart LR
    P["Profile (children) +<br/>Conversation (onboarding)"] --> D["Discover<br/>(personality)"]
    D --> G["Grow<br/>(growth areas)"]
    G --> T["Transform<br/>(90-day plan)"]
    T --> RL["Release<br/>(observations)"]
    RL --> C["Connect<br/>(future)"]

    P -. "onboarding.* events" .-> D
    P -. "onboarding.*" .-> G
    P -. "onboarding.*" .-> T
    P -. "onboarding.*" .-> RL
    D -. "discover.personality_finalised" .-> G
    D -. "discover.personality_finalised" .-> T
    G -. "grow.area_completed" .-> T
    G -. "grow.area_completed" .-> RL

    CH["children<br/>(child + progress)"]
    P -- "completed" --> CH
    D -- "completed" --> CH
    G -- "completed" --> CH
    T -- "completed" --> CH
    RL -- "completed" --> CH
    C -- "visited" --> CH
    CH -. "child.changed to every circle" .-> P
```

Solid arrows between circles are the order a parent goes through them. Dotted arrows are events feeding each circle's local copies. Arrows into children are progress updates (12.4). Children's `child.*` events go to every circle; only one arrow is drawn to keep the diagram readable.

### 7.8 Contracts

- Event schemas live in `backend/common/events/schemas/` as versioned JSON Schema, e.g. `child.changed.v1.json`.
- A **contract test** in CI checks that every producer emits valid payloads, and that every consumer handles every schema it subscribes to.
- **Changes are additive only:** add optional fields. A breaking change is a new event version (`.v2`) published alongside the old one until every consumer moves.
- This matters because deploys roll services out **in parallel**, so producers and consumers run different versions for a while.

---

## 8. AI generation

**Each circle owns its generation:** job types, prompt building, LLM calls and storing results all happen in its own service, in its own database.

| Part | How it works |
|---|---|
| Asking for a result | The browser asks for a result: `POST /api/v1/children/{id}/personality/generation`. The **server** builds the prompt from its own data plus its local copies. |
| Jobs | A `jobs` collection **per generating service**. A job can write only to its own service's collections. |
| One job at a time | An `active_job_id` / `active_jobs` field on the circle's own document (one job per type per child) |

Shared code in `common.generation`:
- the job model and queue (stored in the calling service's database);
- the LLM provider client and timeouts;
- the **per-user LLM rate limit in Redis** (keyed by `user_id`), so the hourly limit applies across every circle, not per service;
- a prompt-template helper.

Results are validated and stored **by the server** when the job completes (for example discover's `view_model`), so a client can't save arbitrary JSON into those fields.

**No endpoint takes a prompt.** Nothing sends raw prompts to the backend.

**LLM keys** are injected only into the workers of services that generate (discover, grow, transform and release; onboarding only collects answers), plus shared, whose speech-to-text uses OpenAI (`OPENAI_API_KEY`).

---

## 9. Sign-in, tokens and per-request checks

### 9.1 Sign-in and sessions

Amazon Cognito signs users in, issues the tokens and revokes them: [cognito-auth-plan.md](cognito-auth-plan.md) 4.3 (sign-in), 4.4 (refresh and sign-out) and 5.1 (the web token handler at the edge). No service sees a password.

### 9.2 Claims

The services read a Cognito **access token**: `iss` (which pool, and so which location), `client_id` (one of the environment's app clients), `token_use` (`access`), `exp` and `iat`, and the two claims the Pre token generation trigger adds, `uid` (5.1) and `onboarded` (plan 5.3). Emails and names are never in a token.

### 9.3 Per-request checks and Valkey

`common.cognito.CognitoAuthorizer` checks every request's token: the signature against its pool's JWKS, the issuer against `COGNITO_POOLS`, the client against `COGNITO_CLIENT_IDS`, `token_use` and the expiry. Nothing caches account state: a locked or deleted user loses access when their access token expires (5 minutes), and Cognito revokes their refresh tokens at once (`AdminUserGlobalSignOut`).

Valkey holds only ephemeral data: the rate-limit counters, the hourly LLM limit and leader locks.

- **Eviction:** none. `maxmemory-policy = noeviction` (`modules/redis`), so counters and locks are never evicted. A full Valkey refuses writes instead: the services count their limits per task, and the Valkey memory and valkey-degraded alarms fire.
- **ElastiCache RBAC users**, not a shared AUTH token: a user group on the replication group, one ElastiCache user per service, each with an access string limiting it to its own keys (`LIMITS:LIMITER/<service>/*`, `leader:<service>:*`, and for the generating services the shared `llm:hourly:*`) and to safe commands.
  - A replication group uses either an AUTH token or a user group, not both. So `modules/redis` sets `user_group_ids` (from `rbac_services`) instead of `auth_token`, with one `aws_elasticache_user` per service in an `aws_elasticache_user_group` (15.1).
  - **IAM authentication** for those users (Valkey 7+): each task gets a short-lived token from its task role, so there are no Valkey passwords to store or rotate.
- **When Valkey is unreachable,** rate limits fall back to per-task in-memory limits, and the cross-service hourly LLM limit becomes per task until it returns. The token check doesn't use Valkey.

---

## 10. Sagas

### 10.1 Invitation

Sign-up is invite-only ([cognito-auth-plan.md](cognito-auth-plan.md) 4.2): `users.invite` writes the account record (5.1), then creates the Cognito user in the location's pool (`AdminCreateUser`) and records its username. A failed step is retried by running it again; an email that still has an account or a Cognito user is refused. The first-run step (4.8) creates the profile.

### 10.2 Child deletion

`DELETE /api/v1/children/{id}`:
1. **Soft delete:** the children service sets `is_deleted` and publishes `child.changed` (with `is_deleted: true`). Each circle marks its `child_access` copy deleted, so the child disappears everywhere at once, but its data is kept for **30 days**.
2. **Purge:** after 30 days, the `children-worker` purge job hard-deletes the child, its avatar and its own outbox rows about the child, and publishes `child.deleted`.
3. **Each circle then deletes** its data for that child, plus its S3 objects (plan photos) and its outbox rows about the child (`child.deleted` rows stay), drops the child from its `child_access` copy and writes a tombstone. Pending or running generation jobs for that child are marked `failed` (`error: "cancelled"`), and a job that finishes later finds the tombstone and stores nothing.

There's no restore endpoint; within the 30 days, support can restore a child by clearing `is_deleted`. Account deletion (10.3) skips the 30 days and deletes everything at once.

### 10.3 Account deletion

`DELETE /api/v1/users/me`, run by the `users` service ([cognito-auth-plan.md](cognito-auth-plan.md) 4.9). The same steps start from `python -m users.delete`, from the inactivity rule, and from a `GET /api/v1/users/me` that finds the caller's Cognito user deleted (DeleteUser with their own token, 4.7; when it can't start, it logs `users.deletion.not_started`, the `users-deletion-not-started` alarm):
1. **Start (synchronous):**
   - `users` writes the user's entry in the region's deletion ledger (S3, Object Lock), so a restored backup can't bring the account back.
   - In one transaction in the user's region's cluster, it records the deletion on the account record (`deletion.expected` from `common.deletion.PARTICIPANTS`, `confirmed: []`) and puts `user.deletion_requested` in its outbox.
   - After the commit it disables the Cognito user and revokes their refresh tokens (`AdminDisableUser`, `AdminUserGlobalSignOut`), and returns **202**.
2. **Each service deletes** everything it holds for that user, including local copies, S3 objects and its own outbox rows about the user or their children (published rows keep their payloads for 7 days; `user.data_deleted` rows stay), cancels the user's pending generation jobs, and writes a `user:` tombstone. It then publishes `user.data_deleted` on its own topic, which tells `users` which service confirmed (7.2). Deleting twice is a no-op, so this is idempotent.
3. **`users-worker`** records each confirmation in `deletion.confirmed`. When `confirmed ⊇ expected`, it deletes the Cognito user (`AdminDeleteUser`), then, in one transaction, the profile and the account record, and writes the user's tombstone.
4. **A sweep every 10 minutes** retries a Cognito step that failed and logs `users.deletion.stuck` for a deletion older than 24 h (the `users-deletion-stuck` alarm). **The Cognito user goes last**, so a stuck deletion can still be resumed, and the disabled user can't sign in meanwhile.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant U as users
    participant L as deletion ledger (S3)
    participant UDB as users DB
    participant C as Cognito (the user's pool)
    participant UW as users-worker
    participant SNS as SNS / SQS
    participant SV as each service (children, circles)

    B->>U: DELETE /api/v1/users/me
    U->>L: put the ledger entry (uid, location, time)
    U->>UDB: one transaction: account.deletion, outbox user.deletion_requested
    U->>C: AdminDisableUser, AdminUserGlobalSignOut
    U-->>B: 202 Accepted
    UW->>SNS: relay publishes user.deletion_requested
    SNS-->>SV: deliver to every participant's queue
    SV->>SV: delete the user's data, local copies, S3 objects (idempotent)
    SV->>SNS: publish user.data_deleted on its own topic
    SNS-->>UW: deliver to users' queue
    UW->>UDB: add service to deletion.confirmed
    alt all expected services confirmed
        UW->>C: AdminDeleteUser
        UW->>UDB: one transaction: delete profile and account, write tombstone
    else older than 24 h
        UW->>UW: log users.deletion.stuck (alarm); the Cognito user is still disabled
    end
```

The `expected` list comes from one place, `common.deletion.PARTICIPANTS`. A test fails if a service with user data isn't on it.

---

## 11. Authorization: resource URLs and access policies

### 11.1 No role names in URLs

URLs name **resources**, and there are no roles ([cognito-auth-plan.md](cognito-auth-plan.md) 4.10, 4.12): every caller is a parent, and a route reaches only the caller's own data. There's no `/admin/` path and no admin API; the operator's tasks are one-off commands in the `users` image (`users.invite`, `users.lock`, `users.unlock`, the consent withdrawal).

| Resource | Endpoint | Policy |
|---|---|---|
| Own account, profile, preferences, export, deletion | `/api/v1/users/me…` | signed in (the first-run routes before onboarding) |
| A user's own data by id | `/api/v1/users/{user_id}/…` | `require_self` (anyone else's id: 404) |
| Children | `GET /api/v1/children`, `POST /api/v1/children`, `GET/PATCH/DELETE /api/v1/children/{id}` | own children |
| Circle data | `/api/v1/children/{id}/onboarding`, `/personality`, `/growth-areas…`, `/transform…`, `/observations` | own child |

### 11.2 How checks work

FastAPI **dependencies** (`Depends`), not Python decorators. Dependencies work with FastAPI's injection and show up in the OpenAPI docs.

- **`signed_in()`:** a valid token from a user who has done the first-run step; otherwise `403 onboarding_required`.
- **`signed_in_before_onboarding()`:** a valid token, before the first-run step too; for `users`' first-run and account routes only.
- **`require_self("user_id")`:** the path's user id is the caller's; anyone else gets **404**, not 403, so ids can't be probed.
- **Queries filter by the caller's own `{location, user_id}`**, so someone else's child is simply not found.
- **Deny by default:**
  - every service uses a router that refuses to register a route without a policy;
  - a test walks `app.routes` and fails if any route lacks one;
  - public routes (health, the APK link) declare `public`.

### 11.3 Audit

The policies write a denial to the audit trail (`common/audit.py`): the first-run step not done, or someone else's id.

| Field | Meaning |
|---|---|
| `actor_id` | Who called (their `uid`) |
| `check` | Which policy refused (`signed_in`, `self`) |
| `subject_id` | Whose data was asked for |
| `status` | The status returned |
| `method`, `route`, `request_id`, source IP (`CloudFront-Viewer-Address`) | Context |

- **Where:** a JSON line on the `buddy.audit` logger, so it goes to the service's own log group. Only ids are recorded. No dedicated audit log group is built.
- Cognito records sign-ins and account changes itself; the operator's commands log their own lines.

### 11.4 Admins

None. The operator runs the one-off commands above against an environment (`docs/infra-operations.md`); [cognito-auth-plan.md](cognito-auth-plan.md) 4.12 says how roles would come back if the app needed them.

---

## 12. Circle services

### 12.1 Data owned by each

| Service | Database: collections | Main fields |
|---|---|---|
| children | `children`: `children`, `child_intros`, `kid_activity`, `ai_reports`, `outbox`, `tombstones`, `guards` | `_id` (child id), `user_id`, `location`, `name`, `age`, `gender`, `school`, `avatar_id` (emoji avatar), `avatar_key` (S3 key of an uploaded photo), `progress {profile, conversation, discover, grow, transform, release, connect}`, `is_deleted`, `deleted_at`, `created_at`, `updated_at`, `version` |
| onboarding | `onboarding`: `conversations`, `child_access`, `outbox`, `tombstones`, `guards` | One `conversations` document per child, created when the chat is finished: the seven answers and the completion time (fields below) |
| discover | `discover`: `personalities`, `jobs`, `child_access`, `onboarding_inputs`, `outbox`, `tombstones`, `guards` | `view_model`, raw `analysis`, `status` (`generating` / `ready` / `failed`), `finalised_at` (fields below) |
| grow | `grow`: `growth_areas`, `world_runs`, `jobs`, `child_access`, `onboarding_inputs`, `personality_inputs`, `outbox`, `tombstones`, `guards` | Per area: answers, `parent_questions`, recommendations, child activity, status |
| transform | `transform`: `plans`, `kid_quests`, `jobs`, `child_access`, `onboarding_inputs`, `personality_inputs`, `growth_inputs`, `outbox`, `tombstones`, `guards` | **One document per child:** `ask`, `plan` (main page and 3-month plan), `track_steps`, `track_done`, `track_inputs`, `track_sittings`, `applied`, `act_inputs`, `act_counts`, `feedback`, `event_name`, `event_date`, `photos` (S3 keys) |
| release | `release`: `observations`, `jobs`, `child_access`, `onboarding_inputs`, `growth_inputs`, `outbox`, `tombstones`, `guards` | `source`, `items`, `watching`, `span`, `started_at`, `status`, `completed_at` (fields below) |
| connect | `connect` (when built) | TBD |

**Child data, and where it lives:**

| Data | Where and how | Why |
|---|---|---|
| Uploaded photo | `avatar_key` in children: the S3 key. The API returns a short-lived `avatar_url`, built on read. | The stored value is a key, not a URL, so the name says so |
| Creation time | `created_at`, in the API too; lists sort by `-created_at` | One name for one field |
| Onboarding completion | Onboarding's own `completed_at`, set **by the onboarding service** when the chat's answers are saved at the end. It publishes `onboarding.conversation_completed`, and children sets `progress.conversation`. | The client doesn't report its own completion |
| Onboarding stage | No phase field: children's `progress` says which stage a child is at. While the chat is in progress, its place is kept in the app. | A phase number would duplicate progress |
| `strengths` … `emotional_behaviour` | `conversations.answers` in onboarding, not on the child | The answers belong to the circle that collects them |
| Profile step | Children sets `progress.profile` itself, when `name`, `age` and `gender` are first all present after a create or update | The profile step's data is the child, so children can derive it without being told |
| Generation lock and results | An `active_job_id` / `active_jobs` field on each circle's own document; discover's server-side result (section 8) | The jobs lock and draft results belong to the circle that generates them |

**`children` database, `children` collection** (one document per child):

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string (UUIDv4) | ✅ | The child id; `child_id` everywhere else |
| `user_id` | string (UUIDv4) | ✅ | The parent; every query filters by it (12.3) |
| `location` | string | ✅ | Copied from the parent at create; immutable (it leads every index, section 14) |
| `name` | string, ≤ 255 | ✅ | |
| `age` | int | — | Required before `progress.profile` is set |
| `gender` | string | — | Required before `progress.profile` is set |
| `school` | string, ≤ 300 | — | |
| `avatar_id` | string, ≤ 100 | — | Emoji avatar (e.g. `capper-boy`). Mutually exclusive with `avatar_key`. |
| `avatar_key` | string | — | S3 key of an uploaded photo under `uploads/{location}/{child_id}/avatar/`. The API returns a short-lived `avatar_url` built from it. |
| `progress` | object | ✅ | `{profile, conversation, discover, grow, transform, release, connect}`, all bool, default `false`, one-way (12.4). `profile` is set by children itself; the rest follow each circle's completion event (connect: its visit event). |
| `is_deleted`, `deleted_at` | bool, date | — | Soft delete (10.2) |
| `created_at`, `updated_at`, `schema_version` | | ✅ | Conventions (section 4) |
| `version` | int | ✅ | Incremented on every write; carried by `child.changed` and `child.deleted` (7.4) |

Children also has `child_intros`, `kid_activity`, `ai_reports` (a parent's reports of AI content, `docs/compliance.md` C-22), `outbox` (7.3), `tombstones` and `guards` (4.1). It has no `jobs` (it generates nothing) and no `inbox` (its handlers are one-way flags, 7.4).

**`onboarding` database:**

| Collection | Holds |
|---|---|
| `conversations` | One document per child: the conversation (below) |
| `child_access` | Local copy of the child: `_id` (the child id), `user_id`, `location`, `name`, `age`, `gender`, `is_deleted`, `progress` (7.7) |
| `outbox`, `tombstones` | Events (7.3) and deletion markers (4.1) |

No `profiles` collection: the profile step's data is the child in children. No `jobs` collection: onboarding doesn't call the LLM; the personality analysis that follows the conversation is discover's job (section 8).

**`conversations` document:**

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string | ✅ | **The child id**, so the unique index `{location, _id}` also enforces one conversation per child (section 14) |
| `user_id`, `child_id`, `location` | string | ✅ | |
| `answers.strengths` | string[] | ✅ | Question 1 |
| `answers.hobbies` | string[] | ✅ | Question 2 |
| `answers.thinking_pattern` | string | ✅ | Question 3 |
| `answers.communication_style` | string | ✅ | Question 4 |
| `answers.energy_level` | string | ✅ | Question 5 |
| `answers.social_behaviour` | string | ✅ | Question 6 |
| `answers.emotional_behaviour` | string | ✅ | Question 7 |
| `completed_at` | date | ✅ | When the chat was finished; publishes `onboarding.conversation_completed` |
| `created_at`, `updated_at`, `schema_version`, `version` | | ✅ | Conventions; `version` is carried by `onboarding.*` events |

- **Saving: once, at the end.** The chat keeps the answers in the app while the parent goes through it. When the seventh is given, it sends all seven in one `PUT /api/v1/children/{id}/onboarding`. That's one call per conversation, not one per answer, and the document exists only once the conversation is complete, so there's no `in_progress` state on the server.
- **Leaving mid-chat:** the place is kept in the app. Nothing is stored on the server until the end, so another device starts the chat again.
- **Editing later:** sending all seven answers again after completion publishes `onboarding.answers_updated` with the new values. The personality isn't regenerated.
- **Validation:** the seven fields and their allowed values live in `onboarding`'s schema. Chat wording and UI stay in the clients.

**`discover` database, `personalities` collection** (one per child):

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string | ✅ | **The child id**: one personality per child, enforced by the `{location, _id}` unique index (section 14) |
| `user_id`, `child_id`, `location` | string | ✅ | |
| `status` | enum `not_started` / `generating` / `ready` / `failed` | ✅ | No document means `not_started`. The page shows "generating…" until `ready` |
| `view_model` | object | — | What the Discover page renders, **built and validated by the server** from the LLM output |
| `analysis` | object | — | The raw LLM output. Kept for support; never returned to clients |
| `source` | enum `llm` | ✅ | Where the personality came from |
| `active_job_id` | string | — | The jobs lock (one generation per child) |
| `finalised_at` | date | — | Publishes `discover.personality_finalised` |
| `viewed_at` | date | — | Set by `POST …/personality/viewed` when the parent passes the reveal splash, only if `status` is `ready`; publishes `discover.completed` |
| `created_at`, `updated_at`, `schema_version`, `version` | | ✅ | |

Discover also has `jobs`, `child_access`, `onboarding_inputs`, `outbox`, `tombstones`, `guards`.

**No regeneration:** a personality is generated once, from the answers at the end of the conversation. Changing an answer later doesn't regenerate it or mark it out of date, so Discover needs no extra screen for that. A new generation happens only after a failure, or after "Start over", which deletes the child.

**`grow` database, `growth_areas` collection** (one per child per area):

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string | ✅ | **`{child_id}:{area_id}`**: one document per child per area, enforced by the `{location, _id}` unique index (section 14) |
| `user_id`, `child_id`, `location` | string | ✅ | |
| `area_id` | string, ≤ 50 | ✅ | |
| `area_name` | string, ≤ 100 | ✅ | |
| `status` | enum `in_progress` / `completed` | ✅ | Always set |
| `step` | string, ≤ 100 | — | Wizard step while `in_progress` |
| `parent_questions` | object | — | Generated once per area (`generate_growth_parent_questions`) |
| `answers` | map of question id → string (≤ 1,000), ≤ 100 keys | ✅ | Parent's answers, keyed by ids from `parent_questions` |
| `child_activity` | object | — | `{selections: string[] ≤ 50, results: {summary ≤ 2,000, strengths ≤ 20, suggested_activities ≤ 20}}` |
| `recommendations` | string[], ≤ 50 | — | |
| `ai_three_month_recommendations` | array | — | Generated (`generate_recommendations`) and stored directly, with no staging field |
| `recommendations_run_at` | date or null | — | The `at` of the world run the recommendations were written from; null when the child hadn't played the area's world |
| `recommendations_input` | string | — | Hash of the answers and feedback the recommendations were written from; missing reads as not current |
| `child_games` | string[], ≤ 3 | — | That world run's games as `Played …` lines. Sent in grow's area events, never on the public area |
| `feedback` | string, ≤ 2,000 | — | |
| `active_jobs` | map of job type → job id | — | One generation per type per area |
| `completed_at` | date | — | Publishes `grow.area_completed`; the first one also `grow.completed` |
| `created_at`, `updated_at`, `schema_version`, `version` | | ✅ | |

Whole document ≤ 64 KB. Grow also has `world_runs`, `jobs`, `child_access`, `onboarding_inputs`, `personality_inputs`, `outbox`, `tombstones`, `guards`.

**`transform` database, `plans` collection** (one per child):

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string | ✅ | **The child id**: one plan per child (section 14) |
| `user_id`, `child_id`, `location` | string | ✅ | |
| `life_pathway` | map of area id → object | — | Life Pathway milestones per completed growth area, generated (`generate_life_pathway`). An area's entry is cleared when the child's `age` or `gender` changes or that area's answers change (`grow.area_updated`). It lives in transform because the Life Pathway page is the Transform circle's page. |
| `ask` | string, ≤ 2,000 | — | The parent's goal for the 90 days |
| `plan` | object | — | Main page and 3-month plan, generated (`generate_ninety_day_plan`) |
| `track_steps` | object | — | Event tracker, generated (`generate_event_tracker`) once the event is set |
| `applied` | map → bool | — | Tips the parent marked as applied |
| `act_inputs`, `act_counts` | map → string, map → int | — | "Act" section entries and counters |
| `track_done`, `track_inputs`, `track_sittings` | map → bool, map → string, map → bool | — | Tracker progress |
| `feedback` | map → object | — | Per-item feedback |
| `event_name` | string, ≤ 200 | — | |
| `event_date` | date | — | Stored as a date |
| `event_set` | bool | ✅ | Default `false` |
| `photos` | map of field key → string[] | — | S3 keys under the child's plan-photo prefix; the API returns short-lived URLs |
| `active_jobs` | map of job type → job id | — | |
| `completed_at` | date | — | Set when `plan` exists and `event_set` is true, whichever happens last; publishes `transform.completed` (12.4) |
| `created_at`, `updated_at`, `schema_version`, `version` | | ✅ | |

Map keys follow the pattern `^[a-zA-Z0-9:_-]{1,100}$`; whole document ≤ 64 KB. Transform also has `kid_quests`, `jobs`, `child_access`, `onboarding_inputs`, `personality_inputs`, `growth_inputs`, `outbox`, `tombstones`, `guards`.

**`release` database, `observations` collection** (one per child):

| Field | Type | Required | Notes |
|---|---|---|---|
| `_id` | string | ✅ | **The child id**: one observations document per child (section 14) |
| `user_id`, `child_id`, `location` | string | ✅ | |
| `status` | enum `not_started` / `generating` / `ready` / `failed` | ✅ | No document means `not_started` |
| `source` | string, ≤ 50 | — | |
| `items` | object[], ≤ 8 | — | Observation patterns, validated by the server (icon and source enums) and stored directly, with no staging field |
| `watching` | string[] (≤ 100 each), ≤ 8 | — | Patterns the parent chose to watch |
| `span` | string, ≤ 50 | — | |
| `started_at` | date | — | Stored as a date |
| `active_job_id` | string | — | |
| `completed_at` | date | — | Set when `watching` first becomes non-empty; publishes `release.completed` (12.4) |
| `created_at`, `updated_at`, `schema_version`, `version` | | ✅ | |

`items` ≤ 64 KB. Release also has `jobs`, `child_access`, `onboarding_inputs`, `growth_inputs`, `outbox`, `tombstones`, `guards`.

Two more design points:
- **Discover's AI personality isn't on the child document**, and onboarding stores only the answers. Discover starts generating the moment the conversation completes (on `onboarding.conversation_completed`), so its page opens quickly, but the result is stored in discover's own database.
- **Transform stays one document per child.** Its sections load together, and targeted `$set`s update one section at a time. Split a section out only if it grows large or another page needs it on its own.

### 12.2 One request per page, one read per stage

| Page | Endpoint | Service | Database reads |
|---|---|---|---|
| Home (children and progress) | `GET /api/v1/children` | children | 1 query |
| Onboarding | `GET /api/v1/children/{id}/onboarding` | onboarding | 2 (`child_access` for ownership, unlock and the name; `conversations`), both in onboarding's own database |
| Discover | `GET /api/v1/children/{id}/personality` | discover | 2 (`child_access`, `personalities`) |
| Grow | `GET /api/v1/children/{id}/growth-areas` | grow | 2 (`child_access`, one query on `growth_areas`) |
| Transform (Life Pathway and 90-day plan) | `GET /api/v1/children/{id}/transform` | transform | 3 (`child_access`, the plan document, `growth_inputs` for the area list) |
| Release | `GET /api/v1/children/{id}/observations` | release | 2 (`child_access`, `observations`) |

Every read is in the service's own database, and none calls another service. No page gathers other circles' data, because generation happens server-side (section 8).

### 12.3 Ownership checks

- Each circle's documents carry `user_id`, `child_id` and `location`. A query filtered by all three returns nothing for someone else's child, which gives a 404.
- Every circle request also reads the child's `child_access` row (7.7), one point read in the same database. It answers what the circle's own documents can't: whether the child exists before the circle has created anything for it, whether it's soft-deleted, and whether the circle is unlocked (12.4). No call to another service is needed.

### 12.4 Unlocking circles

- **Owner:** children owns progress, set by completion events: `discover.completed` → `discover`, `grow.completed` → `grow`, `transform.completed` → `transform`, `release.completed` → `release`, and the visit endpoint → `connect` (children records it itself until connect exists). Children sets `progress.profile` itself, and `onboarding.conversation_completed` → `conversation`.
- **Checks:** each circle checks its unlock condition against the `progress` in its own `child_access` copy (fed by `child.changed`) (e.g. grow requires `discover`), with read-through on a miss (7.5).
- **Confirm before deny (7.5):** if the copy says "locked", the circle asks the **previous circle**, which owns the completion fact. It doesn't ask children, whose progress is itself an event behind that circle.

  | Circle | Unlocks when | If its copy says "locked", it asks |
  |---|---|---|
  | onboarding | the profile step done (`progress.profile`) | children: `GET /internal/children/{id}`. **The exception to "don't overwrite":** children owns `child_access`, so onboarding stores the returned copy as a version-checked upsert, rather than a `confirmed` flag |
  | discover | conversational onboarding completed | onboarding: `GET /internal/onboarding/children/{id}/status` |
  | grow | Discover done (personality ready and the reveal passed) | discover: `GET /internal/discover/children/{id}/status` |
  | transform | a growth area completed | grow: `GET /internal/grow/children/{id}/status` |
  | release | transform completed (90-day plan generated and event date set) | transform: `GET /internal/transform/children/{id}/status` |
  | connect | release completed (at least one pattern being watched) | release: `GET /internal/release/children/{id}/status` |

  - Each `…/status` returns `{completed}` from the circle's own database: one indexed read. The answer is one-way, so it needs no version.
  - Example: the parent passes the Discover reveal and clicks Grow within a second. Grow's copy still says `discover = false`, so grow asks discover, gets `completed: true`, sets `confirmed.discover` and opens normally. The unlock check passes when **either** `progress.discover` or `confirmed.discover` is true. Without this step the parent would wrongly see a locked circle.
- **Rule:** one-way, and in order **as the producers enforce it**: a circle can't complete until it's unlocked, which its own service checks (with confirm-before-deny). Children sets each flag as its event arrives, **without** checking that the previous flag is already set. Events aren't ordered, so `grow.completed` may arrive before `discover.completed`; rejecting it would lose it, and retrying would only fill the DLQ.
- **What "done" means for each circle.** The circle's service decides it from its own data. Discover and Connect also need one action from the parent (passing the reveal, opening Connect), and the server accepts it only when the data condition holds, so it can't be used to skip ahead:

  | Circle | Done when | Event |
  |---|---|---|
  | discover | **The personality is ready and the parent has passed the reveal splash** (`POST …/personality/viewed`, refused unless `status` is `ready`) | `discover.completed` |
  | grow | The first growth area reaches `completed` | `grow.completed` |
  | transform | **The 90-day plan is generated (`plan` set) and the parent has set the Day-90 event (`event_set = true`, with `event_date`)** | `transform.completed` |
  | release | **The parent picks at least one observation pattern to watch (`watching` goes from empty to non-empty)** | `release.completed` |
  | connect | Opened for the first time (no completion state yet) | None while children records the visit itself; `connect.visited` once a connect service exists |

  - **Real work, not a visit:** Release and Connect unlock only once the previous circle's work is done, not when it's opened.
  - **Where it's set:** transform sets `completed_at` in the same transaction as the write that makes the condition true, whichever comes last: the plan job finishing, or the `PATCH` that sets the event. Release does the same on the `PATCH` that first adds a pattern to `watching`. That write also adds the outbox row.
  - **One-way:** clearing the event or un-watching every pattern later doesn't re-lock the next circle.
  - **Connect** keeps a visit endpoint, `POST /api/v1/children/{id}/connect/visit`, until it has a completion state of its own; then it follows the same pattern. A `GET` never has that side effect.
  - No endpoint sets a progress flag directly.

---

## 13. Routing, internal calls and the shared service

### 13.1 ALB path rules

Circle endpoints sit under `/api/v1/children/{id}/…`, and ALB path patterns accept `*` in the middle. Specific rules come first, and the children service is last among the child paths:

| Priority | Service | Path patterns |
|---|---|---|
| 5 | children | `/api/v1/children/*/intros*` (intro keys can be a circle's name, such as `…/intros/transform`) |
| 10 | onboarding | `/api/v1/children/*/onboarding*` |
| 20 | discover | `/api/v1/children/*/personality*` |
| 30 | grow | `/api/v1/children/*/growth-areas*` |
| 40 | transform | `/api/v1/children/*/transform*` |
| 50 | release | `/api/v1/children/*/observations*` |
| 60 | connect | `/api/v1/children/*/connect*` (when built) |
| 100 | children | `/api/v1/children`, `/api/v1/children/*` |
| 110 | users | `/api/v1/users/*` |
| 130 | shared | `/api/v1/speech/*`, `/api/v1/downloads/*` |
| 140 | shared | `/api/health` |
| 50000 | — | fixed 404 (no catch-all service) |

Notes:
- **Generation and job status** for a circle sit under that circle's path (`/api/v1/children/{id}/personality/generation`, `…/generation/{job_id}`), so they route with it.
- **Health:**
  - **`/api/health`** (build metadata) is served by shared, through its own rule (140): with no catch-all, an unrouted path gets the fixed 404. The edge's JWT check passes `GET /api/health` untouched, without a token, to the `alb-backend` origin (the `bootstrap_region`, which decides nothing else).
  - **`/health`** stays on every service, for its own target group's health check. The ALB calls it on the task directly, so it needs no listener rule.
- **Edge** (built in phase 2b; the web app moves to it in 2c): sign-in happens at each pool's managed login and the edge's token handler (`/auth/*`, [cognito-auth-plan.md](cognito-auth-plan.md) 5.1), never through the ALB. The edge lets `/api/health` through without an access token; every other path is ordinary authenticated `/api/*` traffic. The JWT check (`infra-live-edge/functions/jwt-validator-lambda.js.tpl`, plan 5.2) takes the access token from the `__Host-access` cookie or `Authorization: Bearer`, accepts it from any of the environment's pools (RS256, `kid`, `iss`, `token_use = access`, one of the pool's `client_id`s, `exp` with 30 s leeway), and routes it by its issuer: `iss` → location → region → that region's ALB, a 503 when the region has no backend. It refuses a cross-site `POST`/`PUT`/`PATCH`/`DELETE` with the same 403 `cross_site_request` as the services (`common/origin.py`). There is no unauthenticated routing, no `X-Client-Location` hint and no bootstrap-region fallback.
- **Condition values:** every rule has at most 2 patterns + 2 origin-verify values, under AWS's limit of 5. There are 10 rules (11 once connect is built), far below the ALB's 100.
- **Mid-path patterns:** `*` also matches `/`, so `/api/v1/children/*/onboarding*` would catch a growth-area path whose `area_id` starts with `onboarding`. Grow therefore refuses area ids that start with another circle's path word (the API reference has the list).
- **`modules/alb`:**
  - **no catch-all target** is needed: without one, a fixed-response 404 sits at priority 50000;
  - nothing special for `*` mid-path: ALB supports it, and the module's `path_patterns` pass any string;
  - several rules for one target (shared at 130 and 140) come from a `routes` input mirroring `shared/service-routes.json`;
  - target group names are `<app>-<service>-<env>-<hash>`, with no `-tg-`: with it, `onboarding` and `transform` would be over AWS's 32 characters.
- **Tests:** each service's tests pin its route paths, and `scripts/sync-gateway.mjs --check` (in `check.sh`) fails if a public path in `backend/openapi/*.json` doesn't reach its own service.

### 13.2 Internal calls

Internal endpoints live under `/internal/*`, on a **separate port (8001)**. **The public ALB never routes them**: its target groups use port 8000 only. Internal calls go straight to the callee's tasks, found through **AWS Cloud Map DNS**. They're used only for read-through and confirm-before-deny checks (7.5, 12.4), the account export (13.4). Everything else between services is events (section 7).

- **Transport: ECS service discovery with Cloud Map DNS,** not an internal ALB and not ECS Service Connect.
  - **Namespace:** one private DNS namespace per environment per region, e.g. `{app}-{env}.internal`, attached to the VPC. Cloud Map creates it as a Route 53 private hosted zone.
  - **Registration:** every service with internal endpoints has a `service_registries` block on its ECS service. ECS registers each task's private IP when it starts and removes it when it stops. Names look like `children.{app}-{env}.internal`, `users.{app}-{env}.internal`. The shared `otel-collector` (15.5) is registered too, for OTLP on 4318. Workers aren't: they serve no internal endpoints. Shared isn't either: like every service it serves `GET /internal/ping` on 8001, but that's its only internal route and no service calls it.
  - **Records:** `A` records with a **10-second TTL**, answered as multivalue, so each lookup returns up to 8 healthy task IPs. Only tasks whose container health check passes are returned.
  - **Why not an internal ALB:** it costs about $17 a month per environment per region, and needs an internal mode in `modules/alb` (other subnets, security group sources, no origin-verify header, its own certificate). The internal call volume (cache misses and sagas) doesn't need a load balancer.
  - **Why not Service Connect:** it adds an Envoy proxy container to every task, and AWS recommends reserving about 256 CPU / 64 MiB for it. That doesn't fit the agreed 256 / 512 tasks in dev and sbx: they'd have to double in size (about +$160 a month per region). In prod it would reserve a quarter vCPU in every one of dozens of tasks.
- **Client (`common.internal_client`)**, because DNS does none of what a load balancer would:
  - **Load spreading:** resolve the name, then pick a random IP from the answer for each new connection.
  - **Stale addresses:** a task that just stopped may still be in a cached answer for up to the TTL. Use a 2-second connect timeout, and retry once on a connection error against a different IP. Only idempotent calls retry, and every internal call is idempotent: reads, and saga upserts keyed by id.
  - **Pooled connections:** expire idle keep-alive connections after 30 s, so traffic moves to new tasks after a deploy.
  - **Deploys:** ECS deregisters a task from Cloud Map when it starts stopping. The app keeps serving in-flight requests during its stop timeout, as it does for the public ALB.
- **Network:** a shared `internal-callers` security group is attached to every task that makes internal calls. Each registered service's task security group admits port 8001 **only from `internal-callers`**. The public ALB's security group can still reach port 8000 only.
- **Encryption:** plain HTTP on port 8001, inside the VPC only, with three protections:
  - the security group rule above, so only the app's own tasks can connect;
  - a **service token** on every call (below), audience-bound and short-lived, so a captured token is useful for 60 seconds only and only against one service;
  - no user tokens, passwords or emails in internal requests. Calls carry ids, never credentials.

  Add mTLS later if a compliance requirement asks for encryption on every hop. That would mean a certificate per service, from ACM exportable certificates or a private CA, so it isn't worth it before then.
- **Metrics:** with no ALB there are no free `AWS/ApplicationELB` metrics for internal calls. Their rate, errors and latency come from the traces (15.5) and from Logs Insights on the client's structured log line.
- **Identity:** a short-lived **service token** on every internal call: a JWT with `sub = "<caller>"`, `aud = "<callee>-internal"`, and a **60-second** expiry.
  - **Keys: one Ed25519 key pair per service,** made by `scripts/service-token-keys.sh` outside Terraform, so no private key is in state or a plan. The private key is an SSM SecureString, `/<app>/<env>/backend/<region>/<service>/service_token/<kid>/private`, given to the service's runtimes as `INTERNAL_SIGNING_KEY`. Only that service's execution role can read it, so no service can mint a token for another. It isn't in the service's Secrets Manager secret (`service_tokens.tf`).
  - **Verifying:** callees check the signature against a **public-key map keyed by `sub`** (`{service: {kid: PEM}}`, matched by the token's `kid`). Every runtime gets it in the `INTERNAL_PUBLIC_KEYS` environment variable (`services.tf`), read by `common.internal_client`; it's also published as a non-secret SSM String parameter, and each public key is an SSM String next to its private key. A token signed by grow's key with `sub = "users"` therefore fails.
  - **Per-endpoint allow-lists:** each internal endpoint lists the callers it accepts, for example only `users` for each service's `GET /internal/export/{location}/{user_id}`.
  - **Rotation:** bump the service's version in `infra-live-backend/terraform/service-token-versions.json` (a new `kid` and a new pair; the script deletes the old one), apply `terraform-live-backend`, then redeploy every runtime. The old public key isn't kept, so callers' keys roll over on the redeploy.
- **Tracing:** every internal call and every event carries the W3C `traceparent` header and `X-Request-Id`, so one user action can be followed across services (15.5).

### 13.3 The shared service

These capabilities are used by many circles and hold no data:
- `POST /api/v1/speech/transcriptions`: speech-to-text, used by the shared voice-input component.
- `GET /api/v1/downloads/apk`: the Android APK link.
- `GET /api/health`: build metadata (13.1).

It has no database and doesn't publish events. Like every service, it also serves `/health` for its target group.

### 13.4 Full API list

Every endpoint, by service. Limits and errors per route are in [api.md](api.md); exact shapes are in the OpenAPI specs (`backend/openapi/`). **✳** marks an endpoint that only this list names: the rest of this document implies it, through a feature it describes, but doesn't spell it out. Each public path falls under one ALB rule in 13.1.

**Public API** (port 8000, through CloudFront and the public ALB):

| Service | Method | URL |
|---|---|---|
| users | GET | `/api/v1/users/me` ✳ (the account: email, location, first-run state) |
| users | DELETE | `/api/v1/users/me` (account deletion, 10.3) |
| users | PUT | `/api/v1/users/me/onboarding` ✳ (the first-run step, [cognito-auth-plan.md](cognito-auth-plan.md) 4.8) |
| users | POST | `/api/v1/users/me/email` ✳ (email change, 4.7) |
| users | POST | `/api/v1/users/me/email/verify` ✳ |
| users | POST | `/api/v1/users/me/signout-everywhere` ✳ |
| users | GET | `/api/v1/users/me/export` ✳ (the account export, 4.6) |
| users | DELETE | `/api/v1/users/me/consents/child_data` ✳ (consent withdrawal, 4.8) |
| users | GET | `/api/v1/users/{user_id}/profile` (`me` allowed) |
| users | PATCH | `/api/v1/users/{user_id}/profile` |
| users | GET | `/api/v1/users/{user_id}/preferences` |
| users | PATCH | `/api/v1/users/{user_id}/preferences` |
| children | GET | `/api/v1/children` (`?sort=-created_at`, `?limit=`) |
| children | POST | `/api/v1/children` |
| children | GET | `/api/v1/children/{id}` |
| children | PATCH | `/api/v1/children/{id}` |
| children | DELETE | `/api/v1/children/{id}` |
| children | POST | `/api/v1/children/{id}/avatar/presign` ✳ |
| children | GET | `/api/v1/children/{id}/kids` ✳ |
| children | POST | `/api/v1/children/{id}/kids/events` ✳ |
| children | GET | `/api/v1/children/{id}/intros` ✳ |
| children | POST | `/api/v1/children/{id}/intros/{key}` ✳ |
| onboarding | GET | `/api/v1/children/{id}/onboarding` |
| onboarding | PUT | `/api/v1/children/{id}/onboarding` (all seven answers, once at the end of the chat) |
| discover | GET | `/api/v1/children/{id}/personality` |
| discover | POST | `/api/v1/children/{id}/personality/generation` |
| discover | GET | `/api/v1/children/{id}/personality/generation/{job_id}` |
| discover | POST | `/api/v1/children/{id}/personality/viewed` ✳ |
| discover | GET | `/api/v1/children/{id}/personality/powers` ✳ |
| grow | GET | `/api/v1/children/{id}/growth-areas` |
| grow | PUT | `/api/v1/children/{id}/growth-areas/{area_id}` ✳ |
| grow | POST | `/api/v1/children/{id}/growth-areas/{area_id}/generation` ✳ (body `kind`: `parent_questions`, `recommendations`) |
| grow | GET | `/api/v1/children/{id}/growth-areas/{area_id}/generation/{job_id}` ✳ |
| grow | GET | `/api/v1/children/{id}/growth-areas/worlds` ✳ |
| grow | POST | `/api/v1/children/{id}/growth-areas/worlds/{world}/runs` ✳ |
| transform | GET | `/api/v1/children/{id}/transform` |
| transform | PATCH | `/api/v1/children/{id}/transform` ✳ |
| transform | POST | `/api/v1/children/{id}/transform/generation` ✳ (body `kind`: `life_pathway` with `area_id`, `plan`, `event_tracker`) |
| transform | GET | `/api/v1/children/{id}/transform/generation/{job_id}` ✳ |
| transform | POST | `/api/v1/children/{id}/transform/photos/presign` ✳ |
| transform | GET | `/api/v1/children/{id}/transform/quests` ✳ |
| transform | PUT | `/api/v1/children/{id}/transform/quests/current` ✳ |
| transform | POST | `/api/v1/children/{id}/transform/quests/log` ✳ |
| release | GET | `/api/v1/children/{id}/observations` |
| release | PATCH | `/api/v1/children/{id}/observations` ✳ |
| release | POST | `/api/v1/children/{id}/observations/generation` ✳ |
| release | GET | `/api/v1/children/{id}/observations/generation/{job_id}` ✳ |
| children (connect, until it's built) | POST | `/api/v1/children/{id}/connect/visit` |
| shared | POST | `/api/v1/speech/transcriptions` |
| shared | GET | `/api/v1/downloads/apk` (signed in, parents only) |
| shared | GET | `/api/health` |

**Health** (port 8000, called by each target group directly, not routed): `GET /health` on every HTTP service.

**Internal API** (port 8001, through Cloud Map only, with a service token, 13.2):

| Service | Method | URL | Used for |
|---|---|---|---|
| every service, shared included | GET | `/internal/ping` | Reachability check; needs no service token |
| every service holding user data | GET | `/internal/export/{location}/{user_id}` ✳ | The account export: users gathers every service's documents (`common.export`, [cognito-auth-plan.md](cognito-auth-plan.md) 4.6); only users may call it |
| children | GET | `/internal/children/{id}` | Read-through of `child_access` (7.5) |
| onboarding | GET | `/internal/onboarding/children/{id}/status` | Confirm-before-deny for discover (12.4) |
| onboarding | GET | `/internal/onboarding/children/{id}/answers` ✳ | Read-through of `onboarding_inputs` (7.5) |
| discover | GET | `/internal/discover/children/{id}/status` | Confirm-before-deny for grow (`completed` = personality ready and reveal passed) |
| discover | GET | `/internal/discover/children/{id}/summary` ✳ | Read-through of `personality_inputs` |
| grow | GET | `/internal/grow/children/{id}/status` | Confirm-before-deny for transform |
| grow | GET | `/internal/grow/children/{id}/areas` ✳ | Read-through of `growth_inputs` |
| transform | GET | `/internal/transform/children/{id}/status` | Confirm-before-deny for release |
| release | GET | `/internal/release/children/{id}/status` | Confirm-before-deny for the Connect visit, so its caller is children until connect exists (`STATUS_CALLERS = ("children",)`) |

Each `…/status` returns `{completed}`; each read-through endpoint returns exactly the fields of the local copy it fills (4.1), with the owner's `version`.

**Routing check:**
- every public path falls under one ALB rule in 13.1;
- `…/avatar/presign` doesn't match a circle prefix, so it reaches children;
- `…/transform/photos/presign` and every `…/generation` path reach their circle.

---

## 14. Indexes

Per-location storage is one Atlas cluster per region (decided 2026-12-30, DB-01 option B;
[GLOBAL_ROUTING_MONGO.md](../GLOBAL_ROUTING_MONGO.md) 9), so nothing is sharded. The indexes lead
with `location` all the same: every query reads one user's `{location, user_id}` or one child's
`{location, _id}`, and one region's cluster holds several locations (ap-south-1: `in`, `apac`, `me`).

- Every per-user and per-child collection has `{location, _id}` unique.
- An email is unique within a location (`{location, email}` on `users.accounts`, as in its Cognito pool). Nothing makes it unique across locations: each location's pool is its own set of accounts ([cognito-auth-plan.md](cognito-auth-plan.md) 4.9).
- **"One per child" is enforced through `_id`:** per-child documents use the child id as `_id` (`{child_id}:{area_id}` for growth areas and `growth_inputs`), so the `{location, _id}` unique index enforces it.

| Collection | Indexes |
|---|---|
| `users.accounts` | `{location, _id}` unique · `{location, email}` unique (one account per email in a location) · `{location, last_seen_at}` (the inactive-account rule) · partial `{location, deletion.requested_at}` where `deletion` exists (the deletion sweep) |
| `users.users` | `{location, _id}` unique |
| `children.children` | `{location, _id}` unique · `{location, user_id, is_deleted}` (Home list) · partial `{deleted_at}` where `is_deleted` (the 30-day purge, all users) |
| circle documents (`conversations`, `personalities`, `growth_areas`, `plans`, `observations`) | `{location, _id}` unique, with `_id` = child id (`{child_id}:{area_id}` for `growth_areas`) · `{location, user_id}` (user deletion) · `growth_areas` also `{location, child_id}` |
| every `child_access` / `*_inputs` copy | `{location, _id}` unique (`_id` = child id; `{child_id}:{area_id}` for `growth_inputs`) · `{location, user_id}` (user deletion) · `growth_inputs` also `{location, child_id}` |
| every `jobs` | `{location, _id}` unique · `{location, child_id, type, status}` · `{location, status, retry_after}` (claim query and pending count, region-scoped) · `{location, user_id}` (user deletion) · TTL 7 days on `completed_at` |
| every `outbox` | `{location, _id}` unique (in the same cluster as the data it's written with) · `{region, published_at}` (relay polling fallback, own region only) · `{location, aggregate_id}` (account deletion, 10.3) · TTL 7 days after `published_at` |
| every `tombstones` (4.1) | `{location, _id}` unique · TTL 30 days on `deleted_at` |
| every `inbox` (opt-in, 7.3) | `_id` · TTL 15 days on `processed_at` |

---

## 15. Infrastructure

### 15.1 Per-service isolation

| Resource | Per service |
|---|---|
| Atlas database user | Read/write on its own database only |
| Secrets Manager secret | Its own `MONGODB_URI`, plus only its own keys. Its service-token private key is a separate SSM SecureString that only its execution role reads (13.2). No service holds a user-token key: Cognito signs them. LLM keys: generating services and shared only. |
| ECS execution role | Can read only that service's secret and its service-token private key |
| ECS task role | Only that service's AWS access. For example:<br>– children: `uploads/*/*/avatar/*` only;<br>– transform: `uploads/*/*/ninety-day-plan/*` only. The two sub-prefixes don't overlap, so neither service can touch the other's objects;<br>– shared: `s3:ListBucket` and `s3:GetObject` on `app-assets/applications/android/` in the assets bucket (us-east-1), for the APK link;<br>– publishers: `sns:Publish` on **their own topic only** (7.2);<br>– consumers: their own queue. |
| ECR repository | One image per service (`SERVICE` build argument); each ships only its own dependencies |
| Redis RBAC user | One ElastiCache user per service (IAM auth, 9.3). Rate-limit keys under the service's own prefix, plus the shared LLM-limit keys for generating services. |

### 15.2 `services.tf` and workflows

- **Runtimes:** one entry per runtime (plus the shared `otel-collector`, 15.5): `users`, `users-worker`, `children`, `children-worker`, `onboarding`, `onboarding-worker`, `discover`, `discover-worker`, `grow`, `grow-worker`, `transform`, `transform-worker`, `release`, `release-worker` and `shared` (plus `connect` and `connect-worker` later).
- **Entry fields:** each entry has `image = null`, meaning its service's ECR repository (only the collector names a public image), and `secret_keys`, the keys of its service's secret it gets. A generating circle's HTTP runtime gets no LLM keys.
- **Workflows:** restart, deploy and promote handle any number of services, in parallel, with one image per service:
  - **Deploy:** a build matrix over the selected services, each `docker build --build-arg SERVICE=<name>` into **that service's** ECR repository (`<app>/<env>/<service>`). Each roll-out then uses its own image.
  - **Workers** share their service's image and repository (section 2). The matrix builds one image per service, not per runtime.
  - **Promote:** copies each selected service's image tag between that service's repositories in the two environments.
  - **SSM manifest:** each `ecs_services` entry carries its own `ecr_repository_url`.
  - **Help text:** the `service` input descriptions list the runtimes; `scripts/check-service-lists.sh` checks them against `services.tf`.
- **CI:**
  - `check.yml`'s "OpenAPI spec up to date" and Spectral steps run once per service spec (`tools/export-openapi.py --service` writes one each).
  - The import-linter contract (section 2) runs in the Backend Lint job; the event contract tests (7.8) run with the backend tests.
- **Terraform:**
  - an `events` module: one SNS topic per producing service, SQS queue + DLQ per consumer subscribed to the topics it needs (raw delivery off), queue policies allowing `sqs:SendMessage` only from those topics, filter policies, alarms on DLQ depth and oldest-message age;
  - per-service ECR repositories, secrets and roles;
  - service discovery: a Cloud Map private DNS namespace per environment per region, a Cloud Map service plus a `service_registries` block for each registered ECS service (an optional `service_discovery` input on `modules/ecs-service`), and the `internal-callers` security group (13.2);
  - `modules/redis` RBAC users and user group (9.3).

### 15.3 Rough cost

The costs per environment and region are in [aws-cost-estimate.md](aws-cost-estimate.md), worked out from the code: one region at on-demand list prices (ap-south-1, 720 h). Confirm with the AWS Pricing Calculator before budgeting.

**Sizing** (`runtime_sizes` in each environment's tfvars: CPU / memory × minimum tasks):

| Tier | Runtimes | dev / sbx | stg | prod |
|---|---|---|---|---|
| `http` | users, children, onboarding, discover, grow, transform, release, shared | 256 / 512 × 1 | 512 / 1024 × 1 | 1 vCPU / 2 GB × 2 (two, for availability) |
| `worker` | users, children and onboarding workers | 256 / 512 × 1 | 512 / 1024 × 1 | 512 / 1024 × 1 |
| `generating-worker` | discover, grow, transform and release workers | 256 / 512 × 1 | 512 / 1024 × 1 | 1 vCPU / 2 GB × 1 |
| `collector` | `otel-collector` | 256 / 512 × 1 | 256 / 512 × 2 | 512 / 1024 × 2 (it tail-samples every trace, 15.5) |

These are minimum counts; autoscaling adds tasks above them, up to each tier's `max_capacity`. Prod runs **1 task per worker** (lean); 2 per worker (HA) would add about $205 a month per region.

**What grows with traffic (prod):**

| MAU | 100K | 1M | 10M | 100M |
|---|---|---|---|---|
| SNS + SQS (about 50 events per active user, about 3 consumers each, batched receives and deletes) | +$4 | +$37 | +$370 | +$3,700 |
| X-Ray (1% of about 500 requests per user; 100K traces free) | +$2 | +$24 | +$250 | +$2,500 |
| **Total** | **+$6** | **+$61** | **+$620** | **+$6,200** |

Unbatched SQS calls would cost about 3× the SNS + SQS row.

**Also worth knowing:**
- **MongoDB Atlas** (not an AWS cost): change streams and transactions need a dedicated cluster, M10 or larger, at around $57 a month per cluster. Every environment needs one; it's planned in DB-01.
- **Valkey:** holds rate-limit counters, the LLM limit and leader locks; no request reads account state from it. Prod's `cache.t4g.medium` × 2 is enough at first; watch CPU credits as traffic grows.
- **Optional SNS + SQS interface endpoints:** about +$37 a month in stg and +$56 in prod, per region, only if the queues' traffic should avoid NAT, as the other AWS APIs already do in stg and prod.
- **Logs:** volume follows requests rather than service count.

**Where the money goes:**
- **Fargate tasks** are the largest cost: $840 of prod's $1,486 a month at 1K MAU. Lean is fine for workers, because SQS holds messages while a task is replaced.
- **Container Insights** is on in prod only (`enable_container_insights`), and its metrics grow with the runtime count. In dev, sbx and stg, ECS still publishes the free per-service `CPUUtilization` and `MemoryUtilization` metrics that autoscaling, alarms and the dashboard use.
- **The event system itself** costs little until about 10M MAU.
- **Every extra prod region** repeats the per-region costs.
- **The non-prod schedule** (about 7 h a day) destroys dev, sbx and stg at night and rebuilds them in the afternoon, so their hourly items cost about 7/24 as much ([aws-cost-estimate.md](aws-cost-estimate.md), "Scheduled non-prod environments").

### 15.4 Local development

A `docker-compose.yml` runs every runtime, plus MongoDB (as a replica set, which change streams and transactions require), Valkey and Moto (SNS, SQS and S3), with seeded test data. Without it, every local change needs 15 processes started by hand.

### 15.5 Tracing and metrics

Every service is instrumented with OpenTelemetry (`common.telemetry`) and sends its traces to a shared collector, which exports them to X-Ray. No task has an ADOT sidecar (`enable_adot_sidecar` defaults to `false` in `modules/ecs-service`). ECS publishes per-service CPU and memory metrics (`AWS/ECS`; Container Insights adds task-level ones in prod), and logs go to CloudWatch Logs.

**1. Instrument once, in `common.telemetry`**, so every service gets it by importing one module:

| Instrumentation (OpenTelemetry Python) | Covers |
|---|---|
| FastAPI | Every HTTP request, as the root span |
| PyMongo (its async API, `pymongo.asynchronous`) | Every database call |
| httpx | Internal calls, **and the OpenAI / Anthropic SDKs**, which use httpx, so LLM calls appear with their latency |
| botocore | SNS publish, SQS receive/delete, S3, Secrets Manager |
| redis | Rate-limit counters, the LLM limit and leader locks |

- **Resource attributes** on every span: `service.name`, `deployment.environment` and `cloud.region`.
- **Trace ids:** use the AWS X-Ray id generator, so traces are valid in X-Ray.
- **Propagation:** W3C `traceparent` between services.

**2. Carry traces through events:**
- The service writing an outbox row stores the current `traceparent` on it, and the relay sends it as an SNS message attribute.
- The consumer starts its span with a **link** to the producer's span rather than as its child, so asynchronous work doesn't stretch the original request's trace.
- One user action then shows up end to end: request → database → outbox → SNS → SQS → worker → LLM.

**3. Export: a shared collector per cluster, not a sidecar per task.**

| Option | How | Cost shape | Use it when |
|---|---|---|---|
| **Shared collector** (used) | One small ADOT collector ECS service per environment per region (1 task in dev/sbx, 2 in stg/prod for availability), reached at `otel-collector.{app}-{env}.internal:4318` through Cloud Map DNS (13.2), on OTLP/HTTP. Apps export OTLP traces to it, and it exports them to X-Ray. Scaling and alarm metrics don't go through it (safeguard 1 under step 5). | A few small tasks per environment per region, whatever the number of app tasks | Default. The collector also does **tail sampling**: keep 100% of error and slow traces, and a small share of the rest. Only a collector can decide that after seeing the whole trace. |
| Direct OTLP to AWS | Apps send OTLP straight to the X-Ray / CloudWatch OTLP endpoints (signed with the task role), with no collector | Nothing to run | Fine where head sampling (decided at the start of a request) is enough. **Check current OTLP-endpoint support in each region before choosing it.** |
| ~~Sidecar in every task~~ | — | 256 CPU / 512 MiB in **every** task, so it grows with task count | Don't (decision 17). |

**4. Sampling:**
- **The SDK sends every trace to the collector** (100% head sampling), and the **collector decides** (tail sampling): it keeps every error and slow trace, plus `xray_default_sampling_rate` of the rest (5% non-prod, 1% prod). Sampling in the SDK as well would drop most error traces before the collector could see them.
- **Cost:** what reaches X-Ray is about the same 1% plus the error and slow traces, so the X-Ray figures in 15.3 hold. The collector does more work: prod runs it at **2 × 512 / 1024**, scaling on CPU.
- No X-Ray sampling rule is used: one applies only when X-Ray decides the sampling itself.

**5. Metrics:** publish a custom metric **only when an alarm or a scaling policy needs it**. Each one costs $0.30 a month per distinct label combination, and AWS already publishes most of what's needed for free.

*Custom metrics: 20 per environment per region, published straight to CloudWatch, not through the collector (see the safeguards below).*

| Metric | Label | Count | Drives |
|---|---|---|---|
| Pending generation jobs (`PendingJobCount`) | service (4 generating) | 4 | Generating-worker step scaling; the "pending jobs high" alarm |
| Age of the oldest pending job (`OldestPendingJobAgeSeconds`) | service (4 generating) | 4 | "Jobs waiting" alarm |
| Age of the oldest running job (`OldestRunningJobAgeSeconds`) | service (4 generating) | 4 | "Processing stuck" alarm (a job or worker hung) |
| Age of the oldest unpublished `outbox` row (`OldestUnpublishedOutboxAgeSeconds`) | service (8 that own data) | 8 | "Outbox stale" alarm (relay down or SNS failing) |

*Free AWS metrics, no custom metric needed:*

| Need | Metric |
|---|---|
| Event lag and stuck events | `AWS/SQS` `ApproximateAgeOfOldestMessage` and `ApproximateNumberOfMessagesVisible` per queue and DLQ. They drive the DLQ alarms and, if needed, consumer scaling. |
| Request rate, errors, latency per service | `AWS/ApplicationELB` per target group, on the public ALB. Internal calls have no ALB: their rate and errors come from traces and Logs Insights (13.2). |
| Task CPU and memory | `AWS/ECS` per service |
| Cache health | `AWS/ElastiCache` `CacheHits`, `CacheMisses`, `CPUUtilization` (cluster-wide) |
| Event publish failures | `AWS/SNS` `NumberOfNotificationsFailed` |

*Logs Insights queries, for investigation and reports (no alarm):*
- **LLM tokens and cost per circle and model:** every LLM call logs one structured line (`circle`, `model`, `input_tokens`, `output_tokens`, `duration_ms`, `outcome`), and a saved query sums it.
- **Generation outcomes:** failed jobs and duration percentiles per circle, from the job-finished log line.

A query costs $0.005 per GB scanned, so a weekly report over a month of prod logs is cents at 1M MAU. Promote one of these to a metric only when someone wants an alarm on it, for example a daily LLM-spend limit.

**Keep labels low-cardinality** (service, circle, model, outcome), **never `user_id` or `child_id`**: CloudWatch charges per distinct metric, and per-user labels would create millions. Put per-user detail in logs instead.

**Scaling and alarm safeguards:**

1. **Scaling and alarm metrics bypass the collector.** The collector carries traces only, so if it's down you lose traces, not scaling or alerts.
   - Services call `PutMetricData` themselves, batched once a minute. That costs about $0.01 per 1,000 calls: cents a month per publisher.
   - Each task role gets `cloudwatch:PutMetricData`, restricted to its own namespace with the `cloudwatch:namespace` condition.
   - **`PendingJobCount` is published by one leader per region in the circle's HTTP service** (a per-region Valkey lock: `SET NX` with a 2-minute expiry, renewed by the leader), not by its workers. The HTTP service creates the jobs, so the count keeps arriving when every worker has crashed. That's the OBS-03 fix.
   - **The outbox-age metric is published by the relay** in the worker. If the relay dies, the metric stops, and safeguard 3 catches that.
2. **SQS metric gaps.**
   - `AWS/SQS` metrics arrive about a minute late. AWS stops sending them for a queue that has had no messages and no API calls for six hours.
   - Long-polling consumers count as API calls, so a queue only goes silent when its consumers are down as well.
   - Set **`treat_missing_data = "notBreaching"`** on every SQS depth and age alarm and on the SQS scaling alarms. A missing datapoint then means "nothing to do", not an alert or a scale-out.
   - Dead consumers are caught by the `ApproximateAgeOfOldestMessage` alarm. A message arriving makes the queue active again, so its age is reported and keeps growing.
3. **Missing-metric alarms**, so a silent publisher isn't mistaken for an idle one:
   - **Outbox stale:** the alarm on the oldest unpublished `outbox` row uses **`treat_missing_data = "breaching"`**. A dead relay then alarms after 10 minutes without data. A healthy relay publishes `0` every minute, even when it's idle.
   - **Pending jobs missing:** one alarm per generating service on the `SampleCount` of `PendingJobCount`, `< 1` for 10 minutes, with `treat_missing_data = "breaching"`. That's 4 extra alarms, about $0.40 a month.
   - Both are on in stg and prod, where alarms are enabled. Scaling keeps working without them; they only say that a signal it depends on has stopped.
4. **SQS-depth scaling for consumers:**
   - **Step scaling** on `ApproximateNumberOfMessagesVisible` for each worker's queue, with `ApproximateAgeOfOldestMessage` as a second scale-out trigger.
   - Not target tracking on backlog per task: that needs the running task count, which only Container Insights publishes, and that's off outside prod.
   - **Workers that both generate and consume** (discover, grow, transform, release) have scale-out policies on both `PendingJobCount` and queue depth. App Auto Scaling applies the larger scale-out when both fire.
   - They have **one scale-in alarm** built with metric math, `IF(pending <= 10 AND visible <= 10, 1, 0)`, so one signal going quiet can't remove tasks the other still needs.
   - `min_capacity` stays at 1 or more, so a consumer is always polling. Scale-out isn't needed to start draining a queue.

**6. Logs:**
- Structured JSON with `trace_id`, `span_id` and `request_id` on every line (OBS-04), so a log line in CloudWatch jumps to its trace in X-Ray.
- Keep logs at INFO and above, with shorter retention outside prod: logs are the largest CloudWatch cost at scale (`aws-cost-estimate.md` section 10).

**7. Infrastructure:**
- **Collector:** an `otel-collector` entry in `services.tf`, with no public ALB route, a task role allowed `xray:PutTraceSegments` / `PutTelemetryRecords`, and a Cloud Map registration. Its security group admits 4318 only from `internal-callers`, which every app task joins.
- **App tasks** need no X-Ray permissions, because only the collector talks to X-Ray.
- **`enable_adot_sidecar` stays `false`.**

**Cost:** X-Ray is $5 per million traces after 100K free a month. At 1% of about 500 requests per user that's about $2, $24, $250 and $2,500 a month at 100K, 1M, 10M and 100M MAU. The 20 custom metrics are about $6 a month per environment per region. The collector's tasks are about $9 (dev/sbx, 1 × 256 / 512) to $37 (prod, 2 × 512 / 1024) a month; they're inside 15.3's Fargate line.

---

## 16. Repository layout

The repository, by area. Connect gets no folder until it has data of its own (13.4).

```text
buddy-app/
├── backend/
│   ├── common/                                 the protocol layer: the buddy-common package, pinned by each service (section 2)
│   │   ├── authz.py                            the access policies: signed_in(), signed_in_before_onboarding(), require_self() as FastAPI deps (11.2)
│   │   ├── cognito.py                          CognitoAuthorizer: checks the Amazon Cognito access token against each pool's JWKS (9.3)
│   │   ├── audit.py                            audit events written by the permission check (11.3)
│   │   ├── routers.py                          deny-by-default router: refuses a route without a policy (11.2)
│   │   ├── events/                             outbox store and relay (own-region rows), envelope, SNS publisher, SQS consumer, opt-in inbox (7.3)
│   │   │   ├── catalogue.json                  producer, consumers and schema of every event (7.6); also read by modules/events
│   │   │   ├── catalogue.py, schemas.py        load the catalogue and validate payloads against the schemas
│   │   │   ├── topology.py                     topics, queues and filter policies derived from the catalogue (7.2); creates them in local Moto
│   │   │   ├── testing.py                      contract and replay-twice harnesses (7.4, 7.8)
│   │   │   └── schemas/                        versioned JSON Schemas, e.g. child.changed.v1.json (7.8)
│   │   ├── generation/                         [extra: generation; discover, grow, transform, release] (8)
│   │   │   ├── jobs.py                         the job model and queue
│   │   │   ├── llm.py, llm_limit.py            the LLM client and the per-user hourly LLM limit
│   │   │   ├── prompts.py, fit.py              server-side prompt building; clipping LLM text that is longer than the schema allows
│   │   │   └── switch.py                       reads the generation kill switch (infra-live-backend generation_switch.tf)
│   │   ├── deletion.py                         PARTICIPANTS for the deletion saga (10.3)
│   │   ├── models.py                           child_access, *_inputs and jobs: validators, section-14 indexes, copy builders from events, the unlock check (4.1, 12.4)
│   │   ├── mongo.py                            the MongoDB client: transactions read a majority-committed snapshot
│   │   ├── index_builds.py                     index builds off the startup path (DB-03)
│   │   ├── serve.py                            python -m common.serve <service>: public app on 8000, internal app on 8001 (13.2)
│   │   ├── internal_client.py                  service tokens, Cloud Map DNS client: random IP, retry once, 30 s keep-alive (13.2)
│   │   ├── cookies.py, origin.py               session cookie names; telling browser requests apart and refusing cross-site writes (AUTH-05)
│   │   ├── body_limit.py                       a cap on request bodies before the app reads them
│   │   ├── cache_control.py                    Cache-Control: no-store on every response that sets none
│   │   ├── validation.py                       422 responses that don't echo the submitted values (PRIV-01)
│   │   ├── telemetry.py                        OpenTelemetry setup, trace context in events (15.5)
│   │   ├── metrics.py                          PutMetricData for the alarm and scaling metrics (15.5)
│   │   ├── heartbeat.py                        a worker's heartbeat file for its container health check (APP-06)
│   │   ├── uploads.py                          [extra: uploads; children, transform]  presign, key prefixes, HeadObject check with the 5 MB limit
│   │   ├── upload_tracking.py                  photos no document points at, swept by the service's worker
│   │   ├── regions.py                          location ↔ region lookups and locations_for_region: workers and relays scope by region (4.1, 7.3)
│   │   ├── regions_data.py                     [generated by scripts/sync-routing.mjs from shared/routing.json; don't edit]
│   │   ├── valkey.py                           Valkey clients that sign in with an IAM token, one RBAC user per service (9.3)
│   │   ├── limiter.py                          moving-window rate limits (limits.aio) in Valkey, as FastAPI dependencies per_ip / per_user
│   │   ├── logging.py                          JSON logs with trace_id and request_id (15.5)
│   │   ├── settings_base.py                    settings every service shares
│   │   ├── pyproject.toml                      the package's version, dependencies and extras ([generation], [uploads])
│   │   └── tests/
│   │
│   ├── users/                                  the account record and profile, invitations, the /me routes, account deletion (10.3) and export; its worker runs the deletion saga
│   │   └── app/  worker.py  tests/  requirements.txt
│   ├── children/                               children, avatar presign, Connect visit (until connect exists); internal read-through
│   │   └── app/  worker.py  tests/  requirements.txt      worker also runs the 30-day purge (10.2)
│   ├── onboarding/                             the conversation (PUT once at the end); internal status and answers
│   │   └── app/  worker.py  tests/  requirements.txt      no app/generation.py: onboarding calls no LLM
│   ├── discover/                               personality, generation, viewed; internal status and summary
│   │   └── app/ (with generation.py)  worker.py  tests/  requirements.txt
│   ├── grow/                                   growth areas, two generation kinds, worlds; internal status and areas
│   │   └── app/ (with generation.py)  worker.py  tests/  requirements.txt
│   ├── transform/                              Life Pathway, 90-day plan, photos; internal status
│   │   └── app/ (with generation.py)  worker.py  tests/  requirements.txt
│   ├── release/                                observations; internal status
│   │   └── app/ (with generation.py)  worker.py  tests/  requirements.txt
│   ├── shared/                                 speech-to-text, APK link, /api/health; no database, no worker
│   │   └── app/  tests/  requirements.txt
│   │
│   ├── tools/
│   │   ├── export-openapi.py                   writes one spec per service: openapi/<service>.json
│   │   ├── import_contracts.py                 generates the import-linter contracts from the services in the tree and runs lint-imports
│   │   ├── services.py                         the backend services, found from the tree, so CI and check.sh keep no list
│   │   └── tests/
│   ├── openapi/                                users.json, children.json, …, shared.json: one committed spec per service (auth.json is kept, frozen, until the web app stops using it)
│   ├── Dockerfile                              --build-arg SERVICE=<name>; installs the buddy-common wheel (with that service's extras) plus that service only
│   ├── pyproject.toml                          tool settings; no import-linter contracts written here: tools/import_contracts.py generates them (services import only common, section 2)
│   └── requirements-{dev,test,lint,security}.txt   tooling; each service's runtime packages are in its own requirements.txt
│
├── docker-compose.yml                          MongoDB as a replica set, Valkey, Moto (SNS, SQS, S3), the nginx gateway, the web frontend, and every service and worker (15.4)
│
├── modules/
│   ├── alb/                                    no catch-all target allowed, with a fixed 404 at priority 50000 (13.1)
│   ├── ecs-service/                            optional service_discovery input (Cloud Map registration), internal port 8001
│   ├── redis/                                  RBAC: user group and one ElastiCache user per service with IAM auth (9.3)
│   ├── network/                                VPC, subnets, NAT; S3 gateway endpoint, and ECR, Secrets Manager, Logs and X-Ray interface endpoints when there is more than one NAT gateway
│   └── events/                                 SNS topic per producer, SQS queue + DLQ per consumer, filter policies, DLQ and age alarms (7.2)
│
├── infra-live-backend/terraform/
│   ├── services.tf                             one entry per runtime (15 + otel-collector), with image = null (its service's ECR repository) and secret_keys
│   ├── ecs.tf                                  per-service execution and task roles
│   ├── ecr.tf                                  one repository per service
│   ├── secrets.tf                              one secret per service
│   ├── identity.tf                             reads the identity stack's SSM parameters: pools, app clients, deletion ledgers; the users service's Cognito, ledger and SES policies
│   ├── service_tokens.tf                       service-token keys: each service's private-key SSM parameter (INTERNAL_SIGNING_KEY) and the public-key map (INTERNAL_PUBLIC_KEYS, 13.2)
│   ├── service-token-versions.json             each service's token-key version, bumped to rotate it
│   ├── otel_collector.tf                       the shared OpenTelemetry collector's config (15.5)
│   ├── generation_switch.tf                    the generation kill switch: one SSM parameter the generating services read
│   ├── dns_internal.tf                         the Route 53 record CloudFront uses to reach the ALB
│   ├── iam.tf                                  per-service policies: S3 prefixes, sns:Publish, own queue, cloudwatch:PutMetricData by namespace
│   ├── alb.tf                                  the rules in 13.1; no catch-all
│   ├── elasticache.tf                          RBAC users, one per service
│   ├── events.tf                               the modules/events instance for this region
│   ├── service_discovery.tf                    Cloud Map private DNS namespace and the internal-callers security group (13.2)
│   ├── security_groups.tf                      one task security group per runtime
│   ├── atlas.tf                                the Atlas PrivateLink endpoint in stg and prod (DEC-02)
│   ├── vpc.tf, s3.tf, security.tf              the network module, the uploads bucket's settings, GuardDuty
│   ├── cloudwatch.tf                           event, outbox, missing-metric and per-runtime alarms (15.5)
│   ├── ssm_write.tf                            ecs_services manifest with each service's ecr_repository_url
│   ├── tfvars/                                 dev, sbx, stg, prod
│   └── tests/                                  stack.tftest.hcl, and envs/ with one test file per environment
│
├── infra-live-edge/                            the edge's JWT check on /api/* and token handler on /auth/* (13.1)
├── infra-live-identity/                        the Cognito pools, triggers, SES and deletion ledgers ([cognito-auth-plan.md](cognito-auth-plan.md) 6)
├── infra-live-frontend/, infra-live-scheduler/
│
├── .github/workflows/
│   ├── terraform-live-backend.yml              plans and applies the backend stack, one region per run
│   ├── deploy-live-backend.yml                 build matrix: one image per selected service into its own repository (15.2)
│   ├── promote-live-backend.yml                copy each service's image between its repositories
│   ├── restart-live-backend.yml                the services in its help text
│   └── check.yml                               per-service OpenAPI and Spectral, import-linter, the service tests (with the event contract and replay-twice tests)
├── scripts/
│   ├── ecs-services.sh                         per-service repository URLs from the SSM manifest
│   ├── sync-routing.mjs                        writes backend/common/regions_data.py, backend/users/app/countries_data.py and the frontends' copies; CI's --check covers them
│   └── check-service-lists.sh                  the service names in the workflows' help text match services.tf
├── check.sh                                    mirrors check.yml
├── shared/routing.json                         regions, locations and served_from: the source for sync-routing.mjs
│
├── frontend/  (web)
│   └── src/
│       ├── api/                                generated/ (one client per service spec) and a module per area: account, children, discover, …
│       ├── pages/                              each circle calls its own service; PersonalityProfile.tsx shows the view model discover builds
│       └── pages/AccountSettings.tsx           profile editing and "Sign out of all devices"
│
└── frontend-app/  (React Native)               the same as frontend/: src/api/generated clients, no prompt builders,
                                                screens/AccountSettings.tsx, circle screens on their services
```

---

## 17. Decisions (2026-10-22)

| # | Decision | Section |
|---|---|---|
| 1 | **Ids:** UUIDv4 strings | 3 |
| 2 | ~~`email_index` / `allowed_emails` keyed by an HMAC~~ Superseded: Amazon Cognito holds the sign-in emails, one pool per location ([cognito-auth-plan.md](cognito-auth-plan.md)) | 6 |
| 3 | **Email only in `users.accounts`** (and the pool), not in the profile | 5.1 |
| 4 | **Names:** `first_name`, `middle_name`, `last_name`; `full_name` removed and built in code | 5.3 |
| 5 | **`last_visited_path` dropped**, with its frontend writes | 5.3 |
| 6 | **Address fields kept**, treated as personal data | 5.3 |
| 7 | **Token check fails closed:** no valid token, no access | 9.3 |
| 8 | **No admin APIs and no roles.** Resource URLs plus access policies through FastAPI dependencies, deny by default, with an audit trail of denials. | 11 |
| 9 | **Profiles:** the owner's `/me` routes only | 11.1 |
| 10 | **Every circle is its own service and database:** onboarding, discover, grow, transform, release, connect, plus children (child + progress) and shared (stateless) | 2, 12 |
| 11 | **Cross-service data by events into local copies:** SNS + SQS per region, outbox, handlers safe to run twice (inbox only where a side effect needs it), versions, read-through on a miss | 7 |
| 12 | **Server-side AI generation per circle;** `/llm/invoke` removed | 8 |
| 13 | **Per-service Atlas users, secrets, execution roles and images** | 15.1 |
| 14 | **Greenfield:** no data migration | 16 |
| 15 | **Synchronous service-to-service calls go directly to task IPs through Cloud Map DNS**, not an internal ALB or ECS Service Connect: no sidecar, fits 256 / 512 tasks, about $2 instead of $17 a month. Everything else is events (decision 11). | 13.2 |
| 16 | **SNS + SQS, not MSK,** until about 1,000 events per second or a need for replay | 7.2 |
| 17 | **No ADOT sidecar.** OpenTelemetry in `common`, exported to a shared collector per cluster (or directly to AWS over OTLP) | 15.5 |

## 18. Risks

- **Distributed-system complexity:** 15 runtimes, 7 databases (8 with connect), an event bus and internal auth. Local compose (15.4), contract tests (7.8) and tracing (15.5) keep that manageable.
- **Eventual consistency:** local copies lag by up to a few seconds. Read-through covers missing copies, and "confirm before deny" covers stale ones, so a parent never sees a wrong "locked" or "not found" (7.5, 12.4). Pages must still tolerate a "generating…" state, which they already do.
- **Event schema drift with parallel deploys:** additive-only changes, versioned schemas and contract tests in CI (7.8).
- **Stuck events:** alarm on DLQ depth, oldest-message age and stale `outbox` rows. A message in a DLQ means some copy is wrong until it's redriven.
- **Duplicated personal data in local copies:** keep payloads minimal (7.6). Copies are deleted on `child.deleted` and `user.deletion_requested`, and the deletion saga waits for every service.
- **Valkey outage:** rate limits and the LLM limit are counted per task until it's back (9.3); access is unaffected, since the token check reads no cache.
- **Cost:** about $253 a month each for dev and sbx, $646 for stg and $1,486 for prod at 1K MAU, plus Cognito ([cognito-auth-plan.md](cognito-auth-plan.md) 11), per region, always on ([aws-cost-estimate.md](aws-cost-estimate.md)). Fargate tasks for 16 runtimes are most of it (15.3).
- **Cognito is a dependency of every sign-in:** a pool's region outage stops sign-ins for its locations; tokens already issued keep working until they expire ([cognito-auth-plan.md](cognito-auth-plan.md) decision 5).
- **Authorization bugs on shared resource endpoints:** a missing or wrong check exposes another family's data. Deny-by-default routers, the route-policy test and the ownership test matrix (11.2) guard it.
