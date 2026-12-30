# Amazon Cognito for authentication — plan

**Status:** design decided, with the open decisions in 13.1. Phases 1a and 1b are built in the code
(`modules/cognito`, `infra-live-identity`), phases 2a to 2d (the backend, the edge, the web
app and the mobile app; section 9) and phase 3 (MFA, passkeys and the settings), none of it
applied yet; phase 4a's run order is in section 9, "How 4a is run", and phase 4b (the compliance
evidence and runbooks) is built, not yet applied. Phase 5's code (one Atlas cluster per region,
option B) is built; its clusters, data move and cutover are the owner's runbook (section 9, "How 5
was built").
The production-readiness findings it replaces are marked in
[production-readiness-review.md](production-readiness-review.md).

buddy-app uses Amazon Cognito for **all** of its sign-up, sign-in, MFA, passkeys, Google sign-in,
password reset and tokens. buddy-app stores no passwords, signs no tokens and keeps no sessions. Its
only authentication code is a small web token handler at the edge (5.1), which keeps the web app's
Cognito tokens in `HttpOnly` cookies, and two Cognito triggers: Pre sign-up, which keeps one
account per email (4.11), and Pre token generation, which puts buddy-app's `uid` in the access token
(5.3). The app also does what Cognito can't: data subject rights across its own databases, the
consent record, and verifying Cognito's tokens.

The design follows the location-based residency model in
[`GLOBAL_ROUTING_MONGO.md`](../GLOBAL_ROUTING_MONGO.md) and [data-residency.md](data-residency.md):
each user has one immutable `location`. That residency is the target: their MongoDB documents will
be stored in their location's region (one Atlas cluster per region, decided 2026-12-30; 2.3), and once stg and prod leave `served_from` (`shared/routing.json`; today they
run in ap-south-1 only), an EU user's personal data stays in the EU region (2.2). The database and
the user pools are new and start empty.

The pricing is in [section 11](#11-pricing). The decisions are in [section 13](#13-decisions).

---

## 1. Summary

| | Design |
|---|---|
| **What Cognito does** | Sign-up, sign-in (password, passkey, email code), MFA, Google sign-in, email verification, password reset, email change, lockout, issuing and signing all tokens, refresh-token rotation, revocation. On Plus: compromised-credential detection, risk-based sign-in, sign-in event logs |
| **Where users sign in** | Cognito **managed login** (AWS-hosted sign-in pages), opened through the edge token handler on the web and by Amplify on mobile, with the OAuth 2.0 authorization code flow and PKCE. Passwords never pass through buddy-app's code |
| **Where Cognito runs** | **One user pool per location per environment** (`in`, `apac`, `me`, `eu`, `us`, `br`), each in its location's region from `shared/routing.json` |
| **How a request finds its region** | The token's issuer (`iss`) is its user pool, and each pool belongs to one location and region. Lambda@Edge routes by `iss`; routing needs no custom claim |
| **What the app still owns** | The web token handler at the edge (`HttpOnly` cookies, 5.1), the account-linking and `uid` triggers (4.11, 5.3), invitations and pool recovery (4.2, 6.6), consent and adult confirmation, account export, account deletion across the services (orchestrated by `users`), and checking tokens at the edge and in each service |
| **Not built** | No `auth` service or worker, no email index, no sessions collection, no allow-list collection, no JWT signing keys, no login throttle, no Google token verification, no permission cache, no admin role |
| **Disaster recovery** | No replicas for now: each pool is in one region, and a lost pool is rebuilt from `users` (6.6). Replicas wait until the Terraform AWS provider supports them (revised 2026-12-28; [section 13](#13-decisions), decision 5) |
| **Feature plan** | **Plus in prod, Essentials in local, dev, sbx and stg** (decided 2026-12-20; [section 13](#13-decisions), decision 1) |
| **Sign-up** | Invite-only in every environment (local, dev, sbx, stg, prod) and every location; no self sign-up anywhere. Google works only for an invited user (decided 2026-12-27; [section 13](#13-decisions), decision 6) |
| **One account per email** | Within a pool, a first Google sign-in joins the existing account with the same verified email (decided 2026-12-21; [section 13](#13-decisions), decision 7) |
| **User ID** | buddy-app's own permanent `uid`, not Cognito's `sub`: every service keys data by `{uid, location}`, and the access token carries the `uid`, so a lost pool can be rebuilt without losing anyone's data (decided 2026-12-27; [section 13](#13-decisions), decision 8; 5.3, 6.6) |
| **Edge and network** | One CloudFront distribution with WAF in front of the app and the API; a regional WAF on each pool in stg and prod; two Lambda@Edge functions (token handler, JWT check); ALBs locked to CloudFront. No API Gateway, identity pools or ALB Cognito action (6.4) |
| **Roles** | None at launch: every caller is a parent. Cognito groups if a role is ever needed (4.12) |
| **Cost** | Essentials: free up to 10,000 monthly active users (MAU), then $0.015 per MAU. Plus: $0.02 per MAU from the first user. Not running an auth service saves about $243 a month in prod ([section 11](#11-pricing)); other providers compared in 11.4 |

```
  Web / mobile
     │  1. pick country → location (remembered on the device)
     │  2. open that location's managed login (OAuth 2.0 code + PKCE)
     ▼
  ┌───────────────── Cognito user pools (one per location) ─────────────────┐
  │ ap-south-1: in · apac · me     eu-west-1: eu     us-east-1: us · br     │
  │ passwords, passkeys, MFA, Google, tokens; WAF (stg, prod); SES          │
  └─────────────────────────────────────┬───────────────────────────────────┘
     3. access token (iss = the pool)   │
     ▼                                  ▼
  ┌──────────────────────────────────────────────────────────────┐
  │ CloudFront + WAF + Lambda@Edge: verifies the Cognito token,  │
  │ maps iss → location → region, forwards to that region's ALB  │
  └───────┬────────────────────────┬─────────────────────┬───────┘
          ▼                        ▼                     ▼
     ap-south-1               eu-west-1              us-east-1
     services (ECS)           services (ECS)         services (ECS)
     verify the token again; query with {uid, location}
          │                        │                     │
  MongoDB Atlas, keyed {location, _id}: one cluster per region (2.3; ap-south-1 only until
  phase 5)
```

---

## 2. One user pool per location

A Cognito user pool is **regional**: AWS stores its user profiles only in the region where the pool
was created. Each location gets its own pool in its region:

| `location` | Region | User pool (per environment) | Managed login domain | Atlas zone (option A, 2.3) |
|---|---|---|---|---|
| `in` | ap-south-1 | `buddy-<env>-in` | `[<env>-]auth-in.<domain>` | APAC |
| `apac` | ap-south-1 | `buddy-<env>-apac` | `[<env>-]auth-apac.<domain>` | APAC |
| `me` | ap-south-1 | `buddy-<env>-me` | `[<env>-]auth-me.<domain>` | APAC |
| `eu` | eu-west-1 | `buddy-<env>-eu` | `[<env>-]auth-eu.<domain>` | EU |
| `us` | us-east-1 | `buddy-<env>-us` | `[<env>-]auth-us.<domain>` | AMERICAS |
| `br` | us-east-1 | `buddy-<env>-br` | `[<env>-]auth-br.<domain>` | AMERICAS |

**Managed login domains** are flat names directly under the environment's domain (`<domain>`, its
`DOMAIN_NAME` GitHub variable, which `infra-live-edge` takes as `domain_name`; `local` uses dev's;
`<app-domain>` is the app's own host): `auth-<location>.<domain>` in prod and
`<env>-auth-<location>.<domain>` in the other environments, written
`[<env>-]auth-<location>.<domain>` in this plan. For the `in` pool: `local-auth-in.<domain>`,
`dev-auth-in.<domain>`, `sbx-auth-in.<domain>`, `stg-auth-in.<domain>` and `auth-in.<domain>`. Each
pool needs its own domain (a custom domain serves one pool, and a pool has at most one custom
domain), and each pool's passkey relying party ID is set to its domain, so passkeys never cross
environments or locations. Flat names keep `<domain>` itself as every domain's parent (6.5). The
us-east-1 wildcard certificate `*.<domain>` that the edge already uses (`docs/environments.md`)
covers them.

A pool per location, not per region, means the pool *is* the location. The issuer in every token
then tells the edge and the services the user's location; the location needs no custom attribute
or claim. Cognito charges per monthly active user, not per pool, and each user is in one pool,
so six pools cost the same as one.

### 2.1 Residency rules

1. **Generate the pools from `routing.json`.** Terraform reads `shared/routing.json` (`regions` and
   their `locations`), the same way `infra-live-edge/terraform/routing.tf` does. A new location there
   is a new pool.
2. **A user stays in their pool for life.** Cognito can't export password verifiers or passkeys, so
   a user can't be copied to another pool. This matches the rule that `location` never changes
   (`GLOBAL_ROUTING_MONGO.md` 3.3).
3. **Store as little as possible in Cognito:** email, `email_verified`, the `uid` (`custom:uid`,
   5.3), whether the first-run step is done (`custom:onboarded`, 4.8), MFA and passkey settings, the password verifier and linked Google identities. **No names,
   phone numbers, address or country.** Those live in the `users` database in the user's region.
4. **Send email from the same region.** Each pool sends through **Amazon SES in its own region**.
5. **Encrypt each pool at rest with Cognito's default AWS-owned key.** Cognito also supports a
   customer-managed KMS key, but the Terraform AWS provider has no setting for it yet, and this
   project changes AWS only through Terraform. The data stays in the pool's region either way. A
   customer-managed key would add control of the key and a CloudTrail entry for each use, and a
   multi-Region one is what replicas need (rule 6). Revisit it when the provider supports it; the
   API can set it on an existing pool (`UpdateUserPool`, `KeyConfiguration`).
6. **No replicas for now; if they're added, only within the jurisdiction.** Every pool is in one
   region ([section 13](#13-decisions), decision 5, revised 2026-12-28): replication needs a
   multi-Region customer-managed key on the pool, which the Terraform AWS provider can't set yet. If
   replicas are added once it can, each stg and prod pool gets one, in a second region of the same
   jurisdiction:

   | Primary region | Pools | Replica region | Jurisdiction |
   |---|---|---|---|
   | ap-south-1 (Mumbai) | `in`, `apac`, `me` | ap-south-2 (Hyderabad) | India |
   | eu-west-1 (Ireland) | `eu` | eu-central-1 (Frankfurt) | EU |
   | us-east-1 (N. Virginia) | `us`, `br` | us-west-2 (Oregon) | US |

   local, dev and sbx would still have none.
7. **No analytics integrations.** Pinpoint analytics would send data to us-east-1.
8. **Protect each pool with AWS WAF in its region (stg and prod).** A regional web ACL on every pool
   covers managed login and the Cognito API. local, dev and sbx run without it (`enable_waf`, 6.1).

### 2.2 While `served_from` keeps stg and prod in ap-south-1

stg and prod serve every location's API calls from ap-south-1 (`served_from`, DEC-01) until
per-location storage exists (2.3). The user pools are in their own regions from the start, so:

- **Credentials go straight from the user's device to their pool.** An EU user signs in at
  `[<env>-]auth-eu.<domain>` in eu-west-1. Their password, passkey and MFA codes never reach
  ap-south-1.
- **API calls** reach ap-south-1, as every other piece of data does while `served_from` is in force
  ([data-residency.md](data-residency.md)).
- When stg and prod leave `served_from`, the edge routes each location to its own region. The pools
  need no change.

### 2.3 Database layout: two options

Per-location storage could take two forms: **option A, an Atlas Global Cluster** (M30+, one zone
per backend region), the earlier decision, or **option B, one Atlas cluster per region**.
**Decided 2026-12-30: option B, in all three regions** (13.1, item 2), as recommended. Why: the
Cognito plan removed the shared collections that forced A; B costs about $180–210 a month per
environment against $1,200+; it keeps data in its region by which cluster a region reaches, not
by zone ranges; and only the `eu`, `us` and `br` data moves. The cost accepted with it: three
clusters to run, each with its own connection budget, alarms and upgrades. The full comparison
and the list of changes are in [production-readiness-review.md](production-readiness-review.md),
DB-01, "Option B"; phase 5 builds them (section 9).

**B becomes simple once this plan is built.** Today auth's collections `email_index`,
`allowed_emails`, `deletions`, `admin_count` and `worker_state` are unsharded and need one global
place, which only a Global Cluster has: `email_index` and `allowed_emails` keep one email unique
across every region, and the others are counted or claimed across all users. This plan removes all
of them (section 7), so B needs no redesign of those collections: each pool keeps email unique
within its location (decision 3), invitations replace the allow-list (4.2), and the `users` service
keeps the deletion record by `{uid, location}` (4.9). Every query then reads one user's `{uid,
location}`, which lives in one region.

| | A: Global Cluster (not chosen) | B: one cluster per region (decided) |
|---|---|---|
| Layout | One cluster, zones APAC (`in`, `apac`, `me`), EU (`eu`), AMERICAS (`us`, `br`) | ap-south-1: today's M10 (`in`, `apac`, `me`); eu-west-1: M10 (`eu`); us-east-1: M10 (`us`, `br`), each created in phase 5 |
| Smallest size and cost | M30 per zone, about $1,200+ a month | M10 per region, about $180–210 a month (list prices; check Atlas's pricing) |
| Sizing per region | Per zone, M30 minimum | Fully independent |
| What keeps data in its region | The zone ranges | Which cluster each region's services connect to |

**The rest of this plan is the same under both.** The pools, managed login, tokens, the token
handler, the triggers, routing by `iss` and the `{uid, location}` key don't depend on the
database. Under B, four things in this plan change, all in phase 5 (the infrastructure
changes, such as managing the clusters in Terraform and the files B retires, are in DB-01's
"Option B"):

1. **`backend/common/cognito.py`** also refuses a token whose location the region doesn't serve (403),
   since a request in the wrong region would otherwise write into the wrong cluster. Under A, such a
   write still lands in the right zone.
2. **`users.delete <location> <uid>`** (4.10) runs as a one-off task in the user's region.
3. **Phase 5** (section 9) creates the eu-west-1 and us-east-1 clusters instead of a Global Cluster,
   and moves the `eu`, `us` and `br` users' documents, and their uploads in the ap-south-1 uploads
   bucket, written while `served_from` was in force, to their region. Every location is invite-only
   (decision 6), so only invited users' data needs moving. The move needs a cutover: copy, then
   pause those locations' writes (or run a final catch-up copy) while the edge switches them to
   their region, so nothing written in ap-south-1 during the copy is lost.
4. **Each region's capacity** (`mongodb_connection_budget`, `max_capacity`, `mongodb_max_pool_size`)
   needs per-region values, because each cluster has its own connection limit.

---

## 3. Who does what

### 3.1 Cognito

| Capability | Cognito feature | Lowest plan with it |
|---|---|---|
| Sign-up and sign-in pages | Managed login, branded with the managed login branding editor | Essentials |
| Passwords | Password policy (15+ characters with no class rules, decision 9), password history | Essentials |
| Passwordless | Passkeys (up to 20 per user) and email one-time codes | Essentials |
| MFA | Authenticator app (TOTP) and email codes. SMS off | TOTP: Lite; email codes: Essentials |
| Google sign-in | Google as a social identity provider on every pool, shown on managed login | Lite |
| Email verification, password reset, email change | Built in, sent by the pool's regional SES | Lite |
| Tokens | ID, access and refresh tokens, signed by Cognito. Access token 5 minutes, refresh 30 days, refresh-token rotation, token revocation | Rotation: Essentials |
| Sign-out | Global sign-out and token revocation | Lite |
| Lockout and throttling | Built-in lockout after repeated failures; AWS WAF on the pool in stg and prod (6.1) | Lite |
| Compromised-credential detection | Blocks sign-up, sign-in and password change with leaked credentials | **Plus** |
| Risk-based sign-in | Adaptive authentication: more checks or a block for risky sign-ins | **Plus** |
| Sign-in event logs | User activity logs exported to CloudWatch Logs or S3 in the pool's region | **Plus** |
| Encryption at rest | Cognito's default AWS-owned key (a customer-managed key isn't in the Terraform provider yet, 2.1 rule 5) | Every plan |

Lambda triggers: **two.** Pre sign-up (4.11), so an email has one account in its pool whether the
user signs in with a password, a passkey or Google; and Pre token generation (v2, Essentials and
Plus), which copies the user's `uid`, and `onboarded` once the first-run step is done, into the
access token (4.8, 5.3). No other trigger: each one is
custom authentication code to own and defend.

### 3.2 buddy-app

| Responsibility | Where | How |
|---|---|---|
| Location picker | Web and mobile | The first screen asks for the country (`shared/routing.json`; blocked countries aren't listed), maps it to a location, opens that pool's managed login, and remembers the location on the device |
| Web token handler | Lambda@Edge | For the web app only: exchanges the sign-in code, keeps the tokens in `HttpOnly` cookies, refreshes and signs out (5.1) |
| Token checks at the edge | Lambda@Edge | Verifies the Cognito access token and routes by `iss` (section 5) |
| Token checks in each service | `backend/common/cognito.py` | Verifies the token again, reads the `uid` claim and the location from `iss`, queries with `{uid, location}` |
| Consent and adult confirmation | `users` service | First-run step after the first sign-in (4.8) |
| User IDs, invitations and pool recovery | `users` service | Creates each user's `uid` and invites them (`users.invite`, 4.2); rebuilds a lost pool from its records (`users.recover_pool`, 6.6) |
| Account export | `users` service | 4.6 |
| Account settings | `users` service | Email change and sign out everywhere, with the user's access token (4.4, 4.7) |
| Account deletion | `users` service | Orchestrates the services' deletion, then deletes the Cognito user (4.9) |
| One account per email | Pre sign-up trigger | Links a first Google sign-in to the existing account and refuses duplicates (4.11) |
| Inactive accounts | `users` worker | Warns at 23 months without activity, deletes at 24 (section 15) |
| Admin operations | `users` one-off tasks; AWS console or CLI with IAM | `users.invite`, `users.lock`, `users.delete` and `users.recover_pool`, and Cognito admin actions; no admin APIs in the app (4.10) |

### 3.3 What's central and what's per location

There's no central user directory, by design: an EU user's credentials, passkeys and MFA settings
exist only in eu-west-1 (2.1, decision 3). What users see is still one product, because everything
around the accounts is shared:

| Shared by every location | Per location |
|---|---|
| One app domain and one CloudFront distribution: the web app, the `/auth/*` token handler and `/api/*` (6.4) | The user pool, and so the accounts: the same email in two locations is two accounts (4.1) |
| One sign-in entry point, `GET /auth/signin?location=<location>`, which sends the user to their pool's managed login | The managed login domain, `[<env>-]auth-<location>.<domain>` (section 2), with the same branding on every pool |
| One JWT check at the edge, which accepts every pool's tokens and routes by `iss` (section 5) | The location remembered on the device; on a new device the user picks their country again, and "Signed up in another region?" catches a wrong pick |
| One Google OAuth client, with every pool's redirect URL | Per **region**, shared by that region's pools (ap-south-1 serves `in`, `apac` and `me`): SES, the WAF web ACL (stg and prod) and the Pre sign-up and Pre token generation functions |
| One Terraform module, `modules/cognito`, so password policy, MFA, token lifetimes and the triggers match everywhere | Admin work: the administrator opens the location's pool; there's no single list of every user (4.10) |

The choice of database layout (one Global Cluster or one cluster per region, 2.3) doesn't change
any of this: sign-in is Cognito's job, and every service query stays `{uid, location}`.

A single central pool would make sign-in and admin simpler, but every user's credentials would live
in one region. That reverses decision 3 and makes the EU credentials a permanent transfer under
Standard Contractual Clauses, so this plan keeps a pool per location.

---

## 4. Flows

### 4.1 Choosing the location

```
App start, no location remembered
  → country picker (routing.json, blocked countries absent)
  → location = country's location → remember {location} on the device
  → web: GET /auth/signin?location=<location> (5.1); mobile: Amplify for that pool (4.3)
  → both end at https://[<env>-]auth-<location>.<domain>/oauth2/authorize?response_type=code&
         client_id=<that pool's client>&code_challenge=…&code_challenge_method=S256&
         scope=openid+email+aws.cognito.signin.user.admin&redirect_uri=…
```

- The user can change the remembered location from the sign-in screen ("Signed up in another
  region?").
- **One email per location, not one per platform.** Each pool keeps email unique within itself.
  The same email in two locations is two separate accounts, each under its own jurisdiction's
  rules. There's no global email index ([section 13](#13-decisions), decision 3). Within a pool an
  email has one account, whether it signs in with a password, a passkey or Google (4.11).
- **Keeping people in the right location:**
  - The invitation email and the first-run step (4.8) name where the account is stored, for
    example "Your account and data will be stored in Europe".
  - A failed sign-in shows "Make sure you chose the country you signed up with", next to "Signed up
    in another region?".
  - A user with an unwanted second account asks the administrator, who deletes it with the normal
    deletion (4.10, 4.9).
- The country picked here is saved to the user's profile in the first-run step (4.8). The `users`
  service accepts only a country whose location is the token's pool.

### 4.2 Sign-up: invite-only everywhere

Every pool in every environment (local, dev, sbx, stg and prod) is **invite-only**
([section 13](#13-decisions), decision 6): `AllowAdminCreateUserOnly` on the pool, so managed login
shows no "Sign up" link and Cognito's `SignUp` API is refused. dev and sbx test users are invited
the same way, so the flow tested there is the one prod runs.

1. The invitee tells the administrator their country, which gives the location and so the pool
   (4.1).
2. The administrator runs `python -m users.invite <location> <email>`, a one-off ECS task of the
   `users` service in the region that serves that location (ap-south-1 for every location in stg
   and prod while `served_from` is in force). It creates the user's `uid` (a random UUID) and their
   record in `users` (email, location, `uid`, status `invited`), then calls `AdminCreateUser` on the
   pool with the email, `email_verified = true` and `custom:uid` (5.3). Cognito emails a temporary
   password through the pool's SES, using the pool's invitation template, which carries the
   location's managed login link.
3. The invitee signs in on managed login with the temporary password, sets their own password, can
   add a passkey or MFA, or from then on use Continue with Google (4.11).
4. Back in the app, the first-run step (4.8) asks for the details today's `Register` page collects,
   apart from the email and password: names, address, country, plus the consents.
5. The temporary password is valid for 7 days (`temporary_password_validity_days`). Each week the
   administrator lists the pending invitations (`ListUsers` with the filter `cognito:user_status =
   "FORCE_CHANGE_PASSWORD"`) and deletes the expired ones with `users.delete <location> <uid>`
   (4.10), which also deletes their `invited` record, so neither keeps the email of someone who
   never joined. Resending is `AdminCreateUser` with `MessageAction = RESEND`.

**Google can't get round the invitation.** Google is on every pool, but the Pre sign-up trigger
(4.11) refuses a Google sign-in whose email has no invited account in that pool, and links it when
one exists. So Google is only another way for an invited user to sign in.

### 4.3 Sign-in

Managed login offers password, passkey, email code and Google, followed by MFA when the user has set
it up. On Plus, adaptive authentication asks for MFA or blocks the sign-in when the risk is high.
Managed login then redirects with an authorization code:

- **Web:** to `https://<app-domain>/auth/callback`, where the edge token handler (5.1) exchanges the
  code and sets `HttpOnly` cookies. **The web app's JavaScript never sees a token.** It learns who is
  signed in from `GET /api/v1/users/me`.
- **Mobile:** the system browser (ASWebAuthenticationSession on iOS, Custom Tabs on Android), never a
  web view (RFC 8252). AWS Amplify Auth (`signInWithRedirect`), configured at runtime for the
  remembered location's pool, exchanges the code with PKCE and stores the tokens in the Keychain or
  Keystore.

### 4.4 Refresh and sign-out

- **Refresh:** rotation is on, so each refresh returns a new refresh token and invalidates the old
  one. Web: the page calls `POST /auth/refresh` when an API call returns 401, and the edge token
  handler refreshes from the cookie. Mobile: Amplify refreshes from the Keychain or Keystore.
- **Sign-out:** the refresh token is revoked and managed login's logout endpoint is opened. Web:
  `POST /auth/signout` at the edge also clears the cookies. Mobile: Amplify `signOut`.
- **Sign out everywhere:** `POST /api/v1/users/me/signout-everywhere`; the `users` service calls
  `AdminUserGlobalSignOut` on the account's username, which revokes every refresh token of the
  user, on every device (`GlobalSignOut` with the caller's token does the same in Cognito, but
  Moto refuses it, so the local stack couldn't run it; 6.3).
- Access tokens last **5 minutes**, so a revoked or disabled user loses API access within 5 minutes.

### 4.5 Password reset

Managed login's "Forgot password": a code from the pool's regional SES, then a new password. On Plus,
a known-leaked new password is refused. The response is the same whether or not the email has an
account.

### 4.6 Account export (GDPR Articles 15 and 20)

`GET /api/v1/users/me/export`, routed to the user's region by the token. The `users` service asks
every service's internal API for `{uid, location}`'s data, adds `AdminGetUser` output from the
user's pool (email, `email_verified`, MFA methods, linked Google identity, created date; never
credentials), and returns one machine-readable JSON file. Each service answers from its own region
(its zone under option A, its region's cluster under option B; 2.3), so the export never reads
another jurisdiction's data.

Each service's part is `GET /internal/export/{location}/{user_id}` (`common/export.py`), which
only `users` may call: the documents in the collections it owns, read by `{location, user_id}` as
its deletion is, so the export returns what deletion removes. Copies of another service's data
(`child_access`, the `*_inputs` collections) are left to their owner. Photos come back as
presigned links that last the uploads' URL lifetime. The export is all or nothing: one service
that can't answer makes it a `503 export_unavailable`, since a partial copy would read as the
whole one.

### 4.7 Email change (GDPR Article 16)

Cognito-native, through the `users` service, because the web page never holds a token:

1. `POST /api/v1/users/me/email` with the new address. The `users` service calls
   `UpdateUserAttributes` with the user's access token, and Cognito sends a code to the new address.
2. `POST /api/v1/users/me/email/verify` with the code. The `users` service calls
   `VerifyUserAttribute`.
3. Once `VerifyUserAttribute` succeeds, `users` updates the email in the user's record (5.3).

The mobile app's access token also carries the `aws.cognito.signin.user.admin` scope, so an email
could be changed by calling Cognito directly. So on `GET /api/v1/users/me`, which both apps call at
start-up, `users` compares its record's email with Cognito's (`GetUser` with the user's access
token) and takes Cognito's verified address if they differ. The same scope allows `DeleteUser`: when
`GetUser` reports that the user no longer exists (and an admin lookup agrees), `users` starts
the deletion (4.9). If it can't (Cognito or the ledger unreachable), it logs
`users.deletion.not_started`, which the `users-deletion-not-started` alarm watches in stg and
prod; `users.delete` starts it then.

The pool keeps the original email active until the new one is verified
(`AttributesRequireVerificationBeforeUpdate`). These calls need the `aws.cognito.signin.user.admin`
scope on the access token (6.1).

### 4.8 First-run step: consent and adult confirmation (GDPR Articles 6, 7 and 8)

After the first sign-in, before any other screen, the app asks for:

- the country (prefilled from 4.1, validated against the pool's location);
- the details today's `Register` page collects, apart from the email and password: first,
  middle and last name and the address (the profile);
- confirmation that they're an adult and the child's parent or guardian;
- acceptance of the terms, the privacy notice and the processing of the child's data.

The `users` service stores `country_code`, `adult_confirmed_at` and
`consents: [{type: "terms" | "privacy" | "child_data", version, accepted_at}]` in the user's region.
Every other API refuses the user (`403 onboarding_required`) until this is done. Withdrawing
`child_data` consent starts the child-data purge. This record is the evidence for Article 7(1).

How the other services know, with no lookup (decision 10): once the record is stored, `users` sets
the pool's `custom:onboarded` attribute to `"true"` (`AdminUpdateUserAttributes`), and the Pre
token generation trigger copies it into the access token as the `onboarded` claim. The app then
refreshes its tokens (the web app through `/auth/refresh`, the mobile app with a forced refresh)
and carries on. The policies in `backend/common/authz.py` refuse a token without the claim with
`403 onboarding_required` in every service but `users`, whose first-run and account routes accept
it. No app client may read or write the attribute (6.1). Withdrawing `child_data` consent sets it
to `"false"`, so within 5 minutes, at the next refresh, the user is back at the first-run step.

Withdrawing (decision 12) is `DELETE /api/v1/users/me/consents/child_data`. `users` sets the
attribute first, so a failure after it only asks the parent to consent again; then, in one
transaction, the consent leaves `consents`, a `consent_withdrawals` entry records its version and
time (the evidence that processing stopped), `onboarded_at` is cleared and
`user.child_data_withdrawn` goes in the outbox. `children` purges at once every child added under
the withdrawn consent, live or deleted, each as its 30-day purge would (a tombstone and `child.deleted`, which
every circle deletes that child's data on), and keeps the withdrawal's time for a day: an access
token issued before it still claims `onboarded` for up to 5 minutes, so creating a child with one
is refused. The account, the profile and the sign-in stay.

The purge removes only the children the withdrawal covers: each child records when the access
token that created it was issued (`token_iat_ms`), and the purge takes those issued at or before
the withdrawal, which every child created before it is. A parent who withdraws, consents again and
adds a child before `children` handles the event (a worker down, a redrive from the dead-letter
queue) keeps that child, since its token is newer. A withdrawal handled after the account's
deletion does nothing: the deletion has removed the children, and no marker is kept for a deleted
user.

### 4.9 Account deletion (GDPR Article 17)

`DELETE /api/v1/users/me`:

1. The `users` service writes the ledger entry (below). If it fails, nothing has started and the
   request can be repeated.
2. In one transaction in the user's zone, it records the deletion on the user's `users.accounts`
   record and puts `user.deletion_requested` in its outbox. From here the deletion has started.
3. It calls `AdminDisableUser` and `AdminUserGlobalSignOut` on the user's pool: no new sign-ins,
   every refresh token revoked, API access ends within 5 minutes (each service refuses the
   user's writes once it has written their tombstone). This comes after the commit, so a Cognito
   failure can't leave a disabled user whose deletion never started (they couldn't sign in to
   ask again); the `users` worker's sweep retries it.
4. Each service deletes its data for `{uid, location}` and publishes `user.data_deleted`.
5. When every service has confirmed, the `users` service calls `AdminDeleteUser` on the user's pool,
   then, in one transaction, deletes its profile and account record and writes the user's
   tombstone.

A stuck deletion resumes from the account's deletion record: the `users` worker's sweep, every 10
minutes, retries step 3 and a step 5 that stopped, and logs `users.deletion.stuck` for one older
than 24 hours (the `users-deletion-stuck` alarm). Cognito keeps no backups, so the Cognito user is
gone at step 5.

- **The deletion record holds the `uid`, the location and each service's progress, not the email,**
  and is kept until every service has confirmed. If the pool no longer exists, step 4's
  `AdminDeleteUser` is skipped.
- **Coming back after deletion is a new account.** The person asks for a new invitation (4.2), which
  creates a new `uid`. `users.invite` refuses an email that still has a profile or a Cognito user,
  so a re-invitation waits until the deletion has finished: nothing of the old account returns, the
  first-run step (4.8) runs again, and Google is linked afresh. Data of the old `uid` still being
  purged can never attach to the new one.
- **Every deletion is also written to a deletion ledger outside MongoDB**: an S3 bucket per region
  in `infra-live-identity`, with Object Lock, one object per deletion holding only the `uid`, the
  location and the time. A restored Atlas backup brings back the `users` database as it was, without
  the deletion records made since, so the ledger is what survives the restore. The bucket's default
  retention (governance mode) locks each object for at least as long as the oldest Atlas backup is
  kept, and `force_destroy` is off, so a destroy of the identity stack can't remove the bucket while
  it holds entries.
- **After restoring an Atlas backup**, replay the ledger's deletions made since the backup was taken
  (`python -m users.replay_deletions <location>`) before anything else, so a user erased after the
  backup stays erased. A deletion the backup caught part-way (the restored record shows it open) is
  started again too: its confirmations are cleared and `user.deletion_requested` is sent again at a
  new version, since a service that deleted after the backup got the user's data back.

### 4.10 Admin operations

buddy-app has one administrator. They work in the **AWS console or CLI**, signed in with IAM and MFA:

| Task | Cognito action |
|---|---|
| Invite a user (4.2) | `python -m users.invite <location> <email>` (a one-off ECS task: creates the `uid`, then `AdminCreateUser`); `AdminCreateUser` with `MessageAction = RESEND` to resend |
| Withdraw an unused invitation | `python -m users.delete <location> <uid>` (4.9): the same deletion as any other; an invited user has no service data, so every service confirms at once |
| Lock / unlock | `python -m users.lock <location> <uid>` / `users.unlock <location> <uid>`, one-off ECS tasks: `AdminDisableUser` + `AdminUserGlobalSignOut` / `AdminEnableUser`, and the `locked` status recorded in `users`, so a pool recovery (6.6) keeps the user locked |
| Look up a user | Pick the location's pool, then `AdminGetUser` or `ListUsers` (`custom:uid` gives the user's `uid`) |
| Rebuild a lost pool | `python -m users.recover_pool <location>` (6.6) |
| Delete a user on request | A one-off ECS task of the `users` service, `python -m users.delete <location> <uid>`, which runs 4.9 |

Every action is in CloudTrail with the IAM identity. There are no admin APIs or admin screens in the
app, and no cross-jurisdiction user listing, because each pool is listed on its own.

### 4.11 One account per email: linking Google (decided 2026-12-21)

Cognito keeps a Google sign-in and a password account as two users with two `sub`s, even with the
same email. A **Pre sign-up trigger** on every pool joins them, using AWS's documented
`AdminLinkProviderForUser`. It runs only when Cognito is about to create a user:

| Trigger source | Case | What the trigger does |
|---|---|---|
| `PreSignUp_ExternalProvider` | First Google sign-in, and Google says the email is verified | Looks up a user with that email in the same pool (`ListUsers`, filter `email = "<address>"`). If one exists with `email_verified = true`, links the Google identity to it (`AdminLinkProviderForUser`, source attribute `Cognito_Subject`). From then on the user signs in to their existing account, with its `uid` and data. The sign-in that does the linking may fail once with an error from Cognito (a known behaviour when linking in Pre sign-up); managed login then needs a second "Continue with Google", which reaches the linked account. The app's sign-in error screen says to try again |
| `PreSignUp_ExternalProvider` | A user with that email exists but hasn't verified it | Refuses: "Finish signing up with your email first." Linking to an unverified account would let whoever created it take over the Google user's account |
| `PreSignUp_ExternalProvider` | No user with that email | Refuses: "Ask for an invitation first." Every pool is invite-only (4.2) |
| `PreSignUp_ExternalProvider` | Google says the email isn't verified | Refuses |
| `PreSignUp_SignUp` | Password or passkey sign-up with an email that already has a Google account | Refuses: "This email signs in with Google." Can't happen in an invite-only pool (Cognito refuses `SignUp` first); kept as a safeguard |
| `PreSignUp_AdminCreateUser` | An invitation (4.2) | Allows |

- **One function per region**, attached to every pool in that region. Python, in
  `modules/cognito/functions/pre_signup.py`, so local, dev, sbx, stg and prod run the same code.
- **Least privilege:** its role may call only `cognito-idp:ListUsers` and
  `cognito-idp:AdminLinkProviderForUser` on the pools of its own region. It logs the pool, the trigger
  source and the outcome, never the email.
- **Linking is permanent.** A linked user always signs in to the same account, by password, passkey
  or Google. Deleting the account (4.9) deletes the link with it.
- **Tested in dev** against a real pool, including the linking sign-in and the one after it (to see
  exactly what the user meets on the first try), with unit tests for every row of the table.
- The Google provider maps only `email` and `email_verified`, never `custom:uid`: mapped attributes
  are rewritten at every federated sign-in, and the `uid` comes only from the invitation (5.3).
- The trigger runs in every pool from the start. **Check in dev** that linking works for an invited
  user who hasn't yet replaced the temporary password (`FORCE_CHANGE_PASSWORD`), and what state
  the user is in afterwards; if it doesn't, the trigger refuses Google until the user has signed in
  once with the temporary password.

### 4.12 Roles, if the app needs them again

At launch there are no roles. `backend/common/permissions.py`'s `parent` and `admin` roles and the
admin permissions are deleted (section 7), every caller is a parent, and every route checks only that
the data is the caller's own (`{uid, location}`). The admin role goes because its permissions
(`accounts:list`, `profiles:read:any`, `children:read:any`) would let one person read users in every
jurisdiction from the app, and with six pools the administrator would need an account in each. Admin
work is in the AWS console instead (4.10).

Cognito can carry roles, but it never enforces them: it puts them in the token, and the edge and the
services check them. If a role is needed later (a support role, for example):

| Option | What it gives | When to use it |
|---|---|---|
| **User pool groups** (recommended) | Groups in each pool, assigned with `AdminAddUserToGroup`; Cognito puts them in the `cognito:groups` claim of the ID and access tokens | Roles that are a list of names. Bring back a role → permission table in `permissions.py` (section 7 deletes today's) and `require(...)` checks on the routes that need them; `backend/common/authz.py` reads the role from `cognito:groups` (no group = `parent`) instead of the permission cache. The edge can also refuse `/api/v1/admin/*` without the group |
| Custom scopes (resource servers) | Scopes in the access token's `scope` claim | Per app client, not per user; per-user scopes need the trigger below |
| Pre token generation trigger (v2, Essentials and Plus) | A Lambda that adds claims or scopes as each token is issued | Roles that depend on more than a group list. The Pre token generation trigger that adds the `uid` (5.3) would add them too |
| Amazon Verified Permissions | Cedar policies checked per request, with Cognito as the identity source | Fine-grained rules (per-child sharing, organisations). Charged per check |

A role change reaches the token at the next refresh, within 5 minutes, like revocation (section 5).
Cognito never checks ownership (this child belongs to this parent); that stays in the services.
Bringing a role back is a decision on which data it may see in each location, not only a code change.

---

## 5. Token verification

| Where | What |
|---|---|
| **Lambda@Edge** | Reads the access token from the `__Host-access` cookie (web) or `Authorization: Bearer` (mobile). Checks it against every pool of the environment with the rules of AWS's `aws-jwt-verify`, written out with Node's built-in `crypto` (decided in phase 2b: no bundled dependency). Accepts only access tokens (`token_use = access`) from the environment's app clients (`client_id`), checks signature, expiry and issuer, maps `iss` → location → region, and forwards to that region's ALB. Anything else is a 401. The pools' JWKS are embedded at deploy time (Lambda@Edge has no environment variables); when a token carries a key ID (`kid`) that isn't embedded, the function fetches that pool's JWKS (at most once a minute per pool) and keeps it, so a Cognito key rotation needs no redeploy; a fetch that fails is a 503 |
| **Each service** (`backend/common/cognito.py`) | Verifies the same token with the pools' JWKS (cached; an unknown `kid` refetches at most once a minute per pool, and with no keys at all the request is a 503), and reads the `uid` claim (the user id) and the location (from `iss`). Every query includes `{uid, location}`, so a token from one pool can never read another location's data |
| **Revocation** | Access tokens last 5 minutes. Disabling, deleting or globally signing out a user revokes their refresh tokens at once, so API access ends within 5 minutes. No revocation cache |
| **User id** | buddy-app's `uid` (5.3), from the access token's `uid` claim. Every service keys its documents by `{location, uid}`. A token without a `uid` is refused (`403 account_not_linked`) |
| **Keys** | Cognito signs the tokens and rotates its keys. buddy-app holds no signing keys |

### 5.1 Web token handler (decided 2026-12-20)

The web app keeps its tokens in `HttpOnly` cookies set at the edge, so no script on the page,
including an injected one, can read them. It follows AWS's published
`cloudfront-authorization-at-edge` pattern, extended to one pool per location. It's a small amount
of code buddy-app owns: four Lambda@Edge paths on the same CloudFront distribution as the web app
and `/api/*`.

| Path | What it does |
|---|---|
| `GET /auth/signin?location=<location>` | Sets the `__Host-pkce-<state>` cookie (below; it holds the location too), then redirects to the location's managed login with `redirect_uri = https://<app-domain>/auth/callback` |
| `GET /auth/callback` | Finds the sign-in's `__Host-pkce-<state>` by the `state` it carries, picks the pool from it, exchanges the code with the web client's secret and the PKCE verifier, sets `__Host-access`, `__Secure-refresh` and `__Host-loc`, clears that cookie, redirects to the app |
| `POST /auth/refresh` | Calls `GetTokensFromRefreshToken` on the location's pool with the refresh cookie (rotation on), and sets the new cookies |
| `POST /auth/signout` | Revokes the refresh token, clears the cookies, redirects to managed login's logout endpoint |

| Cookie | Holds | Attributes | Lifetime |
|---|---|---|---|
| `__Host-access` | Access token | `HttpOnly; Secure; SameSite=Strict; Path=/` | 5 minutes |
| `__Secure-refresh` | Refresh token | `HttpOnly; Secure; SameSite=Strict; Path=/auth/` (sent only to the handler) | 30 days |
| `__Host-loc` | The location | `Secure; SameSite=Lax; Path=/` | 1 year |
| `__Host-pkce-<state>` | The location and PKCE verifier for one sign-in, named by its `state` so a sign-in started in a second tab doesn't replace the first's | `HttpOnly; Secure; SameSite=Lax; Path=/` | 10 minutes; cleared by the callback |

The two sign-in cookies are `SameSite=Lax` because the browser arrives at `/auth/callback` from
managed login, another site, and doesn't send `Strict` cookies on that navigation. `Lax` cookies are
sent on top-level `GET` navigations from other sites, but not on their `POST`s or embedded requests;
the `state` check protects the callback. The token cookies stay `Strict`.

- **No ID token in a cookie.** The page reads the profile from `GET /api/v1/users/me`.
- **CSRF:** `SameSite=Strict` token cookies, plus the edge rejects a state-changing request
  (`POST`, `PUT`, `PATCH`, `DELETE`) that carries an `Origin` other than the app's own, or, without
  `Origin`, a `Sec-Fetch-Site` showing another site. A request with neither header isn't from a
  browser page and passes, so the mobile app's requests do, as with today's `OriginCheckMiddleware`
  (`backend/common/origin.py`).
- **Web app client:** a confidential client (with a secret) used only by the handler; the secret is in
  Secrets Manager in us-east-1 and read by the Lambda@Edge function at cold start. PKCE stays on.
- **Residency:** the code exchange and refresh run at the CloudFront edge location nearest the user,
  calling the user's own pool. The tokens pass through that edge location in transit only, as every
  request already does ([data-residency.md](data-residency.md), "Edge request handling").
- **Content Security Policy** on the web app stays strict (no inline scripts), which also limits what
  an injected script could do with the session.

### 5.2 What changes in the edge JWT check

Cognito issues and signs the tokens, but nothing at CloudFront checks them, and Cognito doesn't know
which region serves a request. So `infra-live-edge/functions/jwt-validator-lambda.js.tpl` stays, and
is rewritten:

| | Today | With Cognito |
|---|---|---|
| Who signs tokens | buddy-app's `auth` service | Cognito, one pool per location |
| Signature keys | `jwt_public_keys`, built in at deploy | Every pool's JWKS, built in at deploy; an unknown `kid` is fetched from that pool's JWKS and kept, so Cognito's key rotation needs no redeploy |
| Claims | `iss` = `<app>-<env>`, `aud` = `<app>-api`, `type: access` | `iss` = one of the environment's pools, `token_use = access`, `client_id` = one of its app clients. **Cognito access tokens have no `aud`;** `client_id` takes its place |
| Location for routing | The token's `location` claim | From `iss`: each pool is one location |
| Token source | `__Host-access_token` cookie or `Authorization: Bearer` | `__Host-access` cookie (web) or `Authorization: Bearer` (mobile) |
| Paths without a session | Login, Google and health go to the bootstrap region; refresh and logout use the session as a routing hint, then the bootstrap region; register uses the session hint, then the `X-Client-Location` header, then the bootstrap region | **Removed.** Sign-in is managed login and the token handler (5.1), so every `/api/*` request but health needs a valid token. `X-Client-Location` and the bootstrap region go |
| `X-Origin-Verify` | Copied from the origin's custom header when the function re-points the origin | Unchanged |
| CSRF | `OriginCheckMiddleware` in every service | Also at the edge, with the same rule: a `POST`, `PUT`, `PATCH` or `DELETE` with another site's `Origin` (or, without `Origin`, another site's `Sec-Fetch-Site`) is refused; one with neither header, such as the mobile app's, passes (5.1) |

The function gets simpler: the paths without a session were its hardest part. Its tests
(`infra-live-edge/functions/jwt-validator-lambda.test.js`) are rewritten with it.

The check stays at the edge for two reasons. Routing must happen there, and only the token says
which location a request belongs to (trusting a client header instead would let a client pick its
region). And it refuses bad tokens before they reach an ALB; each service still checks again.

### 5.3 The user ID (`uid`)

buddy-app keys every user's data on its own permanent ID, not on Cognito's `sub`. A `sub` is unique
only within its pool: a recreated pool gives the same person a new one, and another provider would
give another. With buddy-app's own `uid`, the data never depends on a pool, so a lost pool can be
rebuilt (6.6) and a move away from Cognito needs no ID map (13.3).

- **Created by `users` at invitation** (4.2): a random UUID, never the email, never reused, even
  after deletion.
- **Stored in the pool as `custom:uid`**, an immutable custom attribute: Cognito lets it be set only
  when the user is created (`AdminCreateUser`), and no app client may write it, so a user can't set
  someone else's `uid`. App clients may read it.
- **Put in the access token** by the Pre token generation trigger (v2), as the `uid` claim, on every
  token Cognito issues, with the `onboarded` claim once the first-run step is done (4.8). The
  services read both from there, with no lookup. The edge doesn't need it:
  it routes by `iss`.
- **`users` keeps the link** for every user: `uid`, location, verified email and status. Email
  changes (4.7) update it once Cognito has verified the new address, so recovery (6.6) invites the
  right address.
- A token without a `uid` (a user created in the console by hand, outside `users.invite`) is
  refused with `403 account_not_linked`.
- Cognito doesn't check that `custom:uid` is unique, so only `users.invite` and `users.recover_pool`
  set it: each checks the `uid` against `users`, and a user is never created with a `uid` by hand.

---

## 6. Infrastructure

### 6.1 Terraform

| Where | What |
|---|---|
| `modules/cognito/` | One user pool: feature plan (`user_pool_tier`), deletion protection, password policy, MFA optional (TOTP and email, SMS off), passkeys (relying party ID set to the pool's custom domain), email through SES, encryption with Cognito's default AWS-owned key (2.1 rule 5), invite-only (`AllowAdminCreateUserOnly`, fixed in the module), the `custom:uid` attribute (String, immutable; custom attributes can't be changed or removed once added), temporary password validity (7 days), threat protection (Plus: full-function mode, user activity logs to CloudWatch Logs), Google identity provider, managed login domain and branding, app clients |
| App clients (per pool) | `web`: confidential (secret used only by the edge token handler, 5.1). `mobile`: public, no secret. `local` (the `local` pools' only client; they have no `web` or `mobile` client): public, no secret, the only client with `localhost` callback and sign-out URLs (6.3, mode 2). All: authorization code + PKCE only, scopes `openid email aws.cognito.signin.user.admin` (the last for 4.4 and 4.7), callback and sign-out URLs, access token 5 min, ID token 5 min, refresh 30 days, refresh-token rotation on, token revocation on, `prevent_user_existence_errors` on; `custom:uid` readable, not writable |
| `infra-live-identity/terraform/` (every environment) | One stack applied per environment and region, like the other stacks: `tfvars/{local,dev,sbx,stg,prod}.tfvars`, state at `terraform-state-files/{app_name}/{env}/identity/{region}/terraform.tfstate`, each environment in its own AWS account and `local` in dev's (6.3). One module call per location of the region (ap-south-1: `in`, `apac`, `me`; eu-west-1: `eu`; us-east-1: `us`, `br`), with the pools' app clients, SES, WAF, domains (on the us-east-1 wildcard certificate, section 2), Google provider, the Pre sign-up and Pre token generation triggers, the deletion ledger bucket (4.9), and the web clients' secrets in us-east-1. Writes pool IDs, issuers, client IDs and the deletion ledger bucket's name to SSM. Applied on its own, before the full stack, and never destroyed by the environment workflows or the scheduler (6.2, 6.5) |
| Replication and failover | Not built for now (decision 5). If added: a multi-Region customer-managed KMS key on each pool (`KeyConfiguration`), the updated issuer (`IssuerConfiguration`), ap-south-2 enabled (an opt-in region), a replica per stg and prod pool, its region's triggers, SES and WAF (`awscc_cognito_user_pool_regional_configuration_attachment`), and a Route 53 health check on the managed login domain (`Routing.Failover`) |
| SES | A verified domain identity with DKIM in each region (`<domain>`; `local-mail.<domain>` for `local`, 6.3), plus a configuration set. A DMARC record, `_dmarc.<domain>`, written by the ap-south-1 run only (one record per domain): `dmarc_policy` none in dev and sbx, quarantine in stg and prod (reject once the domain's mail is known to pass); `""` for `local`, whose `local-mail.<domain>` takes dev's record, and for a domain whose DMARC is kept elsewhere, since the record never overwrites one. In stg and prod, request SES production access in each region before the first invitation: in the SES sandbox, mail reaches only verified addresses. In local, dev and sbx, SES stays in the sandbox, so invitations reach only verified addresses |
| AWS WAF | `enable_waf`, like `infra-live-edge`'s: false in local, dev and sbx, true in stg and prod (`infra-live-identity/terraform/waf.tf`). When on, one regional web ACL per region, attached to every pool there: AWS managed common rules, known bad inputs and IP reputation list, and a rate limit per IP (100 in 5 minutes) on sign-in and password reset, from managed login (`/login`, `/forgotPassword`, `/confirmForgotPassword`) and the API (`InitiateAuth`, `RespondToAuthChallenge`, `ForgotPassword`, `ConfirmForgotPassword`). The token requests aren't rate-limited per IP: the web app's come from the edge token handler (5.1), so many users share its AWS addresses. No CAPTCHA rule on the TOTP registration path. Requests are logged to CloudWatch (`aws-waf-logs-…`, in the pool's region, kept `log_retention_days`), with the `authorization` and `cookie` headers and the query string (Google's one-time code, a login hint) redacted; each line keeps the client IP. `waf_block` false starts every rule but known bad inputs (exploit payloads no sign-in sends) in Count mode: in stg, run the sign-in flows (invitation, password, passkey, MFA, Google), check the WAF log matched none of them, test the rate limit once, then set `waf_block` true. prod keeps Count for its first days, then Block. The `terraform-live-identity` workflow warns on a stg or prod run while a region's SES is still in the sandbox |
| Certificates and DNS | `[<env>-]auth-<location>.<domain>` per pool (section 2), on the us-east-1 `*.<domain>` certificate already in `ACM_CERTIFICATE_ARNS` (no new certificate), with Route 53 alias records in the environment's hosted zone (`HOSTED_ZONE_ID`, the zone in the environment's own account that the edge already writes to; for `local`, dev's) |
| Google | One Google OAuth client per environment (`local` has its own), with that environment's pools' `/oauth2/idpresponse` URLs as redirect URIs. Its ID and secret are GitHub environment values (`COGNITO_GOOGLE_CLIENT_ID` and `COGNITO_GOOGLE_CLIENT_SECRET`; `LOCAL_` ones in dev's environment for `local`), passed to Terraform, which sets them on each pool; the secret is a sensitive variable, in the stack's state as Cognito keeps it |
| Pre sign-up and Pre token generation triggers | `modules/cognito/functions/pre_signup.py` (4.11) and `modules/cognito/functions/pre_token.py` (5.3, v2 event, adds the `uid` and `onboarded` claims): one Lambda function of each per region, attached to every pool there. Pre sign-up's role: `ListUsers` and `AdminLinkProviderForUser` on that region's pools only; Pre token generation's needs no permissions beyond writing its logs, since the event carries `custom:uid` and `custom:onboarded`. Both are in `infra-live-identity` in every environment, because a pool can't sign anyone in without them |
| `infra-live-edge` | Lambda@Edge reads every pool's issuer, JWKS and client IDs (from SSM) and the location → region map. The token handler's paths (`/auth/signin`, `/auth/callback`, `/auth/refresh`, `/auth/signout`) as their own cache behaviour with caching off; the handler's role may read the web clients' secrets, which `infra-live-identity` keeps in Secrets Manager in us-east-1 (6.2). The validator's `jwt_public_keys`, `jwt_issuer` and `jwt_audience` template inputs (`lambda_edge.tf`) and the `jwt_public_keys` variable are removed |
| `services.tf` | Every service gets `COGNITO_ISSUERS` (issuer → location) and the client IDs. Today's token wiring is removed: the `JWT_KEY_ID`, `JWT_PUBLIC_KEYS`, `JWT_ISSUER` and `JWT_AUDIENCE` environment variables (`jwt_environment`), auth's secret keys `JWT_PRIVATE_KEY`, `GOOGLE_CLIENT_ID` and `EMAIL_HMAC_PEPPER` (`secret_keys`), and the `jwt_key_id` and `jwt_public_keys` variables |
| Compliance evidence (`compliance.tf`) | Security Hub with the AWS Foundational Security Best Practices standard, the AWS Config recorder (global resources in us-east-1 only) and an evidence bucket per region, with `enable_security_hub` (stg and prod); Audit Manager registration with `enable_audit_manager` (prod). Here because each is one per account and region and must outlive the nightly destroys (14.3) |
| CloudTrail | Cognito management events are in each account's CloudTrail event history (90 days, every region, no trail needed); a trail keeps them longer where `enable_cloudtrail` is on (stg and prod backend), and is destroyed with the environment (6.2, deferred SEC-09) |

**Per-environment defaults** (`infra-live-identity/terraform/tfvars/`):

| Setting | local | dev | sbx | stg | prod |
|---|---|---|---|---|---|
| AWS account | dev's | dev | sbx | stg | prod |
| `user_pool_tier` | Essentials | Essentials | Essentials | Essentials | Plus |
| `enable_waf` | false | false | false | true | true |
| `enable_security_hub` (Security Hub, Config) | false | false | false | true | true |
| `enable_audit_manager` | false | false | false | false | true |
| Replicas and failover | No | No | No | Not for now (decision 5) | Not for now (decision 5) |
| `local` app client | Yes | No | No | No | No |
| Deletion protection | On | On | On | On | On |
| Regions | ap-south-1 | All three | All three | All three | All three |

Applying the identity stack in all three regions in dev and sbx, whatever `backend_regions` the
backend uses that day, keeps six pools in place for about $7–9 a month without the WAF (11.3).

### 6.2 Destroy and recreate (decided 2026-12-27)

Destroying a user pool deletes every account in it: the `sub`, the `custom:uid` link to the user's
MongoDB data (rebuilt only by the recovery in 6.6), email, password verifier, passkeys, MFA secrets,
linked Google identities and sessions. The credentials can't be exported or restored. So **in every
environment, everything users depend on outlives a destroy of the environment**, in the same way the
Atlas cluster and the uploads bucket already do (`docs/infra-operations.md`,
`infra-live-backend/terraform/s3.tf`).

**In every environment** (local, dev, sbx, stg, prod) the identity resources are in their own
Terraform stack, `infra-live-identity` (6.1), applied per environment and region and **never
destroyed by the environment workflows or the nightly schedule**. In dev, sbx and stg that keeps
pool IDs, client IDs, issuers and test users stable across the nightly destroy, and saves recreating
the domains and SES identities every day.

| Kept across a destroy (every environment) | Why it has to survive |
|---|---|
| The user pools | The accounts themselves: `sub`, `custom:uid`, email, credentials, MFA, passkeys, Google links |
| Their app clients | The client IDs are built into the mobile app and the edge; a new ID breaks every installed app |
| The web clients' secrets (Secrets Manager) | Paired with their app clients |
| The managed login custom domains and their DNS records | Passkeys are bound to the domain (relying party ID); the sign-in URLs are built into the apps |
| The Google identity provider on each pool, and the Google client's secret | Linked Google identities and the redirect URLs |
| The Pre sign-up and Pre token generation functions and their roles | Every pool calls them on invitations, first Google sign-ins and every token; without them, sign-in fails (4.11, 5.3) |
| The deletion ledger buckets (4.9) | The only record of deletions made after an Atlas backup was taken; replayed after a restore |
| SES domain identities, DKIM and DMARC records and configuration sets | Verification and reset emails; DKIM keys and the sending reputation stay stable |
| The AWS WAF web ACLs on the pools (stg and prod) | Managed login stays reachable while the rest of the environment is down, so it stays protected |
| The log groups for Plus user activity logs (prod) | Sign-in audit history, with its retention period |
| Security Hub, AWS Config and its evidence bucket, Audit Manager (stg and prod, 14.3) | The findings and the configuration record are the compliance evidence; disabling Security Hub deletes its findings |

Each pool, in every environment, also has `deletion_protection = ACTIVE` and Terraform
`prevent_destroy`, so neither a mistaken workflow run nor a console click can delete it.

**Destroyed with the environment and recreated on apply:** Lambda@Edge (it reads the pools' issuers,
JWKS and client IDs from SSM, written by `infra-live-identity`), the services, ALBs, Valkey, SNS and
SQS. A deletion in progress during a destroy loses its in-flight events; the `users` service
resumes it from its deletion record on the next apply (4.9).

**Destroying an environment for good** takes extra steps after the usual destroy: in a change for
that run only, set `deletion_protection = "INACTIVE"` and lift `prevent_destroy` in
`modules/cognito/main.tf` (both are literals there, not variables, so no tfvars turns them off by
mistake), and apply it to that environment's identity stack; or remove the pools from the state; empty the
deletion ledger buckets (governance mode lets the account's administrator delete locked objects with
`s3:BypassGovernanceRetention`) and, in stg and prod, the evidence buckets (every version; keep a
copy first if an audit period is open); then destroy the identity stack.

**Outside the environment, already preserved:** the Atlas clusters (users' app data) and the uploads
buckets (children's photos).

**Not yet preserved:** CloudTrail and GuardDuty are destroyed and recreated with the environment
(`docs/infra-operations.md`). For a continuous audit trail, move the trail and its bucket to
`infra-live-identity` or another long-lived stack; this is part of the deferred SEC-09.

### 6.3 Local development and tests

There are two local modes. Neither shows managed login on its own: Moto has no hosted pages, and
LocalStack's paid Cognito emulation has only a basic hosted sign-in page, without managed login's
branding, passkeys or Google. So the real screens are seen either against a real pool (mode 2) or
in deployed dev.

**Mode 1: test mode with a dev-only sign-in form** (for daily work and every automated test;
built in 2a step 4)

```
Browser (localhost), or an e2e script
  → dev-only sign-in form at /auth/signin (the local-signin container, APP_ENV=local only)
  → the local gateway sends /auth/* there (never an ALB rule; deployed, /auth/* is 5.1's)
  → Moto's Cognito: InitiateAuth (USER_PASSWORD_AUTH) on the location's pool checks the password
  → Moto's own tokens, with the uid and onboarded claims the trigger would add
  → it sets the session cookies (5.1's names locally bare: plain HTTP), or answers the tokens
  → services check the tokens against Moto's JWKS, trusted only when APP_ENV=local
```

- It covers everything after sign-in: cookies, the token checks in every service, routing by
  `iss`, the first-run step (4.8), export, deletion, a lock and sign out everywhere. It runs
  offline and fast.
- **Moto's tokens, not a local key (decided 2026-12-29).** Moto runs no Lambda triggers, so
  `local/moto/Dockerfile` starts Moto through `backend/tools/moto_server.py`, which adds the
  Pre token generation trigger's claims to every access token Moto issues: `uid` from
  `custom:uid` and `onboarded` from `custom:onboarded`, by the same rules as
  `modules/cognito/functions/pre_token.py`. A token signed with a local key instead would
  verify in the services, but Moto accepts only tokens it issued, so `users`' calls with the
  caller's token (GetUser) would fail locally. The wrapper also makes AdminUserGlobalSignOut
  end the sessions signed in by email (Moto compared the email with the username and ended
  none). Both are tested against the pinned Moto (`backend/tools/tests/test_moto_server.py`).
  Moto's access tokens last an hour (Cognito's last 5 minutes, 4.4), and its refresh answers
  no new refresh token, so a local session never shows an expiry within a working session;
  the lifetimes are checked in `modules/cognito/tests/cognito.tftest.hcl`, not locally.
- `scripts/local-aws-setup.py` (`moto-setup`) makes a pool per location in its region, with
  one public `local` app client (USER_PASSWORD_AUTH and refresh), the region's deletion ledger
  (Object Lock) and a verified SES identity, and writes the services' settings
  (`COGNITO_POOLS`, `COGNITO_CLIENT_IDS`, `COGNITO_JWKS_URLS`, `USER_POOL_IDS`,
  `DELETION_LEDGER_BUCKETS`) to the `local_cognito` volume, which each service's command
  sources. Moto hashes each pool's and client's id from how it's created, so a Moto restart
  keeps the ids the services started with (the users in Moto are lost; seed again).
- Test users come from `python -m users.seed <location> <email>` (password on stdin):
  `users.invite`'s steps without the email, then a permanent password; refused unless
  `APP_ENV=local`. There's no invitation email, Google, passkey or MFA screen.
- Moto's GlobalSignOut refuses every token, so `POST /users/me/signout-everywhere` calls
  AdminUserGlobalSignOut on the account's username (4.4): the same revocation in Cognito, and a
  call `users` already makes for a lock and a deletion.
- The email change (4.7) isn't walked locally: Moto changes the email at once, without the
  verification Cognito waits for, and then can't find the user. `users`' tests cover it, and
  dev runs it against Cognito.
- The web app's sign-in screen uses the form (built in 2c); the mobile app's test build uses its
  JSON API (`LOCAL_SIGNIN=1`, built in 2d), which the Maestro stand-in
  (`frontend-app/e2e-stand-in/`) also answers.
- The e2e scripts (`scripts/e2e/`) and CI's e2e jobs use this mode; Playwright with the stubbed
  API and Maestro with the stand-in need no backend.

**Unit tests:** Moto's Cognito mock for token checks, export, deletion, account settings, the
`users.delete` command, every case of the Pre sign-up trigger (4.11), the Pre token generation
trigger (5.3), and the `users.invite`, `users.lock`, `users.unlock`, `users.recover_pool` and
`users.replay_deletions` commands. The 99% coverage floor applies.

**Mode 2: the local stack with the `local` identity environment** (for checking the real screens
by hand)

```
Browser (localhost) → "Sign in"
  → local stand-in for the edge token handler (/auth/signin)
  → real managed login: https://local-auth-<location>.<domain>  (branding, passkeys, Google, MFA)
  → redirect to http://localhost:<port>/auth/callback  (Cognito allows plain HTTP only for localhost)
  → the stand-in exchanges the code for real tokens and sets the same cookies as 5.1
  → local services check them against the local pool's JWKS
```

- **Its own identity environment, `local`,** applied by `infra-live-identity` in **dev's AWS
  account** (6.1), in ap-south-1 (`in`, `apac`, `me`), with its own pools, test users, domains and
  Google client. Nothing done locally touches dev's users. Sharing dev's account means every name
  carries the environment (pools, Lambda functions, SES configuration sets, WAF,
  Secrets Manager and SSM paths such as `/<app>/local/…`). The SES domain identity can't: a domain
  has one identity per account and region, and dev's stack verifies `<domain>` in ap-south-1, so
  `local` verifies its own subdomain, `local-mail.<domain>`, and sends from it. The account-level
  limits (Cognito quotas, the SES sandbox, the 10,000 free MAU, CloudTrail) are shared with dev,
  which is harmless at test volumes. `local` is an environment name for this stack only; the other
  stacks keep dev, sbx, stg and prod. The workflow applies it with dev's AWS credentials.
- **A `local` app client, in the `local` pools only.** Public, with PKCE and no secret, and the only
  client that lists `http://localhost:<port>` callback and sign-out URLs (and the mobile app's
  redirect scheme, so a simulator build can use it too). So no client secret sits on a laptop, and no
  deployed environment's pool lists `localhost`.
- **The stand-in** runs the same handler code as Lambda@Edge (5.1), behind the local gateway, with
  the `local` client. The services get the `local` pools' issuers in their config.
- **Then sign-in, invitations, Google, passkeys and MFA look exactly as deployed,** since the
  screens are Cognito's own. Only the API behind them runs locally.

The limits, and what softens each:

1. **It needs internet and a real AWS environment.** Every sign-in goes to managed login and
   Cognito's token endpoint, and Google sign-in to Google; offline, nobody can sign in. The `local`
   client keeps secrets off the laptop; seeding users (below) needs the operator's AWS credentials
   for the dev account.
2. **The edge isn't local.** The token handler runs as a stand-in, not inside CloudFront, and
   there's no CloudFront, edge WAF, `X-Origin-Verify` or ALB; every location goes to the one local
   backend instead of its region. The `local` pools have no WAF or Plus features, as in
   dev. Those parts are seen only in deployed environments.
3. **Automated tests still don't use it.** The e2e scripts accept only test mode, and CI mustn't
   depend on AWS credentials and a real pool. So nothing in CI checks the managed login screens.
   They're checked by the Playwright and Maestro runs against deployed dev (phase 3, while dev's
   backend is up) and by hand in mode 2.

**Setup helpers (to be written).** The `local` pools are always up (6.2), so their IDs and test
users stay put. dev's account's SES is in the sandbox, so invitation emails reach only verified
addresses.

- **Fetch the pool settings:** reads the `local` pools' IDs, issuers and client ID from SSM into the
  root `.env`; needed again only after the `local` identity stack is recreated.
- **Seed the test users:** `users.invite`'s steps (a `uid`, the `users` record, `AdminCreateUser`
  with `email_verified = true` and `custom:uid`) with `MessageAction = SUPPRESS`, then
  `AdminSetUserPassword` with `Permanent = true`, for the test users
  listed in the root `.env`, so no email is needed and Google linking (4.11) accepts them. To see the
  invitation flow itself, invite one verified address by hand.

Check early: the cookies use the `__Host-` and `__Secure-` prefixes, which need `Secure`. Chrome
and Firefox accept `Secure` cookies on `http://localhost`; Safari may not, so try Safari first.

Plus features are first seen in prod (section 12, 14.3).

### 6.4 Edge and network layout

```
  Web browser (HttpOnly cookies)        Mobile app (Keychain / Keystore)
        │  <app-domain>                        │  <app-domain>/api/*
        ▼                                      ▼
  ┌──────────── CloudFront (one distribution) + CloudFront WAF ─────────────┐
  │ default      → S3 web app (OAC, spa-rewrite function)                   │
  │ /app-assets/* → S3 backend assets                                       │
  │ /auth/*      → Lambda@Edge token handler (5.1), caching off             │
  │ /api/*       → Lambda@Edge JWT check (5.2) → regional ALB, caching off  │
  └───────┬───────────────────────────┬──────────────────────────┬──────────┘
          ▼                           ▼                          ▼
   ap-south-1                    eu-west-1                  us-east-1
   ALB (CloudFront only)         ALB                        ALB
   ECS services (authz.py)       ECS services               ECS services
   data                          data                       data
   pools in · apac · me          pool eu                    pools us · br
     ▲  managed login at [<env>-]auth-<location>.<domain>,
     │  behind each pool's regional WAF in stg and prod
     └─ devices sign in here directly; the token handler calls the pool's token endpoint
```

| Piece | Design |
|---|---|
| **Route 53** | `<app-domain>` → CloudFront. `[<env>-]auth-<location>.<domain>` → each pool's managed login domain (on the us-east-1 wildcard certificate; section 2). Each region's ALB origin name, which CloudFront uses (`infra-live-backend/terraform/dns_internal.tf`) |
| **CloudFront** | One distribution, the only public entry to the app and the API, with the four cache behaviours above. Several distributions would mean several app domains and would break routing by `iss` |
| **WAF, two layers** | The CloudFront web ACL protects everything buddy-app serves. Managed login doesn't pass through buddy-app's CloudFront, so in stg and prod each pool also has a regional web ACL (2.1, rule 8) |
| **Lambda@Edge** | Two functions, deployed from us-east-1: the token handler (5.1), which reads the web clients' secrets from Secrets Manager in us-east-1, and the JWT check (5.2) |
| **ALB** | In public subnets, but its security group takes only CloudFront's prefix list and its listener requires `X-Origin-Verify` (as today, `infra-live-backend/terraform/alb.tf`). Path rules from `shared/service-routes.json` |
| **ECS services** | Verify the token again (`backend/common/cognito.py`) and query by `{uid, location}`. The `users` service calls the Cognito API (`AdminUserGlobalSignOut`, `UpdateUserAttributes`, `AdminDeleteUser`, …) over the NAT, or through a `cognito-idp` interface endpoint to keep that traffic off the internet (check that the endpoint supports every call used) |

**Left out on purpose:**

- **API Gateway with a Cognito authorizer:** a second hop per region and a per-request charge, for
  checks the edge and `authz.py` already make.
- **The ALB's built-in Cognito action (`authenticate-cognito`):** it takes one pool per rule, keeps
  its own session cookie and doesn't fit the mobile app's bearer tokens.
- **Cognito identity pools:** they give IAM credentials for calling AWS services from the client,
  which nothing here does.

**Open, for later: CloudFront VPC origins.** CloudFront can reach an internal ALB in private subnets,
so the ALB would have no public address and `X-Origin-Verify` would no longer be the main control.
Routing depends on the JWT check re-pointing `request.origin` to another region's ALB on each request;
confirm that works with VPC origins before adopting them. Until then, the prefix list and
`X-Origin-Verify` stay.

### 6.5 Apply order and dependencies

`infra-live-identity` and the full stack (`terraform-live-all.yml`: backend, edge, frontend, then
the deploys) are separate workflows. The scheduler runs only the full stack; identity is applied
only deliberately, so a scheduled start never carries an identity change.

**The full stack depends on identity:**

- the backend reads each pool's issuer and client IDs from the SSM parameters identity writes
  (`COGNITO_ISSUERS`, 6.1), and the `users` task role is scoped to the pools' ARNs and the
  deletion ledger bucket from the same parameters (7);
- the edge builds in every pool's issuer, JWKS and client IDs from SSM and reads the web clients'
  secrets in us-east-1;
- sign-in needs the pools.

So `terraform-live-all.yml` gets a check, in its first job (`regions`) or a new job before
`tf-backend`, that those SSM parameters exist in each region, on apply only (a destroy mustn't need
them). It stops with "apply the identity stack first" if they don't, instead of failing deep in the
backend plan.

**Identity depends on nothing in the full stack.** Callback and Google redirect URLs are plain
strings, and the hosted zone is an input to both stacks, not created by either. Cognito expects a
custom domain's parent to have a DNS A record when the domain is created; with the flat names of
section 2 that parent is `<domain>` itself, which no environment stack creates or destroys. Each
environment's `<domain>` needs one A record, made once by hand if it has none. Confirm this
requirement in dev before phase 1a.

| Situation | What to run |
|---|---|
| A new environment | `terraform-live-identity.yml` in each region, then `terraform-live-all.yml` |
| Daily start and stop | `terraform-live-all.yml` only (the scheduler); identity is untouched |
| An identity setting changes (password policy, MFA, branding, the triggers) | `terraform-live-identity.yml` only; users see it at once |
| A pool, client ID or issuer changes (a pool or client recreated) | `terraform-live-identity.yml`, then `terraform-live-all.yml`, since the backend and edge build those values in at apply time |
| `local` | `terraform-live-identity.yml` with `local.tfvars`, in dev's AWS account; there's no full stack for `local` |
| Destroying an environment for good | `terraform-live-all.yml` destroy, then the identity steps in 6.2 |

### 6.6 Recovering a lost pool

For a pool, or a whole identity stack, deleted by mistake or on purpose while the MongoDB data was
kept. Deletion protection, `prevent_destroy` and the key policy (6.2) are there so this never
happens; this is what limits the damage if it does. Every user's data is kept under their `uid`
(5.3), and `users` holds each user's `uid`, location and verified email, so the `users` database is
the backup Cognito doesn't have (in prod, with Atlas backups behind it).

1. **Recreate the identity stack** (`terraform-live-identity.yml`), then apply
   `terraform-live-all.yml`, since the pool IDs and issuers are new (6.5).
2. **If an Atlas backup was restored, replay the deletion ledger first**
   (`python -m users.replay_deletions <location>`, 4.9), so nobody erased after the backup returns.
3. **Run `python -m users.recover_pool <location>`** for each location of the lost pools, as a
   one-off ECS task in the region that serves it (4.2). For every user in `users` with that location
   and no open deletion record (including invited users who never joined), it calls
   `AdminCreateUser` with their email, `email_verified = true`, **their existing `custom:uid`** and,
   for users who had done the first-run step, `custom:onboarded = "true"` (4.8), then
   `AdminDisableUser` for users marked `locked` (4.10), in batches within Cognito's and SES's
   rate limits. Nothing in MongoDB changes. In local, dev and sbx (SES sandbox) it suppresses the
   emails and the operator sets the test users' passwords.
4. **Users sign in again.** A password user gets a recovery invitation with a temporary password;
   signing in with it proves they hold the inbox, and they set a new password. A Google user just
   continues with Google: the Pre sign-up trigger links Google to the re-invited account (4.11).
   Either way the token carries the old `uid`, so every profile, child and journey is there, and
   the first-run step (4.8) is skipped because `users` already holds it.
   If the 4.11 check shows linking doesn't work for a `FORCE_CHANGE_PASSWORD` user, a Google user
   first signs in once with the recovery invitation's temporary password.

| Comes back | Lost; set up again by the user |
|---|---|
| All MongoDB data and uploads, under the same `uid` | Passwords (a new one through the invitation) |
| Location, verified email, profile, consents | Passkeys, TOTP and email MFA |
| Google sign-in, linked again on the first sign-in | Every session: everyone is signed out |
| | Plus user activity logs (prod) |

- **Only a script the operator runs matches people by email,** and each person still proves they
  hold the inbox (or the Google account). Within a pool that exists nothing is ever re-linked, so
  this can't be used to take over a live account.
- **New pool and app client IDs:** a recreated pool always has them. They reach the edge and the
  backend through step 1; the mobile app has them built in, so it needs a release (13.1, item 3).
- **Tested in dev** as a runbook (phase 4b): destroy a pool on purpose, recover it, and sign in as a
  password user and as a Google user ([compliance-runbooks.md](compliance-runbooks.md), "Pool
  recovery drill").

---

## 7. What gets built

| Area | Phase | Work |
|---|---|---|
| `backend/auth/` | 2a (steps 5 and 6 done) | Deleted, with its worker, its `auth` database, its ECS services, routes and tests, `seed.py` and `promote_admin.py`, and the auth worker's change stream that kept the permission cache current (`app/authz_cache.py`, `app/authz_stream.py`) |
| `modules/cognito/functions/pre_signup.py` | 1a | The account-linking trigger (4.11), with unit tests for every case |
| `modules/cognito/functions/pre_token.py` | 1a | The Pre token generation trigger (v2) that adds the `uid` claim from `custom:uid` (5.3) and the `onboarded` claim from `custom:onboarded` (4.8), with unit tests |
| `.github/workflows/terraform-live-all.yml` | 1a | A check, in the `regions` job or a new job before `tf-backend`, that each region's identity SSM parameters exist, on apply only; it stops with "apply the identity stack first" if they don't (6.5). It never applies identity |
| `infra-live-backend/terraform/iam.tf` | 2a (built in `identity.tf`, attached through `services.tf`'s task policies) | The `users` task role gets, on the pools of the locations its region serves (every pool of the environment in stg and prod while `served_from` is in force), `AdminCreateUser`, `AdminDeleteUser`, `AdminDisableUser`, `AdminEnableUser`, `AdminUserGlobalSignOut`, `AdminGetUser`, `AdminUpdateUserAttributes` (for `custom:onboarded` only, 4.8) and `ListUsers` (4.2, 4.8, 4.9, 4.10, 6.6), and `s3:PutObject` and `s3:ListBucket` (built without `s3:GetObject`: the restore reads the uids from the object keys) on those locations' deletion ledger buckets (4.9; each location's entries go to the bucket in its own region, so they're still found after phase 5). The pool ARNs and the bucket name come from the identity stack's SSM parameters (6.5). `UpdateUserAttributes`, `VerifyUserAttribute` and `GetUser` use the user's access token and need no IAM permission |
| `infra-live-identity/` and `.github/workflows/terraform-live-identity.yml` | 1a, 1b | The long-lived identity stack for every environment, `local` included (6.1, 6.2): plan and apply per environment and region, plus the drift workflows; never called by the full-stack destroy or the scheduler. `infra-live-backend` gets no `cognito.tf` |
| `backend/users/` | 2a | Owns the profile, consent and adult record, export, deletion orchestration and the inactive-account rule. Routes: `/users/me`, `/users/me/onboarding`, `/users/me/export`, `/users/me/email`, `/users/me/email/verify`, `/users/me/signout-everywhere`, `DELETE /users/me`; the `users.invite`, `users.delete`, `users.lock`, `users.unlock`, `users.recover_pool` and `users.replay_deletions` commands (4.2, 4.9, 4.10, 6.6), and `users.seed` for the local stack only (6.3) |
| `backend/common/cognito.py`, `backend/common/authz.py` | 2a (step 5, done) | Cognito token verification in `cognito.py` (JWKS per pool), the `uid` claim and location from the token (`403 account_not_linked` without a `uid`), `403 onboarding_required` without the `onboarded` claim (4.8; the `users` first-run and account routes accept it). The permission cache goes: the Valkey `authz:{id}` read in `authz.py` and the fill from `GET /internal/authz/{id}` in `backend/common/internal_client.py`. A locked or deleted user loses access within 5 minutes through Cognito instead (section 5). `authz.py` keeps the caller and the policies only: `signed_in()`, `signed_in_before_onboarding()` and `require_self()`, which answers 404 for anyone else's id. The audit trail records denials only (`common/audit.py`), and `buddy-common` went to 1.0.0 (2.0.0 since) |
| `infra-live-backend/terraform/` (service settings) | 2a | Every service's task gets `COGNITO_POOLS` (a JSON object of location → the pool's issuer, for every pool of the environment in every region, so that phase 5's region check answers a token from a location the region doesn't serve with `403 location_not_served` rather than a 401) and `COGNITO_CLIENT_IDS` (a JSON list of the environment's app clients), from the identity stack's SSM parameters (6.5), in place of `JWT_PUBLIC_KEYS`, `JWT_ISSUER` and `JWT_AUDIENCE`. `COGNITO_JWKS_URLS` is accepted only with `APP_ENV=local` (6.3, mode 1); anywhere else an issuer that isn't Cognito's stops the service at startup |
| `backend/common/permissions.py` | 2a (step 5, done) | Deleted with the `parent` and `admin` roles and the admin permissions (`accounts:list`, `accounts:lock`, `accounts:role`, `allowed_emails:*`, `profiles:read:any`, `profiles:write:any`, `children:read:any`) with the routes that use them, and so is the `user.role_changed` event (`backend/common/events/catalogue.json`). The role table is deleted; every caller is treated as a parent. Each route keeps only the check that the data is the caller's own (`{uid, location}`) |
| `backend/users/app/countries.py`, `backend/users/app/countries_data.py` | 2a | Country → location and blocked countries, moved from `backend/auth/` (`countries.py` and its data file) for the first-run step (4.8). `node scripts/sync-routing.mjs` writes the data file there (its `outputs` list) |
| Every service | 2a | Documents keyed by `{location, uid}`; deletion and export handlers on the internal API. The stored field keeps its name, `user_id`, and holds the `uid` (`Caller.user_id` is the token's `uid` claim), so no collection, index or validator is renamed. Each service's runtime builds `common.cognito.CognitoAuthorizer`; the admin-only paths go: `children:read:any`, the owner's `?location=` query parameter (`422 location_required`) and `shared`'s `403 parents_only` |
| `infra-live-edge/functions/jwt-validator-lambda.js.tpl` | 2b | `aws-jwt-verify`'s rules (in Node's `crypto`) with every pool; token from the cookie or the `Authorization` header; routing by `iss`; the `Origin` check |
| `backend/common/cookies.py` | 2b | The access cookie the services read becomes `__Host-access` (5.1), set by the token handler, in place of `__Host-access_token` |
| `infra-live-edge/functions/` (token handler) | 2b | `/auth/signin`, `/auth/callback`, `/auth/refresh`, `/auth/signout` (5.1), with unit tests |
| `shared/service-routes.json`, OpenAPI, clients | 2a, 2c, 2d | No `/auth/*` paths; the `users` routes above; `node scripts/sync-gateway.mjs` and `node scripts/sync-api-clients.mjs`. The `/api/v1/auth/*` rule went in step 6. `backend/openapi/auth.json` stays, frozen, after step 5 (`RETIRED_SPECS` in `backend/tools/services.py`): the apps' generated `auth` clients compile against it until 2c and 2d remove their use of it, and then it's deleted |
| `frontend/` | 2c, 3 | Location picker; sign-in by redirect to managed login through the `/auth/*` handler, with no token handling in the page; first-run step, export, delete account, sign out everywhere and change email; MFA and passkey settings (links to managed login) in phase 3. The admin screen and its API client are deleted (4.10): `frontend/src/pages/AdminAllowedEmails.tsx`, `frontend/src/api/admin.ts` |
| `frontend-app/` | 2d, 3 | Location picker; Amplify Auth with managed login; the same screens as the web app, MFA and passkey settings in phase 3. The admin screen and its API client are deleted (4.10): `frontend-app/src/screens/Admin.tsx`, `frontend-app/src/api/admin.ts` and its test (`frontend-app/src/__tests__/admin.test.ts`) |
| `docker-compose.yml`, `scripts/local-aws-setup.py`, `scripts/local-keys.py`, `local/moto/Dockerfile`, `backend/tools/moto_server.py`, `backend/tools/local_signin.py`, `scripts/sync-gateway.mjs` | 2a (step 4, done) | Moto pools for each location, with the trigger's claims on Moto's tokens (`moto_server.py`), and the dev-only sign-in (`local-signin`, at `/auth/*` on the local gateway only); the `auth` and `auth-worker` containers go. `moto-setup` and `local-keys` run in `users`' image. `moto-setup` writes the services' Cognito settings to the `local_cognito` volume. `scripts/local-keys.py` stops generating the JWT keys (`jwt_public_keys.json`, from `JWT_PRIVATE_KEY`) and keeps the service-token keys; `JWT_PRIVATE_KEY` and `EMAIL_HMAC_PEPPER` leave `.env.example` and CI's `.env` |
| `scripts/e2e/` | 2a (step 4, done) | `stack.py` and the walks seed users with `users.seed` and sign in through the dev-only sign-in (6.3, mode 1) instead of `auth`'s register and login, and do the first-run step; deletion goes through `DELETE /users/me` and ends when `users` has deleted the Cognito user and the account; `stack.local_admin` and the full journey's admin scenario are deleted (4.10), and the full journey adds the export, `users.lock` and `users.unlock`, and the consent withdrawal |
| `backend/requirements-test.txt` | 2a | Moto's Cognito extra (`cognitoidp`) is added to the `moto[server,sns,sqs,s3]` pin. `local/moto/Dockerfile` reads this line, so the local Moto service gets it too |
| `.github/workflows/terraform-live-backend.yml`, `terraform-live-edge.yml`, `scripts/fill-service-secrets.sh`, GitHub environments | 2a, 2b; values removed in 4a | The JWT checks go: the required-value checks for `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEYS` and `EMAIL_HMAC_PEPPER`, "Check JWT_PUBLIC_KEYS holds JWT_PRIVATE_KEY's public key", `TF_VAR_jwt_public_keys` and `TF_VAR_jwt_key_id`, and the auth keys in the secret fill. Removed from each GitHub environment: the `JWT_PRIVATE_KEY` and `EMAIL_HMAC_PEPPER` secrets and the `JWT_PUBLIC_KEYS` and `JWT_KEY_ID` variables. The `GOOGLE_CLIENT_ID` variable stays only if the Cognito Google provider (6.1) reads it |
| `.claude/skills/` | 2a | `rotate-secret`: B (JWT signing key) and G (email pepper) go, and rotating the Google client's secret and the web clients' secrets is added. `diagnose-incident`: the "401s for everyone" row checks the pools' JWKS and the triggers instead of `JWT_PUBLIC_KEYS`, a row for `403 account_not_linked` is added, and the `auth-*` alarm rows give way to those of the `users` deletion and the triggers (section 10). `new-environment`: the identity stack and the apply order (6.5) instead of the JWT key. `restart-environment`: its JWT key row. `add-backend-service`: `docs/backend-design.md` (renamed from `docs/auth-users-split.md`) and this plan, and data keyed by `{uid, location}`. `scripts/check-skill-paths.py` fails while a skill names a deleted doc, so the skills change with the docs. Their rows in `CLAUDE.md`, `README.md` and `CODE_QUALITY_STANDARDS.md` §12 follow |
| `CLAUDE.md` | 2a, 4a | The local allow-list step (`docker compose exec auth python -m auth.seed`, `LOCAL_ALLOWED_EMAIL`) is replaced by the seed script that runs `users.invite`'s steps against Moto (6.3); the JWT notes in "Environment & ports" and `/rotate-secret`'s row in the skills table follow 2a. Once 4a is done, the operating-model bullet drops "not built yet" |
| Docs | 2a | [data-residency.md](data-residency.md) (Cognito rows), [aws-cost-estimate.md](aws-cost-estimate.md), [GLOBAL_ROUTING_MONGO.md](../GLOBAL_ROUTING_MONGO.md) (tokens, flows), [GLOBAL_ROUTING_MONGO_ATLAS.md](../GLOBAL_ROUTING_MONGO_ATLAS.md) (no `auth` collections), `docs/jwt-keys.md` deleted, since buddy-app holds no signing keys; `docs/backend-design.md` renamed to [backend-design.md](backend-design.md) and kept for the rest of the backend's design (the owner's choice in step 7, instead of deleting it): its section numbers stay, its auth-only sections (5, 6, 9, 10.1, 10.3, 11) are trimmed to what replaced them with pointers here, and every link to it is repointed; their links and the mentions of the `auth` service removed from `README.md`, `GLOBAL_ROUTING_MONGO.md`, `GLOBAL_ROUTING_MONGO_ATLAS.md`, `CODE_QUALITY_STANDARDS.md`, `backend/CLAUDE.md`, `backend/common/README.md`, `shared/README.md`, `docs/environments.md`, `docs/infra-operations.md`, `docs/api.md`, `docs/ci-cd.md`, `docs/getting-started.md`, `docs/infra-architecture-multi-region.md`, `docs/stg-first-deploy.md`, `docs/tests.md`, `docs/code-quality.md`, `.env.example`, `check.sh`, the workflows and the code comments. `docs/production-readiness-review.md` keeps its references to the `auth` service in its findings |

---

## 8. Control checklist

Security and privacy controls at a glance. The article-by-article GDPR review is in
[section 15](#15-gdpr-review).

| Control | How this plan meets it |
|---|---|
| Credentials never in app code | Managed login; passwords, passkeys and MFA secrets go only to Cognito |
| Strong authentication | Password policy and history, TOTP and email MFA, passkeys (phishing-resistant, as NIST SP 800-63B-4 asks for). The administrator signs in to AWS with IAM and MFA (4.10) |
| Compromised credentials | Plus: blocked at sign-up, sign-in and password change |
| Risk-based sign-in | Plus: adaptive authentication |
| Brute force | Cognito lockout; in stg and prod, an AWS WAF rate limit on each pool and the CloudFront WAF on the API |
| Account enumeration | `prevent_user_existence_errors` on every app client |
| One account per email | The Pre sign-up trigger links Google to an existing verified account and refuses duplicates (4.11) |
| Token security | Cognito-signed, 5-minute access tokens, refresh-token rotation, revocation; verified at the edge and in every service. Web tokens only in `HttpOnly`, `Secure`, `SameSite=Strict` cookies, sign-in cookies `Lax` with a `state` check (5.1); mobile tokens in the Keychain or Keystore |
| Data residency | Pool per location in its region, regional SES, analytics off (2.1) |
| Availability | Each pool in one region, under AWS's SLA; no replica for now (decision 5). A lost pool is rebuilt from `users` (6.6) |
| Data minimisation | Cognito holds email, credentials, MFA settings, linked Google identities and the `custom:uid` link to the app's data only |
| Encryption | TLS 1.2+ in transit; at rest, Cognito's default AWS-owned key (2.1 rule 5) |
| Audit trail | CloudTrail for Cognito and IAM actions (users recorded by `sub`; `custom:uid` maps each `sub` to its `uid`): the event history in every account, and a trail where `enable_cloudtrail` is on (6.1). Plus: user activity logs (sign-ins, risk decisions) in each region's CloudWatch Logs |
| Data subject rights | Export (4.6), email change (4.7), consent record (4.8), deletion (4.9) |
| Processor agreement | Cognito, SES and WAF are AWS, covered by the AWS GDPR data processing addendum. Google, for Google sign-in |

### 8.1 Cognito claims checked against AWS's pages (2026-12-20)

| Claim | Confirmed? | Detail |
|---|---|---|
| Fits one AWS account per environment | **Yes** | Pools belong to one account and region, so each environment is fully separate. The 10,000-MAU free tier is per account **or per AWS Organization**, so accounts in one Organization share it |
| SOC 1, 2 and 3 | **Yes** | Cognito is assessed under AWS's SOC program |
| ISO/IEC 27001 | **Yes** | On the Cognito features page and AWS's ISO certified services list, with ISO/IEC 27017 and 27018 |
| PCI DSS | **Yes** | Cognito is PCI DSS compliant. It rarely matters here: buddy-app takes no card payments |
| HIPAA | **Yes, eligible** | On AWS's HIPAA Eligible Services Reference. Only for US health data, with a signed AWS Business Associate Agreement |
| FedRAMP | **US regions only** | AWS US East/West and GovCloud, not ap-south-1 or eu-west-1. Only US government customers need it |
| MFA | **Yes** | TOTP, email codes and SMS. This plan leaves SMS off |
| Passkeys | **Yes, Essentials and Plus** | Managed login or API, up to 20 per user |
| Google sign-in | **Yes** | Through managed login, configured per pool |
| Refresh-token rotation | **Yes, Essentials and Plus** | Set on each app client |
| AWS WAF on the pool | **Yes** | Each pool takes one web ACL, covering managed login and the API; one web ACL can serve several pools |
| Customer-managed KMS key | **Yes, Essentials and Plus**, but not yet in the Terraform AWS provider | Not used: the pools have Cognito's default AWS-owned key (2.1 rule 5) |
| Compromised-credential detection | **Plus only** | Threat protection |
| Risk-based sign-in | **Plus only** | Adaptive authentication. Doesn't apply to Google (federated) sign-ins |
| Sign-in event logs | **Plus for detail** | CloudTrail records Cognito API calls on any plan; user activity logs with risk, IP and device detail need Plus with threat protection on |
| AWS security patching | **Yes, for AWS's part** | AWS runs and patches Cognito under the shared responsibility model. **You own:** the pool and app client settings, IAM and key policies, SES, WAF rules, and the app's token checks and libraries |
| AWS's reports cover buddy-app | **No** | They cover only what AWS runs. An auditor still reviews your configuration, the app and your processes ([section 14](#14-compliance-ownership)) |

### 8.2 Standards the design follows

| Standard | What it asks | This plan |
|---|---|---|
| OAuth 2.0 Security Best Current Practice (RFC 9700) | Authorization code with PKCE, no implicit flow, refresh tokens rotated or sender-bound, exact redirect URIs | Code + PKCE only, rotation on, fixed callback and sign-out URLs (6.1) |
| OAuth 2.0 for Browser-Based Applications (IETF draft) | Tokens out of the page's JavaScript. In a strict backend-for-frontend they stay on the server; the token-mediating variant hands them to the browser only in `HttpOnly` cookies | The edge token handler (5.1): BFF-style, with the tokens themselves in `HttpOnly` cookies, since Lambda@Edge keeps no session store |
| OAuth 2.0 for Native Apps (RFC 8252) | The system browser, never an embedded web view; PKCE | ASWebAuthenticationSession and Custom Tabs through Amplify (4.3) |
| NIST SP 800-63B-4 | Long passwords, breached-password checks, phishing-resistant options, throttling | Passkeys, lockout and WAF; breached-password checks on Plus (prod). Passwords match Rev 4: 15+ characters with no class rules (decision 9), as it asks while a password can be the only factor |
| OWASP ASVS (sessions and tokens) | Short-lived tokens checked on every request (signature, issuer, audience, expiry); CSRF defence; secure cookie attributes | 5-minute access tokens checked at the edge and in every service, `client_id` for audience; `SameSite`, `__Host-` prefix and the `Origin` check (5.1) |
| Defence in depth, least privilege | No single layer trusted alone; narrow roles | WAF → edge check → ALB locked to CloudFront → service check → `{uid, location}` on every query; an account per environment; the Pre sign-up trigger's two-action role (4.11); the Pre token generation trigger's role only writes its logs |

Following these standards makes the design audit-ready; it doesn't make buddy-app compliant by itself.
That also needs the evidence and runbooks in section 14, the owner's steps in section 15 and 15.1,
and the deferred findings in 14.4.

---

## 9. Phases

Each phase, or lettered part of one, is one change to review and test on its own, in this order;
1b runs alongside phase 2. 2a to 2d are reviewed one at a time but merged together: 2a regenerates
both apps' API clients, so the apps build again only with 2c and 2d; their dev checks run from
that branch, applied to dev. Section 7 lists the same work by area, with its phase.

| Phase | Work | Done when |
|---|---|---|
| 0. Decide | [Section 13](#13-decisions) | Done 2026-12-27, except the open decisions in 13.1: MFA, the database layout (2.3) and the mobile app's pool settings (the password policy and the onboarding gate were decided 2026-12-28, decisions 9 and 10) |
| 1a. Identity in `local` and dev | `modules/cognito` with the `custom:uid` attribute and both triggers (`pre_signup.py`, `pre_token.py`); `infra-live-identity` with SES (sandbox), domains, the Google client, the deletion ledger and SSM, without WAF (`enable_waf` false); the `infra-live-identity` workflow and its drift workflows; the identity check in `terraform-live-all.yml` (6.5); the `<domain>` A record requirement confirmed (6.5) | `./check.sh terraform scripts` passes; `terraform plan` clean; three pools in `local` and six in dev, each with its domain, `custom:uid` attribute and both triggers; dev's full stack applies after identity |
| 1b. Identity in sbx, stg and prod | The same stack in each environment, with WAF in stg and prod (`waf.tf`, Count mode first) and SES production access requested in each stg and prod region. Replicas and failover are deferred (decision 5). Runs alongside phase 2 | Six pools in each environment; in stg, the WAF log shows the sign-in flows matched no rule and the rate limit was tested, then `waf_block` true |
| 2a. Backend | Delete `backend/auth`, the permission cache and the admin role; the `users` routes and commands; Cognito token checks in `backend/common/cognito.py`, with the onboarding gate in `backend/common/authz.py`; `{location, uid}` keys in every service; the `users` task role; the local stack on Moto; OpenAPI and both apps' API clients; the workflows without the JWT keys; the docs and skills (section 7) | `./check.sh backend-lint backend-test api scripts terraform` passes, at the 99% coverage floor; the e2e journeys (`scripts/e2e/`) pass in test mode |
| 2b. Edge | The JWT check with every pool and routing by `iss` (5.2), and the web token handler (5.1) | `./check.sh scripts` passes; in dev, managed login sets the cookies and every location's API calls reach the right region |
| 2c. Web app | Location picker, managed login through the token handler, first-run step, export, account deletion, sign out everywhere and email change; the admin screens deleted | `./check.sh frontend playwright` passes; in dev, invitation, sign-in, export and deletion work on the web in every location |
| 2d. Mobile app | Amplify Auth with managed login (13.1, item 3 decided first) and the same screens as 2c; the admin screens deleted | `./check.sh app` and the Maestro flows pass; the same dev checks on iOS and Android |
| 3. MFA, passkeys, Google | MFA as decided in 13.1 and passkeys in every pool; Google sign-in in every pool, for invited users only, with the Pre sign-up trigger in place since phase 1a (4.2, 4.11); the apps' settings screens (links to managed login) | Playwright and Maestro flows for each in dev, including Google linking to an invited account and refusing an uninvited one (4.11) |
| 4a. Rollout | Promote to sbx, stg, then prod with the usual workflows, each after its identity stack (1b). Each environment's full apply removes the `auth` ECS services; then, by hand, its `auth` database is dropped in Atlas and its GitHub environment loses the JWT and pepper secrets and variables (section 7); dev's go once 2a is applied there. The mobile app is released with each environment's pool settings (13.1, item 3), prod's through the app stores. No environment holds data to keep, so there's no migration and no period with both systems. Before the first invitation in prod: the checks in decision 6, and prod threat protection starts in audit-only mode (14.3). Run order: "How 4a is run" below | Every environment signs in through Cognito only, on the web and in the mobile app, with no `auth` service, database or JWT secrets left; the prod checks done before the first invitation |
| 4b. Compliance evidence | Security Hub, AWS Config, Audit Manager, runbooks ([section 14](#14-compliance-ownership)), including the pool-recovery runbook (6.6) | Security Hub shows no unexplained failures; prod threat protection in full-function mode; each runbook exists; a pool destroyed in dev on purpose recovered with every user's data |
| 5. Per-location storage | The eu-west-1 and us-east-1 clusters (option B, decided 2026-12-30, 2.3) with the moved `eu`, `us` and `br` data and uploads; the four changes in 2.3 and DB-01's "What changes if B is chosen"; remove stg and prod from `served_from`; the edge routes each location to its region | Every location's API calls are handled, and its data stored, in its own region |

**How 2a is built, in order.** Each step passes its own checks before the next starts; the steps
go on one branch and are merged with 2b to 2d.

1. `backend/common/cognito.py` (`CognitoAuthorizer`) and `common/cognito_testing.py`, next to
   today's `common.authz.Authorizer`, which the policies keep accepting (`buddy-common` 0.41.0).
   Done.
2. Every service moves to `CognitoAuthorizer` and loses its admin-only paths (section 7, "Every
   service"); `openapi/<svc>.json` and both apps' API clients follow. Done: the apps' admin API
   clients (`frontend/src/api/admin.ts`, `frontend-app/src/api/admin.ts`) no longer type-check
   and go with the admin screens in 2c and 2d.
3. The `users` routes and commands (section 7), and `countries` moved from `auth`, in four
   parts:
   - **3a. Done.** The `users.accounts` record (location, verified email, Cognito username,
     `locked`, the first-run record with each consent's version and time, `last_seen_at`),
     the Cognito client (`backend/users/app/identity.py`, one pool per location from
     `USER_POOL_IDS`), `countries` (`backend/users/app/countries.py`, generated by
     `scripts/sync-routing.mjs`; auth's copy goes in step 5), `GET /users/me`,
     `PUT /users/me/onboarding`, `POST /users/me/email` and `…/email/verify`,
     `POST /users/me/signout-everywhere`, and `python -m users.invite`, `users.lock` and
     `users.unlock`. The consent versions in force are in `backend/users/app/consents.py`.
     An invitation that stopped part-way (the record has no Cognito username) is finished by
     running the same `users.invite` again, which adopts the Cognito user if it carries the
     record's `uid`.
   - **3b. Done.** Account deletion moved from `auth` to `users` (4.9):
     `DELETE /users/me`, `backend/users/app/deletion.py` (the deletion record on the account,
     the confirmations, the finish and the sweep), the ledger client
     (`backend/users/app/ledger.py`, `DELETION_LEDGER_BUCKETS`: region → bucket), and
     `python -m users.delete`, `users.replay_deletions` and `users.recover_pool` (6.6; it sets
     `custom:onboarded` for users who had done the first-run step, and sends no email in
     local, dev and sbx). The catalogue names `users` as `user.deletion_requested`'s producer and
     `user.data_deleted`'s consumer (`buddy-common` 0.42.0). `auth`'s part of the saga went at
     the same time, since `common.events` refuses an event from a producer the catalogue doesn't
     name: `DELETE /api/v1/auth/account` and its worker's relay, consumer and stuck check, so
     auth has no topic or queue. `DELETION_PARTICIPANTS` and the stuck-deletion alarm moved to
     `users` in Compose and `infra-live-backend`. The apps' account screens still call the old
     route until 2c and 2d.
   - **3c. Done** (not yet applied). The data export (4.6, 14.2):
     `GET /api/v1/users/me/export` (3/hour, allowed before the first-run step) returns one
     JSON file, as a download: the account record and profile, the Cognito record from
     `AdminGetUser` (attributes with the linked Google identity parsed, status, dates and MFA
     settings; never credentials), and each deletion participant's part, asked of all six at
     once on `GET /internal/export/{location}/{user_id}` (only `users` may call it). Each
     service registers that route with `common.export.add_export_route` (`buddy-common`
     0.43.0), naming the collections it owns (its copies of other services' data are left to
     their owners), read by `{location, user_id}` like its deletion; children's avatars and
     transform's plan photos come back as presigned links. It's all or nothing: a service that
     is unreachable, slow, answers anything but its own part, or holds more than 2000
     documents in one collection (`413 export_too_large`) makes the export
     `503 export_unavailable`, never a partial copy. Step 6 adds `cognito-idp:AdminGetUser`
     to the `users` task role; step 4 added the export to `scripts/e2e/full-journey.py`.
   - **3d. Done** (not yet applied). Inactive accounts and consent withdrawal (14.2), on
     decisions 11 and 12. The `users` worker applies the inactive-account rule hourly
     (`users/app/inactivity.py`): one warning email through the region's SES
     (`users/app/mailer.py`, `MAIL_FROM`) after 700 days unused, then the usual deletion (4.9)
     after 730 days and at least 30 days after the warning; locked accounts are left alone,
     `GET /users/me` clears the warning, and deciding to delete is a conditional write made
     before the ledger entry, so an account back just before isn't deleted.
     `DELETE /api/v1/users/me/consents/child_data` withdraws consent (4.8):
     `custom:onboarded` false first, then the withdrawal recorded on the account
     (`consent_withdrawals`) with `user.child_data_withdrawn` in the outbox; `children` purges
     every child at once (each `child.deleted` reaches the circles) and refuses a new child
     from a token issued before the withdrawal (`children.consent_withdrawals`, one day's TTL).
     `buddy-common` 0.44.0. The zone-sharding table (`backend/tools/atlas_zone_ranges.py`) now
     lists every collection, the ones defined outside `store.py` included (`kid_activity`,
     `child_intros`, `world_runs`, `kid_quests`, `consent_withdrawals`), and its test reads every
     module. Terraform gives `users` `MAIL_FROM`; step 6 adds `ses:SendEmail` on the region's
     identity to its task role, and step 4 added a verified Moto identity so the local stack sends.
4. **Done** (2026-12-29). The local stack (6.3, mode 1): Moto's pools and the ledger buckets
   (with Object Lock), the dev-only sign-in (`backend/tools/local_signin.py`, the gateway's
   `/auth/*`) and the seed script (`users.seed`); Moto's own tokens carry the trigger's claims
   (`backend/tools/moto_server.py`), so no local signing key is needed (decided 2026-12-29,
   6.3). `POST /users/me/signout-everywhere` moved to AdminUserGlobalSignOut (4.4). The e2e
   walks (`scripts/e2e/`) sign in through it again; `account-deletion.py` deletes through
   `DELETE /users/me`; the full journey adds the export, the lock and the withdrawal and drops
   the admin scenario. The no-LLM part of the walks (sign-in, first-run step, account, export,
   lock, withdrawal, deletion and the scan) passed on the local stack; the full walks, with
   their LLM calls, haven't been run here. Not in this step: the web sign-in screen (2c), the
   mobile stand-in's tokens (2d).
5. **Done** (2026-12-29, not yet applied). `backend/auth` deleted, with today's token check
   (`common.authz.Authorizer`), the permission cache and its fill (`authz_fill`), the role table
   (`common/permissions.py`) and `user.role_changed`. The policies are `signed_in()`,
   `signed_in_before_onboarding()` and `require_self()` (own data only, 404 otherwise); the
   audit trail keeps denials only; `buddy-common` went to 1.0.0 (2.0.0 since; a major version: the old token
   check and roles are gone). `users`' internal `PUT` and `DELETE /internal/users/{id}`, which
   only auth's registration called, are deleted. `backend/openapi/auth.json` stays for the
   apps until 2c and 2d (section 7). Left for step 6, since they're Terraform and the deploy
   workflows: `auth` in `services.tf` and the deploy, restart and promote workflows' lists,
   the `/api/v1/auth/*` route (`shared/service-routes.json` feeds the ALB), the Valkey
   `authz:*` ACL and the `auth` alarms; until then a deploy still tries to build `auth`.
6. **Done** (2026-12-29, not yet applied). `infra-live-backend/terraform/identity.tf` reads the
   identity stack's SSM parameters for the locations the region serves (every location in stg
   and prod, `served_from`; each pool still in its own region) and the pool regions' ARNs and
   ledger buckets. Every service runtime gets `COGNITO_POOLS` and `COGNITO_CLIENT_IDS` in place
   of the `JWT_*` settings; `users` and its worker get `USER_POOL_IDS`,
   `DELETION_LEDGER_BUCKETS` and task policies for the admin calls (`AdminGetUser` included,
   never `AdminSetUserPassword`, the local seed's), the ledgers (`s3:PutObject` and
   `s3:ListBucket` only: the restore reads the uids from the keys, so there's no
   `GetObject`) and `ses:SendEmail` from `MAIL_FROM`'s address only. `auth` is gone from
   `split_services` (16 runtimes; its `runtime_sizes` tier, secret, alarms and the Valkey
   `authz:*` ACL with it), from the deploy, restart and promote workflows' lists and from
   `shared/service-routes.json` (10 ALB rules to 8 target groups). `terraform-live-backend`
   no longer takes `JWT_PUBLIC_KEYS`, `JWT_KEY_ID`, `JWT_PRIVATE_KEY`, `EMAIL_HMAC_PEPPER` or
   `GOOGLE_CLIENT_ID`, or checks the key pair (`scripts/fill-service-secrets.sh` likewise);
   the edge took `JWT_PUBLIC_KEYS` until 2b. `terraform-live-all`'s identity check
   (6.5) now checks every region whose pools the full stack reads (`identity_pool_regions` in
   `scripts/workflow-inputs.sh`): all three, in every environment since 2b (the edge takes every pool). `sync-gateway.mjs` skips the
   retired `auth.json`.
7. **Done** (2026-12-29). Docs and skills (section 7). `docs/auth-users-split.md` became
   [backend-design.md](backend-design.md) (the owner's choice: kept, not deleted), its section
   numbers unchanged and its auth sections trimmed to what replaced them, and every link to it
   repointed; `docs/jwt-keys.md` deleted. `rotate-secret` lost B (and G's pepper note) and gained
   G (the Google client's secret) and H (a web client's secret: a new app client, since Cognito
   can't change one in place; `terraform-live-identity` has no replace input yet).
   `diagnose-incident` checks the pools, their JWKS and the triggers' logs for 401s and failed
   sign-ins, and has rows for `403 account_not_linked` and refused Google sign-ins.
   `new-environment` and `docs/environments.md` apply the identity stack in every pool region
   first; "First admin of an environment" became "Inviting users to an environment"
   (`users.invite` as a one-off task). The cost estimate is recomputed without auth (prod
   $1,486 at 1K MAU, 11.2 updated). The alarm on the Pre token generation trigger's errors and
   throttles (section 10), open here, was built after phase 5: `infra-live-identity/terraform/alarms.tf`
   (`enable_alarms` in stg and prod, emailing `OPS_EMAIL` through each region's alert topic),
   with its row in `diagnose-incident`.

Between steps 2 and 4 the local stack and the e2e walks couldn't sign in: the services refused
`auth`'s tokens, and the dev-only form wasn't built yet.

**How 2b was built.** **Done** (2026-12-29, not yet applied; the dev check in the table above,
managed login setting the cookies and every location's calls reaching its region, needs the
apply and the web app of 2c).

- **The pools at the edge** (`infra-live-edge/terraform/identity.tf`): every location's
  `issuer`, `client_ids` and `domain` from the identity stack's SSM parameters, and each pool's
  JWKS read at plan time with a `hashicorp/http` data source (a new provider in the edge
  stack's lock file). The edge plan fails, naming the pool, while a pool region's identity
  stack isn't applied.
- **The JWT check** (`jwt-validator-lambda.js.tpl`, 5.2): RS256, `kid`, `iss` one of the pools
  (which picks the keys), `token_use = access`, `client_id` one of that pool's clients, `exp`
  with the services' 30 s leeway; the `__Host-access` cookie or `Authorization: Bearer`; routing
  `iss` → location → region (503 when the region has no backend); `GET /api/health` alone passes
  untouched. The edge CSRF rule is `backend/common/origin.py`'s, on every state-changing
  request (not only those with a session cookie, since nothing else at the edge would carry
  one), with the same 403 body. The `jwt_public_keys` variable and its validations, the
  `JWT_PUBLIC_KEYS` workflow input and check, and `X-Client-Location` in the CORS allow-list
  are gone. `bootstrap_region` stays: it picks the `alb-backend` origin, which only
  `/api/health` reaches now.
- **Deviation, recorded:** the rules are `aws-jwt-verify`'s, written with Node's `crypto`
  (`createPublicKey` from the JWK), not the library itself, so the package has no dependency
  to bundle or update. An unknown `kid` fetches that pool's JWKS once a minute at most and
  replaces its keys; a failed fetch is a 503, not a 401, so a JWKS outage doesn't sign users out.
- **The token handler** (`token-handler-lambda.js.tpl`, 5.1): an origin-request function (the
  longer timeout a cold start needs) on a new `/auth/*` behaviour with caching off; its role
  may read only the web clients' secrets, each read at its location's first use (Secrets
  Manager bounded to 2 attempts of 3 s). As built, changed from the table above after the 2b
  review: the PKCE cookie holds the location and verifier (named `__Host-pkce-<state>`, one per sign-in, since the full review), and the callback sends the
  code to that location's pool and only then sets `__Host-loc`, so a sign-in to another
  location that's started and cancelled can't point a signed-in session's refresh at the
  wrong pool; GET routes take no HEAD (a prefetch would spend the code); a failed sign-in
  comes back as `/?auth_error=cancelled|signin_failed|unknown_location` for 2c's sign-in
  screen; refresh answers 204 with the new cookies, 401 (`not_signed_in`, or `session_ended`
  for Cognito's `NotAuthorizedException`, `UserNotFoundException` and
  `RefreshTokenReuseException` only) clearing the token cookies, or 503
  (`refresh_unavailable`) keeping them for anything else, since Cognito answers throttling and
  a misconfiguration with a 400 too; sign-out keeps `__Host-loc`. The JWT check reads the
  Bearer scheme case-insensitively and, of two cookies with one name, the last, as the
  services do, and a failed JWKS fetch stays a 503 for the minute until the next try. The CSP's `form-action` lists the
  pools' managed login domains, for the sign-out form's redirect.
- **Cookies** (`backend/common/cookies.py`): `__Host-access`, `__Secure-refresh` and `__Host-loc`;
  locally `access`, `refresh` and `loc` (6.3), and `backend/tools/local_signin.py` sets `loc` with
  `__Host-loc`'s attributes. Every service's spec names the new cookie.
- **Tests:** `jwt-validator-lambda.test.js` and `token-handler-lambda.test.js` (both rendered
  through Terraform by `render-template.js`, in `./check.sh scripts` and check.yml's
  `lambda-edge-test`), and the edge stack and environment tests. **Open until 2c:** the web app
  still calls the deleted `auth` routes, so web sign-in works only once 2c moves it to
  `/auth/signin`.

**How 2c was built.** **Done** (2026-12-29, not yet applied; the dev check in the table above
needs 2a to 2c applied to dev). The web app only: the mobile app keeps the frozen `auth` client
until 2d, so `backend/openapi/auth.json`, the generated `auth` clients and the e2e scenarios' `auth`
stubs (and the `admin` scenario) stay for its stand-in server.

- **The sign-in screen** (`frontend/src/pages/Login.tsx`, `frontend/src/lib/signIn.ts`, 4.1):
  a country picker (routing.json's served countries) whose location is remembered on the device;
  Continue is a full-page `GET /auth/signin?location=`. With a country remembered the picker
  opens on "Signed up in another region?". The edge's `?auth_error=` is shown ("Make sure you
  chose the country you signed up with" for a failed sign-in). The page asked for is kept in
  sessionStorage and opened when the edge brings the browser back to `/`. `Register.tsx`, the
  Google button and `VITE_GOOGLE_CLIENT_ID` are gone (Google is on managed login), and the
  CSP (edge and local nginx) no longer allows `accounts.google.com`.
- **The session** (`frontend/src/lib/AuthContext.tsx`, `frontend/src/api/client.ts`): who is
  signed in is `GET /api/v1/users/me`; a 401 from any call gets one `POST /auth/refresh` (shared
  by concurrent calls) and a retry; a 401 refresh ends the session, a 503 keeps it (the retry
  screen). The 30-minute refresh timer is gone: access tokens last 5 minutes and refresh on a
  401. Sign-out is a form `POST /auth/signout`. A service's `403 onboarding_required` also gets
  one refresh and a retry (the token may only be older than the account); refused again, the
  token really lacks the claim, and the first-run step shows: a consent withdrawn elsewhere, or
  a step whose save wrote the record but failed to set `custom:onboarded` (the users service's
  503). The step is safe to send again, and only sets the attribute then; it comes back filled
  in from the saved profile, the consents asked again.
- **The first-run step** (`frontend/src/pages/FirstRun.tsx`, 4.8): shown for every route while
  `onboarded` is false or a fresh token lacks the claim (above). The country list is only the signed-in location's countries, prefilled
  from the sign-in screen's choice; then the names and address, the adult-and-guardian
  confirmation, and the three consents at `consent_versions`; then `PUT /users/me/onboarding`
  and a refresh; a `consent_outdated` refusal clears the ticked consents. **Deviation, recorded:** the step names the sign-in region ("You signed in to
  the Europe and Africa region"), not where the data is stored, since `served_from` stores
  stg's and prod's in ap-south-1 (2.2); and the consents have no links yet, as there are no
  terms or privacy notice to link to (the owner's to write before real users).
- **Account settings** (`frontend/src/pages/AccountSettings.tsx`,
  `frontend/src/components/account/`): the sign-in email (code, then verify, 4.7), Download my
  data (4.6), withdrawing consent for the children's data (4.8, which brings back the first-run
  step), sign out of all devices and delete account (`users`' routes, then the edge's
  sign-out).
- **Deleted:** the admin page and its client (`AdminAllowedEmails.tsx`, `api/admin.ts`), the
  roles in the layout, view mode and 404 page, and the web app's use of the `auth` client.
- **Local stack:** the Vite proxy and the `frontend` container's nginx send `/auth/*` to the
  gateway; `backend/tools/local_signin.py` preselects the `location` the page asks for (and
  keeps it on a refused sign-in), sends a form sign-in or sign-out back to the loopback app
  that sent it (its `Origin`, any port; otherwise `LOCAL_SIGNIN_REDIRECT_URL`) with a 303, as
  the edge's does, and answers a refresh with no refresh or location cookie with the edge's
  `401 not_signed_in`.
- **Tests:** Playwright answers the edge's `/auth/*` in `frontend/e2e/fixtures.ts`
  (`api.edge`), with AUTH-01 to 08 and ACC-03, 04, 06 to 08 rewritten or added
  (`frontend/e2e/FLOWS.md`), its users stubs checking the first-run step as the service does;
  `frontend/src/lib/signIn.test.ts` and `frontend/src/api/services.test.ts`; the local
  sign-in's tests.

**How 2d was built.** **Built** (2026-12-29, not yet applied; the dev check on iOS and Android
needs 2a to 2c applied to dev and a build from the workflows). The mobile app moves to Cognito,
and with it the last use of the `auth` spec: `backend/openapi/auth.json` and both apps'
generated `auth` clients are deleted (`RETIRED_SPECS` in `backend/tools/services.py` is empty),
as are the e2e data's `auth` builders and stubs and the `admin` scenario.

- **Decision 13.1 item 3: built in** (decided 2026-12-29). The build workflows
  (`build-android-apk.yml`, `build-ios-ipa.yml`) read each location's pool ID, its `mobile`
  client ID and its managed-login domain from the identity stack's SSM parameters, in a job of
  their own with AWS credentials and no package code (`scripts/mobile-pools.sh`, tested in
  `scripts/mobile-pools.test.sh`), and write them into the app's `.env` as `USER_POOLS`. A
  location whose region has no identity stack applied is left out with a notice (the app says
  that region isn't available); no pool at all fails the build. Recreated app clients (6.6) need
  a release. **Deviation, recorded:** `USER_POOLS` is a quote-free list
  (`location,user_pool_id,client_id,domain` joined by `;`), not JSON, so react-native-config's
  Gradle and Xcode steps carry it unescaped; and it isn't named `COGNITO_POOLS`, the services'
  own setting of another shape.
- **The session** (`frontend-app/src/api/session.ts`): Amplify Auth v6 with managed login
  (`signInWithRedirect`, `fetchAuthSession`, `signOut`), configured for the chosen location's
  pool, the tokens kept in `expo-secure-store` through `cognitoUserPoolsTokenProvider`, and the
  redirect `com.superpowerapp://auth/callback` (sign-out `…/auth/signout`; the Android intent
  filter, the iOS URL type, `mobile_callback_urls` in the identity stack). `api/services.ts`
  refreshes once on a 401 and on a `403 onboarding_required`, as the web's client does; a
  refused refresh ends the session.
- **Deviation, recorded: the dev-only password form.** Managed login can't run on the local
  stack (Moto has no hosted pages) or in Maestro, so a build with `LOCAL_SIGNIN=1` (a local
  `.env`, and `.env.e2e`) asks for the email and password and posts JSON to `/auth/signin`,
  `/auth/refresh` and `/auth/signout`: the local sign-in (`backend/tools/local_signin.py`)
  locally, the stand-in in the Maestro test build. The build workflows never set it, and fail
  if `.env` has it.
- **The screens:** Login (the country picker, remembered on the device, with "Signed up in
  another region?"), the first-run step (`FirstRun.tsx`, the web's, 4.8), and Account
  settings' sign-in email, Download my data (the share sheet) and withdrawing consent, as in
  2c. Register, Admin, the Google button and `@react-native-google-signin/google-signin` are
  gone, as are the roles in the header, view mode and 404 screen.
- **Tests:** Jest for the session (both kinds), the service client, the account API, the
  AuthContext, the sign-in choice and messages and the account sections (the coverage floor
  raised); the stand-in (`frontend-app/e2e-stand-in/server.mts`) answers the local sign-in's
  JSON `/auth/*` itself, and the Maestro flows were reworked (`frontend-app/.maestro/FLOWS.md`):
  every sign-in picks a country; the register, admin and locked-account flows are gone;
  AUTH-01's remembered country, AUTH-03's first-run step, AUTH-06's 503 refresh and ACC-06 to
  08 are new.
- **For the owner:** delete the `GOOGLE_CLIENT_ID` and `IOS_CLIENT_ID` variables from each GitHub
  environment; the build workflows now need `APP_NAME`, and `ROLE_ARN`'s role must be able to
  read `/<app>/<env>/identity/*` in SSM.

**How 3 was built.** **Built** (2026-12-29, not yet applied; the done-when checks need 2a to 2d
and the identity stacks applied to dev).

- **Decision 13.1 item 1: optional** (decided 2026-12-29). Every pool has
  `mfa_configuration = "OPTIONAL"` and signs in with a password, a passkey or an emailed code
  (`first_auth_factors`, `infra-live-identity/terraform/main.tf`); the app clients add
  `ALLOW_USER_AUTH` (choice-based sign-in) next to SRP when a first factor other than the password
  is on (`modules/cognito/main.tf`), and still never `ALLOW_REFRESH_TOKEN_AUTH`.
- **The settings: "Sign-in and security"** in both apps' Account settings
  (`frontend/src/components/account/SecuritySection.tsx`, and the mobile port):
  - **Add a passkey** opens managed login's own page, `https://<domain>/passkeys/add`, with the
    client and a return URL: on the web through the edge token handler's new `GET /auth/passkey`,
    which knows the session's location from `__Host-loc` and returns to `/AccountSettings` (the
    web client's second callback URL); on mobile straight from `USER_POOLS`, returning to
    `com.superpowerapp://auth/passkey` (the mobile client's second callback URL, in each
    environment's `mobile_callback_urls`), opened in the browser session sign-in used
    (Amplify's: ASWebAuthenticationSession, Custom Tabs; `openPasskeyPage` in
    `frontend-app/src/api/session.ts`), never the default browser, which may not hold managed
    login's session. Locally, the dev-only sign-in's `/auth/passkey` says
    the local stack has no managed login; the Maestro test build says passkeys can't be added in
    that build.
  - **Email code at sign-in**, a switch: `GET` / `PUT /users/me/mfa` on the users service
    (`AdminGetUser`'s MFA list, `AdminSetUserMFAPreference` with `EmailMfaSettings`, the users
    task role's new permission in `infra-live-backend/terraform/identity.tf`). Moto takes the call
    and keeps no email MFA, so on the local stack the switch can't read back what it set.
- **Deviation, recorded: no authenticator app (TOTP) in the apps yet.** TOTP is on in every pool
  (the module turns it on with MFA), but the apps only offer passkeys and the email code; adding
  TOTP setup (`AssociateSoftwareToken`, `VerifySoftwareToken`) is later work. If replicas come
  (decision 5), TOTP users also need the email code (13.1 item 1).
- **The prompt to add a passkey after the first sign-in** that 13.1 item 1's optional choice
  comes with: a card at the top of Home, "Sign in faster with a passkey", once on each device, after the
  first-run step (Home is only reached after it), with "Add a passkey" (the same page as the
  settings link) and "Not now"; either puts it away there for good
  (`frontend/src/lib/passkeyPrompt.ts`, localStorage; AsyncStorage on mobile). Builds without managed login (the
  mobile app's dev-only password form, so the Maestro test build) never show it. It doesn't
  know whether the user already has a passkey: Cognito can list them
  (`ListWebAuthnCredentials`, with the access token), which could hide it later.
- **Google sign-in** needs no code: it was wired in phase 1a (the Google identity provider when
  `COGNITO_GOOGLE_CLIENT_ID` is set, and the Pre sign-up trigger that links a Google sign-in to
  an invited user and refuses anyone else, 4.11). For the owner, per environment: create the
  Google OAuth client (each location's managed login domain's `/oauth2/idpresponse` as a
  redirect URI), set the `COGNITO_GOOGLE_CLIENT_ID` variable and `COGNITO_GOOGLE_CLIENT_SECRET`
  secret for the identity stack's workflow, and apply it.
- **To confirm in dev** (the done-when): managed login offers the passkey and the email code
  with `ALLOW_USER_AUTH` on the clients; how a user with the email code on is asked for it at a
  password sign-in, and whether a passkey sign-in skips it (13.1 item 1's question); that
  `/passkeys/add` takes `client_id` and `redirect_uri` as built and returns to both apps (on
  iOS the page opens in Safari, which shares managed login's session with the sign-in's
  browser session only if that wasn't a private one; otherwise it asks to sign in first);
  Google linking to an invited account and refusing an uninvited one (4.11); whether managed
  login needs `ALLOW_USER_AUTH` on the clients (drop it if not: it also opens plain-password
  API sign-in); and, in stg, that the WAF's log shows the new steps match no rule and that its
  sign-in rate limit (`waf_sign_in_paths`) covers the emailed-code steps, each of which sends
  an email.
- **Tests:** `terraform test` in `modules/cognito`, `infra-live-identity` (every environment's
  tfvars) and `infra-live-backend`; the users service's MFA routes and calls (coverage 100%), the
  local sign-in's passkey page, `scripts/e2e/full-journey.py` (`GET` / `PUT /users/me/mfa`); the
  token handler's `/auth/passkey` (`infra-live-edge/functions/token-handler-lambda.test.js`);
  Playwright ACC-09 to ACC-11 and the prompt's layout and axe check (`frontend/e2e/FLOWS.md`);
  Jest for the mobile section, the prompt and `passkeyUrl`, and the Maestro flow ACC-10
  (`frontend-app/.maestro/FLOWS.md`).

**How 4a is run.** A checklist for the owner, in order; nothing in it is code. Each environment
is finished, and its checks pass, before the next starts. Before step 1, phases 2a to 3 are
merged and the full `./check.sh` passes on that commit.

1. **dev first.** Apply the identity stack for `local` and dev (`terraform-live-identity.yml`,
   every region in `aws_regions`), then the full stack (`terraform-live-all.yml`, apply). Then
   run 2a to 3's done-when checks in dev, the "To confirm in dev" lists of "How 2d was built" and
   "How 3 was built" included; settle anything they change (dropping `ALLOW_USER_AUTH`, say) in
   the code before going on.
2. **For each of sbx, stg and prod, in that order:**
   1. **Identity stack:** `terraform-live-identity.yml`, apply, in every region. A prod apply
      needs a successful stg apply of the same commit. In stg and prod, AWS Config's
      service-linked role first (`docs/environments.md` section 4, step 6), once per account. Google sign-in, if wanted there: the
      Google OAuth client and the `COGNITO_GOOGLE_CLIENT_ID` variable and
      `COGNITO_GOOGLE_CLIENT_SECRET` secret first ("How 3 was built").
   2. **Full stack:** `terraform-live-all.yml`, apply. Identity before backend matters: the
      backend apply gives the users task role `cognito-idp:AdminSetUserMFAPreference` and reads
      the pools from the identity stack's SSM parameters. This apply removes the `auth` ECS
      services, and the release goes out with the usual deploy or promote workflows
      (`promote-live-backend.yml`, `promote-live-frontend.yml`; prod's full-stack run applies
      infrastructure only).
   3. **Sign in through Cognito** on the web in every location: an invitation (`users.invite`),
      a password sign-in, sign-out everywhere, export and deletion. In prod this is the first
      invitation, so step 4 comes first there.
   4. **By hand, once that works:** drop the environment's `auth` database in Atlas; remove the
      `JWT_PRIVATE_KEY` and `EMAIL_HMAC_PEPPER` secrets and the `JWT_PUBLIC_KEYS`, `JWT_KEY_ID`,
      `GOOGLE_CLIENT_ID`, `IOS_CLIENT_ID` and `VITE_GOOGLE_CLIENT_ID` variables from its GitHub
      environment (section 7). dev's go too, once step 1 is done.
   5. **Mobile app:** `build-android-apk.yml` and `build-ios-ipa.yml` for the environment (they
      need `APP_NAME`, and `ROLE_ARN`'s role must read `/<app>/<env>/identity/*` in SSM);
      prod's builds go out through the app stores. Sign in on iOS and Android.
3. **stg only, before prod:** with `waf_block = false`, run the sign-in flows (invitation,
   password, passkey, the emailed code, Google), check the WAF log matched none of them and that
   the sign-in rate limit covers the emailed-code steps, test the rate limit once, then set
   `waf_block = true` in `infra-live-identity/terraform/tfvars/stg.tfvars` and apply. Check SES is
   out of the sandbox in every region of stg and prod (`terraform-live-identity.yml` warns while
   it isn't): invitations and emailed codes go to real addresses.
4. **prod, before the first invitation** (before prod's step 2.3):
   - decision 6's checks (13): the privacy notice, processor agreements and records of
     processing (PRIV-03), the DPIA and the breach runbook (section 15); for `eu`, the EU
     representative (and a UK one if UK users are invited); the Standard Contractual Clauses and
     transfer risk assessment while `served_from` is in force;
   - threat protection is in audit-only mode (`threat_protection_mode = "AUDIT"`,
     `infra-live-identity/terraform/tfvars/prod.tfvars`): note the date of the first invitation,
     since the switch to full function comes two weeks later (14.3, phase 4b);
   - the WAF stays in Count mode (`waf_block = false`) for prod's first days, then `true` once
     its log is clean.
5. **Done** (4a's done-when): every environment signs in through Cognito only, on the web and on
   mobile; no `auth` service, `auth` database or JWT secret is left anywhere. Then update the
   status line at the top of this plan, and `CLAUDE.md`'s operating-model bullet ("phases 1a and
   1b built, not yet applied").

**How 4b was built.** **Built** (2026-12-30, not yet applied; its done-when needs 4a done and the
runbooks run).

- **Decided 2026-12-30:** the identity stack owns the compliance services (each is one per
  account and region, and the stack runs in every region and outlives the nightly destroys), in
  stg and prod only, with Audit Manager in prod only. 14.3 said "every account": dev and sbx stay
  off for cost, like GuardDuty, and `local` can't have them (it shares dev's account).
- **Terraform** (`infra-live-identity/terraform/compliance.tf`, `enable_security_hub` and
  `enable_audit_manager` in each environment's tfvars): Security Hub with only the AWS
  Foundational Security Best Practices standard and consolidated control findings; the AWS
  Config recorder (every supported type, continuous; the global ones in us-east-1 only) on
  Config's service-linked role, as Security Hub's Config.1 control asks (made once per account
  by hand, since the regions apply in parallel: `docs/environments.md` section 4), and its
  delivery channel; an evidence bucket per region (versioned, Config's files kept
  `log_retention_days`, Audit Manager's reports under `audit-manager/`); the Cognito.1
  automation rule (14.3); Audit Manager's registration. Tests: `tests/stack.tftest.hcl` (the
  recorder's regions and role, the bucket and its policy, the standard, the rule going with
  `ENFORCED`, both validations) and every environment's runs.
- **Deviation, recorded: the Audit Manager assessments are made by hand.** Each names a person's
  role as its owner and a scope chosen once, and the framework names can only be checked in
  prod's own account, which stg can't test first. The runbook has the steps.
- **The runbooks** ([compliance-runbooks.md](compliance-runbooks.md)): Security Hub findings,
  threat protection to full function, the Audit Manager assessments, the pool recovery drill
  (6.6), the access review, AWS Artifact, the personal data breach (Articles 33 and 34), and
  restriction and objection requests (Articles 18 and 21).
- **Costs** in 11.3, "Compliance evidence": stg's Config line, driven by the nightly rebuilds,
  is the one to check after the first month.
- **To confirm on the first stg apply:** the recorder starts and delivers to the bucket with its
  own role; Security Hub enables the standard (`aws securityhub get-enabled-standards`); the
  Cognito.1 rule suppresses stg's findings with its note. **On the first prod apply:** Audit
  Manager registers in each region.
- **The done-when, for the owner, after 4a:** the first review of Security Hub's findings
  (each failure fixed or suppressed with its reason); threat protection switched to
  `ENFORCED` two weeks after the first invitation; the Audit Manager assessments made; the pool
  recovery drill passed in dev; and each runbook's first record kept.

**How 5 was built.** **Code built** (2026-12-30, not yet applied); the clusters, the data move
and the cutover are the owner's, in the runbook,
[GLOBAL_ROUTING_MONGO_ATLAS.md](../GLOBAL_ROUTING_MONGO_ATLAS.md). Option B (2.3, decided
2026-12-30), in all three regions.

- **2.3 item 1, the wrong-region 403:** `backend/common/cognito.py` refuses a token whose pool's
  location the task's region doesn't serve with `403 location_not_served`
  ([api.md](api.md)), from `locations_for_region(AWS_REGION, APP_ENV)`: every location in a
  `served_from` environment's region, the region's own elsewhere, no check locally. The edge
  routes by `iss` (5.2), so it is a backstop. For the check to be reached, every region's
  services trust every location's pool (`COGNITO_POOLS` and `COGNITO_CLIENT_IDS` from
  `infra-live-backend/terraform/identity.tf`, a fix from the phase-5 review); otherwise a
  wrong-region token failed earlier as an unknown issuer, a 401. `USER_POOL_IDS`, the ledgers
  and the `users` task role stay on the served locations. Tests in
  `backend/common/tests/test_cognito.py` and the
  `a_region_trusts_every_pool_but_administers_only_its_own` run in `tests/stack.tftest.hcl`.
  `buddy-common` is 2.0.0 (1.1.0 for the check; 2.0.0 because `ATLAS_ZONE_FOR_REGION` went, an
  export no service used), and every service's pin moved with it.
- **2.3 item 2, `users.delete` in the user's region:** no change needed. The `users` commands
  already refuse a location their region doesn't serve (`_check_location` in
  `backend/users/app/commands.py`).
- **2.3 item 4, each region's capacity:** `region_capacity` in `infra-live-backend`
  (`capacity.tf`; validations: a `shared/routing.json` region, positive values, a known tier, at
  least its `desired_count`) sets a region's `mongodb_connection_budget`,
  `mongodb_max_pool_size` and tiers' `max_capacity`; the peak-connections check in `ecs.tf` uses
  them. No tfvars sets it: one M10 per region fits each environment's budget (1050, 70% of 1500)
  as it is. Tests: four runs in `tests/stack.tftest.hcl`.
- **The connection strings:** `MONGODB_URIS` may be keyed by region (region → {service →
  URI}); a flat object is still used in every region. `terraform-live-backend.yml` checks the
  job's region has an entry; `scripts/fill-service-secrets.sh` fills each region's secrets from
  its own (tests in `scripts/fill-service-secrets.test.sh`); [ci-cd.md](ci-cd.md) documents it.
- **Retired (DB-01, "Option B", item 5):** `backend/tools/atlas_zone_ranges.py` and its test,
  `atlas_zone` in `shared/routing.json` (and `ATLAS_ZONE_FOR_REGION`, which
  `scripts/sync-routing.mjs` generated), the "Global cluster later" row of the
  `add-backend-service` skill, and the sharding wording in `backend/CLAUDE.md`, its checklist,
  `docs/backend-design.md` 14, `GLOBAL_ROUTING_MONGO.md` (section 9 rewritten for one cluster
  per region) and `shared/README.md`. The indexes stay `location`-first: every query names the
  location, and the ap-south-1 cluster holds three.
- **2.3 item 3, the clusters and the move:** the runbook, rewritten for B, and Change 10d's
  Deployment Order in [infra-architecture-multi-region.md](infra-architecture-multi-region.md).
- **Deviation, recorded: the clusters are made by hand**, as today's are, not in Terraform
  (DB-01, "Option B", item 2): Terraform makes only each region's PrivateLink endpoint
  (`atlas.tf`, already region-agnostic). The tier stays in the Atlas console, next to the
  `docs/infra-operations.md` table.
- **Deviation, recorded: the cutover stops the whole environment**, rather than pausing only
  the moving locations' writes: there is no per-location write switch, environments are
  destroyed and applied whole every night anyway, and the Atlas data, the uploads buckets and
  the identity stack survive a destroy. While no environment holds data to keep, the copy may
  be skipped (the runbook's Step 3).
- **To check first (runbook Step 0):** whether an Atlas project with PrivateLink endpoints in
  several regions needs Atlas's regionalized private endpoint setting for single-region
  clusters. Not checked: it needs the Atlas documentation or console.
- **The done-when, for the owner, stg then prod:** the runbook's checklist: the two clusters and
  their users, `MONGODB_URIS` by region, the copy, `served_from` removed and the full apply in
  three regions, the checks, then the moved data deleted from ap-south-1 and
  [data-residency.md](data-residency.md) updated.
---

## 10. Risks

| Risk | Mitigation |
|---|---|
| **Lock-in:** credentials can't be exported | Accepted. Leaving Cognito would mean every user sets a new password or passkey |
| Destroying a pool deletes its users | Every environment: `infra-live-identity`, never destroyed by the workflows; deletion protection and `prevent_destroy` (6.2). If a pool is lost anyway, the data stays under each `uid` and `users.recover_pool` re-invites everyone (6.6); credentials and sessions are lost |
| Users pick the wrong location | The country picker maps to a location; "Signed up in another region?" on the sign-in screen; the country is validated in the first-run step |
| Same email in two locations | Two separate accounts by design (decision 3); the screens in 4.1 keep people in their location; the administrator deletes an unwanted second account (4.9) |
| Cognito API and managed login rate limits | Check Service Quotas in each region before the first invitation; raise them for the expected invitation and sign-in rate as the user count grows |
| Cost grows with users | A billing alarm on Cognito in each account; volume pricing from AWS before 1M MAU; alternatives in 11.4 |
| Moto doesn't cover managed login, passkeys or Plus features | Managed login and passkeys tested in dev and by hand in mode 2 (6.3); Plus features first seen in prod's audit-only period (14.3) |
| The Pre token generation trigger is on every token | A failure, timeout or throttle stops every sign-in and refresh in that region. Keep it tiny (it copies two attributes), alarm on its errors and throttles, and check Lambda concurrency in each region |
| Access stays valid up to 5 minutes after revocation | Accepted. That's the shortest access-token lifetime Cognito allows |
| Refresh-token reuse goes undetected | Today's `auth` service revokes a token's whole family and alarms when an old refresh token is reused (production-readiness-review.md, AUTH-02). Cognito's documentation describes its rotation invalidating the old token (after a grace period), but not revoking the whole family when an old token is reused, so whoever refreshes first with a stolen refresh token gets a new, valid chain that lasts until it expires or a global sign-out, and the other party (often the real owner) is the one signed out. Mitigated by `HttpOnly` cookies scoped to `/auth/` (web), the Keychain or Keystore (mobile), and on Plus, adaptive authentication and activity logs. Confirm Cognito's behaviour in dev |
| Session theft on the web | Tokens only in `HttpOnly` cookies (5.1), `SameSite=Strict`, `Origin` check, strict Content Security Policy |
| A pool's region fails | No failover while there are no replicas (decision 5): sign-in, Google sign-in and refresh stop for that region's locations until the region recovers, and the other regions keep working. A pool lost for good is rebuilt from `users` (6.6); passwords, passkeys and sessions are lost |
| Adding replicas later | Needs a multi-Region customer-managed key on every pool, which the Terraform AWS provider can't set yet (decision 5). The updated issuer it calls for changes every token's `iss`, so the edge's and the services' issuer lists change with it; the replica doesn't support TOTP, and is read-only for sign-up, password and email changes |
| The Google provider shows a change on every plan | Cognito adds its own keys to `provider_details` (such as the endpoint URLs), which may differ from what `modules/cognito` sets. Not seen yet: check the first `terraform-live-identity` plan with `COGNITO_GOOGLE_CLIENT_ID` set; if it does, add `ignore_changes` for those keys with an entry in `scripts/drift-ignore.json` (modules/CLAUDE.md) |
| The linking trigger is authentication code buddy-app owns | Small, one function, unit-tested for every case in 4.11; links only verified emails on both sides; least-privilege role |
| The token handler is code buddy-app owns | Small (four paths), unit-tested, based on AWS's published pattern; reviewed like the rest of the edge |

---

## 11. Pricing

### 11.1 Cognito per-MAU charges (AWS pricing page, 2026-12)

| Feature plan | Free | Price above the free tier |
|---|---|---|
| Lite | 10,000 MAU | Not used: it lacks passkeys and refresh-token rotation |
| Essentials | 10,000 MAU | $0.015 per MAU |
| Plus | None | $0.02 per MAU, from the first user |

- The free tier is per AWS account or per AWS Organization, and doesn't expire.
- **Google users count the same as password users** (social sign-in shares the free tier and price).
- **Six pools cost the same as one:** a user is in one pool, so they're counted once.
- A user counts as active in a month when they sign up, sign in or refresh tokens in it.
- **Multi-Region replication**, if it's added (decision 5), adds $0.0045 per MAU per replica
  region on Essentials and $0.006 on Plus. A user who signs in in both regions is counted once.

### 11.2 Effect on prod's monthly bill

The prod estimate in [aws-cost-estimate.md](aws-cost-estimate.md) is without the auth service since
phase 2a (step 7). With it, prod had 3 auth tasks at 2 vCPU / 4 GB ($224), an auth worker ($19) and
their ECR, secret and alarm costs: $265 a month more. "Change" compares with that bill:

| Prod MAU | 1K | 10K | 100K | 1M | 10M | 100M |
|---|---|---|---|---|---|---|
| Before, with the auth service | $1,751 | $1,759 | $1,875 | $3,223 | $17,336 | $155,862 |
| Grand total in `aws-cost-estimate.md` (no auth service) | $1,486 | $1,494 | $1,610 | $2,958 | $17,071 | $155,597 |
| + Cognito Essentials | $0 | $0 | $1,350 | $14,850 | $149,850 | $1,499,850 |
| **Total with Essentials** | **$1,486** | **$1,494** | **$2,960** | **$17,808** | **$166,921** | **$1,655,447** |
| Change | −15% | −15% | +58% | +453% | +863% | +962% |
| + Cognito Plus instead | $20 | $200 | $2,000 | $20,000 | $200,000 | $2,000,000 |
| **Total with Plus** | **$1,506** | **$1,694** | **$3,610** | **$22,958** | **$217,071** | **$2,155,597** |
| Change | −14% | −4% | +93% | +612% | +1,152% | +1,283% |
| + Replica on Plus, if added later (decision 5) | $6 | $60 | $600 | $6,000 | $60,000 | $600,000 |
| Total with Plus and a replica | $1,512 | $1,754 | $4,210 | $28,958 | $277,071 | $2,755,597 |
| Change | −14% | 0% | +125% | +798% | +1,498% | +1,668% |

Formulas: Essentials = (MAU − 10,000) × $0.015; Plus = MAU × $0.02; replica on Plus = MAU × $0.006
per replica region. **Prod's bill is the "Total with Plus" row** (decision 1; no replica, decision 5).
These rows leave out identity's fixed costs, about $35 a month in prod (11.3).

- **Up to about 10,000 users the bill goes down,** even on Plus and with identity's fixed costs,
  because there's no auth service.
- **Above about 100,000 users Cognito is the largest line.** At 1M MAU, Cognito Plus ($20,000) is
  about 7 times the rest of the infrastructure ($2,958). Ask AWS for volume pricing
  before that scale.
- local, dev, sbx and stg on Essentials stay inside the free tier (11.3).

### 11.3 Other costs

| Item | Cost | Notes |
|---|---|---|
| Amazon SES | $0.10 per 1,000 emails | Verification, reset, email codes. ~2 emails per MAU a month: 100K MAU ≈ $20 |
| AWS WAF on the pools | $5 per web ACL + $1 per rule a month, + $0.60 per million requests | stg and prod only (`enable_waf`, 6.1). One web ACL per region with four rules: 3 × (~$5 + ~$4) ≈ $27 a month in stg and in prod (the primary regions), plus requests and its log |
| Custom domains | No new certificate (the wildcard); Route 53 alias records free | Six per environment, three for `local` |
| SMS | Off | Not used |
| Pre sign-up trigger | Under $1 a month | Runs once per invitation or first Google sign-in; inside the Lambda free tier at small scale |
| Pre token generation trigger | $0.20 per million requests, plus duration | Runs on every token Cognito issues, about 12 an hour of active use per user with 5-minute access tokens: inside the Lambda free tier at test volumes, a few dollars a month at 100,000 MAU |
| Deletion ledger (S3, 4.9) | $0.023 per GB a month, plus requests; Object Lock costs nothing extra | One tiny object per deletion, one bucket per region: cents a month |
| Secrets Manager | $0.40 per secret a month | In every environment but `local`, the six web clients' secrets in us-east-1 (6.1, 6.4). The Google client's secret is a GitHub environment secret, not here |

**Fixed identity cost per environment** (list prices, before per-MAU charges; every identity stack
stays up all month, 6.2):

| Environment | Pools and regions | WAF | Secrets | Logs, Lambda, S3, trigger alarms | **About a month** |
|---|---|---|---|---|---|
| local | 3, ap-south-1 | — | — | <$1 | **<$1** |
| dev | 6, three regions | — | $2.40 | <$2 | **$3–5** |
| sbx | 6, three regions | — | $2.40 | <$2 | **$3–5** |
| stg | 6, three regions | $27 | $2.40 | ~$6 | **$35** |
| prod | 6, three regions | $27 | $2.40 | ~$6 | **$35** |
| **All five** | | | | | **About $78** |

- **WAF:** 3 web ACLs in stg and in prod (one per region) at about $9 each (one web ACL and four
  rules), plus $0.60 per million requests and the request log.
- **Trigger alarms** (stg and prod, `alarms.tf`): in each region an alert topic with its own KMS
  key ($1) and two alarms ($0.20), so about $3.60 a month per environment.
- **Secrets:** six web client secrets ($2.40); `local` has no web clients. The Google client
  secrets are GitHub environment secrets, at no cost.
- **Per-MAU charges come on top:** Essentials is free under 10,000 MAU, so local, dev, sbx and stg
  pay none at test volumes. prod's Plus charges are the rows in 11.2, which leave out these fixed
  costs; add about $35.
- prod's Plus user activity logs add CloudWatch Logs ingestion and storage, which grow with sign-ins.

**Compliance evidence (14.3, phase 4b; `infra-live-identity/terraform/compliance.tf`):** usage-based,
so these are estimates to check against Cost Explorer after the first month, not list totals.

| Service | Price (list prices as last known: check the pricing pages before relying on them) | stg | prod |
|---|---|---|---|
| AWS Config | $0.003 per configuration item recorded (continuous), $0.001 per rule evaluation (Security Hub's controls run as Config rules) | **$40–120 a month**: the nightly destroy and apply records every backend and edge resource twice a day, and each change re-runs the rules | **$15–40 a month**: few changes outside releases |
| AWS Security Hub (FSBP) | $0.0010 per security check (first 100,000 a month per region), finding ingestion free for the first 10,000 | $5–15 a month, three regions | $5–15 a month, three regions |
| AWS Audit Manager | $1.25 per 1,000 resource assessments | — | $10–40 a month per region with the SOC 2 and GDPR assessments |
| The evidence bucket (S3) | $0.023 per GB a month | Cents | Cents |

- **stg's Config line is the one to watch.** If it's above the estimate, the levers are, in
  order: exclude the resource types the rebuild churns most (`AWS::EC2::NetworkInterface`, ECS
  task definitions) in stg's recording group, or record stg daily instead of continuously.
  Either is a change to `compliance.tf` with its test, and a line here.
- Over $50 a month in total, so `docs/aws-cost-estimate.md` points here ("Key caveats").

### 11.4 Compared with other providers (checked 2026-12-21)

Vendors' pricing pages and secondary sources. Figures marked ~ are estimates; Entra's rate above
50,000 MAU and Firebase's rate above 1M MAU weren't shown on the vendors' pages.

| Provider | Free | Paid |
|---|---|---|
| Cognito Essentials | 10,000 MAU | $0.015 per MAU |
| **Cognito Plus (this plan, prod)** | None | $0.02 per MAU |
| Supabase Auth | 50,000 MAU (Free plan) | Pro $25 a month with 100,000 MAU, then $0.00325 per MAU |
| Auth0 (B2C) | Free plan, limited | Essentials $35 (500 MAU) to $3,500 (50,000 MAU); Professional $240 (500) to $3,200 (20,000); above that, an Enterprise quote |
| Clerk | 50,000 retained users | Pro $25 a month with 50,000, then $0.02 per retained user (a user who returns 24+ hours after sign-up; not MAU) |
| Firebase / Google Identity Platform | 50,000 MAU | $0.0055 per MAU to 100,000, $0.0046 to 1M, lower above; SMS extra |
| Microsoft Entra External ID | 50,000 MAU | Rate above 50,000 not shown on Microsoft's page; ~$0.03 per MAU assumed below |
| Keycloak | Open source, no licence | Hosting only. Managed: Skycloak $29–$599 and Phase Two from ~$149 a month, priced by infrastructure; Cloud-IAM from ~€225 a month, priced by user count |

**Auth cost per month:**

| MAU | 10K | 100K | 1M | 10M |
|---|---|---|---|---|
| Cognito Essentials | $0 | $1,350 | $14,850 | $149,850 |
| **Cognito Plus** | $200 | $2,000 | $20,000 | $200,000 |
| Supabase Pro | $25 | $25 | ~$2,950 | ~$32,200 |
| Auth0 Essentials | $700 | Quote | Quote | Quote |
| Auth0 Professional | $1,600 | Quote | Quote | Quote |
| Clerk Pro (retained users) | $25 | ~$1,025 | ~$19,025 | ~$199,000 |
| Firebase / Identity Platform | $0 | ~$275 | ~$4,415 | ~$33,000 |
| Entra External ID (at ~$0.03) | $0 | ~$1,500 | ~$28,500 | ~$298,500 |
| Keycloak self-hosted, 3 regions | ~$400–900 | ~$400–900 | ~$1,000–2,000 | ~$5,000+ |

The Keycloak row is buddy-app's own estimate (highly available ECS tasks and Postgres in ap-south-1,
eu-west-1 and us-east-1), without the staff time to patch, upgrade and run it.

**What the price leaves out** (the Cognito row is checked in 8.1; the others are from vendor
overviews, not checked against their audit reports):

| | Account data in the user's region | Inherited compliance reports | Breached-password and risk-based sign-in |
|---|---|---|---|
| Cognito | A pool per region, any plan | SOC 1/2/3, ISO 27001, PCI DSS | Plus |
| Supabase | A project per region, each with its own compute | SOC 2 | Leaked-password check; no risk-based sign-in |
| Auth0 | Public regions US, EU, AU, JP; India needs a private cloud | SOC 2, ISO 27001 | Professional or Enterprise |
| Clerk | Region not confirmed | SOC 2 | Not confirmed |
| Firebase / Identity Platform | Auth data location can't be chosen | SOC 2, ISO 27001 (Google Cloud) | Not confirmed |
| Entra External ID | Tenant location set at creation | SOC 2, ISO 27001 | Premium add-ons |
| Keycloak (self-hosted) | Anywhere you deploy | None: buddy-app proves everything | Plugins |

**Why Cognito stays:** up to about 100,000 MAU every option with a public price costs under about
$3,000 a month, so residency and compliance decide. Cognito, Supabase (a project per region) and
self-hosted Keycloak keep each location's accounts in its region without an enterprise contract.
Of the three, only Cognito has risk-based sign-in and AWS's SOC 1/2/3, ISO 27001 and PCI DSS reports,
and it runs in buddy-app's own AWS accounts. At 1M MAU, Cognito Plus ($20,000) costs
about 4.5 times Firebase, 7 times Supabase and more than 10 times self-hosted Keycloak; before that
scale, ask AWS for volume pricing. The comparison with keeping today's `auth` service, beyond price,
is in 13.2.

---

## 12. Environments

- **local** is an identity environment only: the `local` pools in dev's AWS account, ap-south-1,
  for the local stack's mode 2 (6.3). Essentials, no WAF, no replicas.
- **dev and sbx** run the backend in any subset of the three regions (the `backend_regions` input,
  [ci-cd.md](ci-cd.md)), but their identity stacks are applied in all three regions
  and stay up, so all six pools always exist (6.1). Essentials, invite-only like stg and prod (test
  users are invited, 4.2), no WAF and no replicas.
- **stg** mirrors prod's setup, WAF and invite-only included, on Essentials. The Plus-only
  checks (compromised credentials, adaptive authentication, activity logs) are first seen in prod,
  during its two-week audit-only period (14.3).

---

## 13. Decisions

1. **Feature plan — decided 2026-12-20: Plus in prod, Essentials in local, dev, sbx and stg.** Plus
   is the most Cognito can do for compliance: compromised-credential detection, risk-based sign-in,
   sign-in event logs, and Security Hub's Cognito.1 check passes in prod. The non-production pools
   stay inside the free tier, with Cognito.1 suppressed there (14.3). Prod cost: the "Total with
   Plus" row in 11.2. The tier is the `user_pool_tier` variable of `modules/cognito`,
   set per environment.
2. **Web tokens — decided 2026-12-20: `HttpOnly` cookies set by a token handler at the edge** (5.1),
   following AWS's `cloudfront-authorization-at-edge` pattern. No script on the page can read a
   token. Mobile uses the Keychain or Keystore.
3. **Same email in two locations — decided 2026-12-20: separate accounts per location** (4.1). Each
   pool keeps email unique within itself; there's no global email index and no cross-region email
   check. This is the pattern of services that keep account data in-region (for example Datadog's
   independent US1, EU1 and AP1 sites, each with its own user accounts). Services with one global
   account either store account data outside the user's region (Atlassian excludes user account data
   from its data residency) or rely on transfer mechanisms instead of residency. The cost is the
   wrong-country case, handled by the screens in 4.1.
4. **Destroy policy — decided 2026-12-27: every environment's pools are excluded from destroy**,
   with their app clients, domains, SES, WAF, Google provider, Pre sign-up and Pre token
   generation triggers, the deletion ledger and activity logs, in a per-environment
   `infra-live-identity` stack (6.1, 6.2): local (in dev's account), dev, sbx, stg and prod.
   Destroying an environment for good also destroys its identity stack, as a separate step.
5. **Disaster recovery — decided 2026-12-20, revised 2026-12-28: no replicas for now.** Every pool,
   stg's and prod's included, is in one region. A region outage stops sign-in for that region's
   locations until it recovers; a pool lost for good is rebuilt from `users` (6.6), with every
   user's data and a password reset for each (section 10). Replication needs a multi-Region
   customer-managed KMS key on each pool (`KeyConfiguration`), which the Terraform AWS provider
   can't set yet: the pull request that adds it and an `aws_cognito_user_pool_replica` resource
   (hashicorp/terraform-provider-aws#48670, tracked in #48227) is unreviewed, and defining the
   pools in CloudFormation instead was considered and declined. Decide again once the provider
   supports it; the design would then be a same-jurisdiction replica for every stg and prod pool
   (2.1, rule 6), the updated issuer, and managed login failover through a Route 53 health check
   (6.1).
   - **Accepted risk (2026-12-28), for the DPIA and the risk register:** without replicas, a
     regional outage stops sign-in, Google sign-in and token refresh for that region's locations
     until AWS restores the region, while the other regions keep working; a pool lost for good is
     back once `users.recover_pool` has re-invited everyone (6.6). No user data is lost: it's in
     the services' databases under each `uid`. What's lost with a pool is every password, passkey,
     MFA setting and session, so each user sets a new password. This meets GDPR Article 32(1)(b)–(c)
     through recovery rather than failover; the recovery is tested in dev in phase 4b.
6. **Sign-up — decided 2026-12-27: invite-only in every environment.** Every pool in local, dev,
   sbx, stg and prod is invite-only (4.2), with no self sign-up; Google works only for an invited
   user (4.11). The administrator invites each user with `users.invite` (4.2); there's no allow-list
   collection and no sign-up code in buddy-app.
   - **Before the first invitation in prod (phase 4a):** invitees are real users, so GDPR applies in
     full. The privacy notice, processor agreements and records of processing (PRIV-03), the DPIA
     and the breach runbook exist (section 15). For `eu`, the EU representative is appointed
     (Article 27), with a UK representative too if UK users are invited (UK GDPR Article 27;
     Switzerland's revised FADP can also require one), and, while `served_from` is in force,
     Standard Contractual Clauses and a transfer risk assessment cover EU data in ap-south-1
     (Articles 44–49).
7. **Google and password accounts with the same email — decided 2026-12-21: linked by a Pre sign-up
   trigger** (4.11). A first Google sign-in joins the invited account with the same verified email,
   and a Google sign-in with no invited account is refused (decision 6). One account, one `uid` and
   one set of data per email in each pool. The cost is one small function per region.
8. **User ID — decided 2026-12-27: buddy-app's own `uid`, not Cognito's `sub`** (5.3). Every service
   keys data by `{uid, location}`; `users` creates the `uid` at invitation, Cognito stores it as the
   immutable `custom:uid` and the Pre token generation trigger puts it in the access token. A lost
   pool is rebuilt from `users` (6.6), and leaving Cognito needs no ID map (13.3). The cost is a
   second trigger per region.
9. **Password policy — decided 2026-12-28: 15+ characters with no character-class rules**, as NIST
   SP 800-63B-4 asks while a password can be the only factor (8.2), with a history of 5 and
   temporary passwords valid for 7 days. Set in `modules/cognito`, the same in every pool.
10. **Onboarding gate — decided 2026-12-28: a claim in the access token** (4.8). `users` sets the
    mutable `custom:onboarded` attribute once the first-run step is done, the Pre token generation
    trigger copies it as the `onboarded` claim, and every other service refuses a token without it.
    No lookup, cache or event copy, so the services stay independent of `users` at request time.
    The cost is a second attribute in the trigger and one token refresh after the step. The
    attribute is in the pool schema from the start, since custom attributes can't be added to a
    user's token any other way and can't be removed once added.
11. **Inactive-account warning — decided 2026-12-28: SES from `users`** (section 15). The `users`
    worker sends it through the region's SES identity that `infra-live-identity` verifies for the
    pools. Cognito has no API for an arbitrary message: its emails are only invitations,
    verification codes and password resets. The warning is in English only for now.
12. **Consent withdrawal — decided 2026-12-28: purge the children's data, keep the account**
    (4.8). Every child and their data are deleted, the parent is back at the first-run step, and
    the sign-in stays. Withdrawing the terms or the privacy notice is account deletion (4.9).

### 13.1 Open decisions

1. **MFA: optional or required.** **Decided 2026-12-29: optional**, with passkeys and the email
   code offered in the apps' settings (no authenticator app there yet), and a prompt on Home to
   add a passkey after the first sign-in. How it's built: 9, "How 3
   was built"; the question below, how required MFA and passwordless sign-in combine, is still to
   check in dev. The pools have MFA optional (6.1): users may add TOTP, email codes
   or a passkey. That's usual for consumer apps, and in prod adaptive authentication (Plus) asks for
   MFA when a sign-in looks risky. But the accounts hold children's data, so decide on purpose:
   - **Optional** (the pools' setting in 6.1), with a strong prompt to add a passkey after the first
     sign-in;
   - **Required for every user** (`mfa_configuration = ON`), at the cost of a harder first sign-in;
   - **Passkey or MFA required** for every user after the first sign-in.

   Before choosing, check in dev how Cognito combines required MFA with passwordless sign-in
   (passkeys and email codes): which sign-in methods a pool still offers, and whether a passkey
   counts as the second factor.

   If replicas are added later (decision 5), every user who sets up TOTP must also be offered email
   codes, since a replica doesn't support TOTP.
2. **Database layout.** **Decided 2026-12-30: option B, one cluster per region, in all three
   regions** (ap-south-1 keeps today's M10 for `in`, `apac` and `me`; an M10 in eu-west-1 for
   `eu` and in us-east-1 for `us` and `br`), replacing option A, the Global Cluster. The reasons
   are in 2.3; the comparison in production-readiness-review.md, DB-01. Phase 5 builds it.
3. **Mobile app's pool settings: built in or fetched.** **Decided 2026-12-29: built in.** The app
   has each location's pool and client IDs built in, so recreated app clients (6.6) need a
   release; reading them at start-up from a small config file the frontend deploy publishes
   would avoid that, at the cost of one more thing to fetch before sign-in. How it's built: 9,
   "How 2d was built".

### 13.2 Why not keep today's `auth` service (reviewed 2026-12-27)

The choice isn't bcrypt against Cognito: bcrypt only stores passwords. It's the whole `auth`
service (`backend/auth`: bcrypt at about 250 ms a hash with a 72-byte guard, the JWT signing keys,
refresh rotation with reuse detection, the login throttle, Google sign-in, the allow-list, locking
and deletion) against an identity service AWS runs. Today's service is sound
(production-readiness-review.md, AUTH-01 to AUTH-07 are done or moot); the case for Cognito is what it
would cost to keep extending it.

| Perspective | Today's `auth` service | Cognito (this plan) | Better |
|---|---|---|---|
| Password storage | bcrypt, sound. OWASP ranks Argon2id first and bcrypt as acceptable | AWS stores them; no password hash in buddy-app's database | Cognito |
| Stronger sign-in | Password and Google only; passkeys, TOTP or email codes are new code to build and secure | Passkeys, TOTP and email codes built in; on Plus, breached-password checks and adaptive authentication (3.1) | Cognito |
| Session security | Refresh-token reuse revokes the whole family and alarms (AUTH-02) | Rotation, but no documented family revocation (section 10) | Today's service |
| Security fixes | buddy-app's: every auth flaw, key rotation, edge case | AWS's, for the identity layer | Cognito |
| Compliance evidence | buddy-app proves every control | AWS's SOC, ISO 27001 and PCI DSS reports, CloudTrail on admin actions; the rest is still buddy-app's (section 14) | Cognito |
| Data residency | One global set of collections, which needs a Global Cluster or keeps everything in ap-south-1 | A pool per location keeps credentials in their jurisdiction and makes option B possible (2.3) | Cognito |
| Running it | Collections, a worker, the signing-key pipeline, alarms | Terraform and pool settings | Cognito |
| Cost up to 10,000 MAU | The ECS tasks it already uses | Essentials is free; Plus costs extra (11.2) | Even |
| Cost at 100,000+ MAU | Grows slowly | Per-MAU price; see 11.2 and 11.4 | Today's service |
| Sign-in screens | Fully buddy-app's own | Managed login, branding only (3.1); custom screens would mean building on Cognito's APIs | Today's service |
| Local development | All of it runs in Docker Compose | Moto has no managed login; a dev-only form stands in, the real screens are checked by hand against the `local` pools (mode 2) and the rest in dev (6.3) | Today's service |
| Lock-in | None | High: password verifiers and passkeys can't be exported (2.1, rule 2), so leaving means every user resets; some pool settings are fixed at creation | Today's service |
| Availability | buddy-app's | Regional, under AWS's SLA; no replica for now (decision 5) | Cognito |

**Result:** for one operator and children's data, Cognito wins on security, compliance, residency
and the operator's workload; today's service wins on reuse detection, cost at scale, screen control,
local tests and lock-in. If the `auth` service were kept, the next steps would be Argon2id for new
hashes and passkeys, both more code to own.

**Other providers** (prices and residency in 11.4):

| Option | Better than Cognito at | Worse for buddy-app |
|---|---|---|
| Auth0 (Okta) | Developer experience, flexible login flows, stolen-credential and token-reuse detection, user export | Much dearer at B2C scale (11.4); no public India region; a new processor for children's data |
| Keycloak or Zitadel, self-hosted | No licence, full control, exportable users | buddy-app runs, patches, backs up and scales an identity server: more work than today's `auth` service |
| Supabase, Clerk, Stytch, FusionAuth, Ory | Modern APIs and screens; Supabase is cheap at scale | Residency options vary, no risk-based sign-in on most, a third-party processor outside buddy-app's AWS accounts |
| Firebase / Google Identity Platform | Mobile SDKs, low price | Auth data location can't be chosen; identity in Google Cloud next to an AWS stack |

None is better for buddy-app as a whole: Cognito runs in buddy-app's own AWS accounts with IAM,
CloudTrail and Terraform, maps a pool to each location in `shared/routing.json`, is free under
10,000 MAU and adds no vendor. Auth0 is the choice only if reuse detection, exportable passwords or
custom flows become worth several times the price. Revisit near 100,000 MAU (11.2, 11.4).

**Recommendation:** build this plan on Cognito, and handle its three weak spots on purpose:

1. **Refresh-token reuse:** confirm Cognito's behaviour in dev (section 10); keep access tokens at 5
   minutes and the web refresh cookie scoped to `/auth/`.
2. **Lock-in:** accept it knowingly, and keep the exit cheap with the rules in 13.3.
3. **Cost at scale:** compare Essentials, Plus and the other providers again near 100,000 MAU, and
   ask AWS for volume pricing before 1M (11.2, 11.4).

### 13.3 Leaving Cognito later

Cognito can't export password verifiers, passkeys or TOTP secrets (2.1, rule 2), so a move to another
provider can't copy credentials. It can still be done without losing accounts or data.

**Rules now that keep the exit cheap:**

- The services check tokens as plain OIDC: the issuer's JWKS, `iss`, `client_id` and `exp`
  (section 5), with no Cognito-only API on the request path. A new provider is then another issuer
  in the services' config and at the edge (`aws-jwt-verify` also has a generic verifier for any
  OIDC issuer), not new code.
- Every service keys data on `{uid, location}`, buddy-app's own ID (5.3), not Cognito's `sub`. The
  `users` service keeps each user's `uid`, email and profile, so buddy-app can rebuild the user list
  without Cognito.
- Roles, if any, come from a token claim (4.12), which any provider can issue.

**The move itself, per location:**

1. **Import** each pool's users into the new provider from `users` (email, location, `uid`), with
   the `uid` as a claim in the new provider's tokens. No ID map is needed.
2. **Move passwords as people sign in (lazy migration).** For a few months, the new provider checks
   a password it doesn't yet know against Cognito (`AdminInitiateAuth` with
   `ADMIN_USER_PASSWORD_AUTH`, on a migration app client) and, if it's right, stores its own hash.
   Most providers support this (Auth0's custom database, Keycloak's user storage SPI); check the
   chosen one.
3. **Google users** sign in with Google at the new provider and are linked by email, as in 4.11.
4. **After the window,** the users left get a password-reset email. Everyone sets up passkeys and
   TOTP again.
5. The edge and services accept both issuers during the move, then drop Cognito's.

The cost is a few months of running both, and one reset or re-enrolment for some users; no data in
MongoDB or S3 moves.

---

## 14. Compliance ownership

AWS's reports cover what AWS runs. Everything else is buddy-app's to set up, run and prove.

```
 100% compliance for buddy-app's sign-in
 ├─ AWS's part     → inherited: AWS's SOC 2 / ISO 27001 reports, downloaded from AWS Artifact
 ├─ Your part      → the controls in 14.2, with evidence (14.3)
 └─ Your own audit → an independent auditor tests both and issues buddy-app's own report (14.4)
```

Because Cognito does almost all of authentication, most sign-in controls sit in AWS's part. What's
left for buddy-app is configuration, the token checks, the two triggers, data subject rights and
processes.

### 14.1 What AWS covers (inherited)

Cognito's, SES's and WAF's servers, storage, encryption, patching, physical security, network
protection and availability; Cognito's own credential storage, token signing and key rotation.
Evidence: AWS's SOC 1/2/3 reports, ISO 27001/27017/27018 certificates and PCI DSS attestation,
downloaded from **AWS Artifact**.

**Read the "Complementary User Entity Controls" section of AWS's SOC 2 report.** It lists the
controls AWS assumes each customer runs. Map each one to a row in 14.2; any without a row is a gap.

### 14.2 What buddy-app owns

| Area | Control | Where |
|---|---|---|
| Cognito configuration | Password policy, MFA, passkeys, token lifetimes, rotation, revocation, enumeration protection, threat protection mode, the Pre sign-up and Pre token generation triggers | `modules/cognito`, reviewed in Terraform plans |
| Token checks | Edge and service verification of issuer, client, token use, expiry and signature; the web token handler and its cookies | Section 5, 5.1 |
| Access control | Admin actions through IAM with MFA only; no person has standing access to app databases; least-privilege roles | `iam.tf`, 4.10 |
| Residency | Pool per location, regional SES, WAF in stg and prod | 2.1 |
| Resilience | Each pool in one region, no replica for now (decision 5); a lost pool rebuilt from `users`, tested in dev (6.6, phase 4b) | 6.6, section 10, the pool recovery drill ([compliance-runbooks.md](compliance-runbooks.md)) |
| Data subject rights | Export, email change, consent record, deletion, inactive accounts | 4.6–4.9, section 15 |
| Personal data in logs | The WAF logs (stg and prod, 6.1) keep each request's client IP, which is personal data: list them in the records of processing and the privacy notice (purpose: protecting sign-in; legal basis: legitimate interests; kept `log_retention_days`, 365 in stg and prod, unless a shorter period is chosen for these logs). The query string, `authorization` and `cookie` are redacted | Owner (PRIV-03), `infra-live-identity/terraform/waf.tf` |
| Logging | CloudTrail event history in every account, a trail in stg and prod; Plus activity logs; retention set | CloudTrail design is deferred (SEC-09) |
| Change management | Every change through Terraform and CI with plans and tests | `.github/workflows`, `check.sh` |
| Vulnerability management | Dependency and image scanning (SBOMs, Trivy, CodeQL); patching the token-check libraries | Existing CI |
| Backup and teardown | Every environment's pools excluded from destroy (`infra-live-identity`); Atlas backups in-region; the deletion ledger with Object Lock (4.9); pool recovery from `users` (6.6) | 4.9, 6.2, 6.6, `infra-operations.md` |
| Incident response | Breach runbook with the GDPR 72-hour clock (section 15, Article 33) | [compliance-runbooks.md](compliance-runbooks.md), "Personal data breach" |
| Access reviews | Quarterly review of IAM users and roles, the GitHub admin, Atlas and Google | [compliance-runbooks.md](compliance-runbooks.md), "Access review" |
| Vendor management | AWS, MongoDB Atlas, Google, the AI providers: agreements and reports on file | Owner (PRIV-03) |

### 14.3 Prove it continuously

| Tool | What it does | Setup |
|---|---|---|
| **AWS Security Hub** | Automatic checks against the AWS Foundational Security Best Practices standard (Cognito, IAM, S3, ECS and more) | stg and prod, every region, in Terraform (`infra-live-identity/terraform/compliance.tf`; decided 2026-12-30: not dev or sbx, for cost). The console may call it Security Hub CSPM |
| **AWS Config** | Records configuration and runs the rules behind Security Hub's checks | With Security Hub; the account's global resources (IAM) recorded in us-east-1 only |
| **AWS Audit Manager** | Prebuilt SOC 2, GDPR and ISO 27001 frameworks; evidence from CloudTrail, Config and Security Hub | prod, per region: the account registered in Terraform, the SOC 2 and GDPR assessments made by hand ([compliance-runbooks.md](compliance-runbooks.md)). Its SOC 2 framework automates 15 of 61 controls; the other 46 need uploaded evidence |
| AWS Artifact | AWS's reports and agreements (the GDPR data processing addendum) | Download yearly, or when an auditor asks |
| Optional: Vanta or Drata | Evidence collection, policies, audit workflow | Paid; worth it once an audit is booked |

Security Hub, Config and Audit Manager charge by usage: the estimates are in 11.3 ("Compliance
evidence"), and `aws-cost-estimate.md` points there. Artifact is free.

**Security Hub check Cognito.1** requires threat protection in full-function enforcement mode.

- **prod (Plus):** run threat protection in audit-only mode for two weeks from the first invitation,
  as AWS advises, then switch to full function. Cognito.1 passes from then on; until the switch,
  the audit-only period is a dated exception: a Security Hub automation rule (`compliance.tf`,
  while `threat_protection_mode` isn't `ENFORCED`) suppresses the finding with that note, and the
  switch's runbook records the dates ([compliance-runbooks.md](compliance-runbooks.md)).
- **stg (Essentials):** the same rule suppresses Cognito.1 with the note "Non-production, Essentials
  by design". local, dev and sbx have no Security Hub.

### 14.4 Your own audit

Only an independent auditor can give buddy-app its own **SOC 2 Type II** report (controls tested over
3–12 months) or **ISO 27001** certificate (audited yearly). They rely on AWS's reports for the
AWS-run parts and test 14.2 for the rest.

Before booking one, finish the deferred findings an auditor will raise: **SEC-04** (the deploy role
trusts any branch and has AdministratorAccess), **SEC-09** (CloudTrail design) and **DR-01** (destroy
safety), all in `docs/production-readiness-review.md`.

---

## 15. GDPR review

✅ covered by this plan · 📋 the owner's (policy, contract or legal step) · ⚠️ open, with when it
closes.

**GDPR doesn't require residency.** It allows transfers outside the EU with safeguards (Articles
44–49). Keeping EU data in eu-west-1 is a stronger choice that makes transfers rare and easier to
defend; it doesn't replace the other articles.

| Article | Requirement | Status |
|---|---|---|
| 5(1)(c) Minimisation | Only the data needed | ✅ Cognito holds email, credentials, MFA settings, linked Google identities and `custom:uid` only (2.1 rule 3) |
| 5(1)(e) Storage limitation | Don't keep data longer than needed | ✅ The `users` worker emails a warning through SES after 23 months (700 days) without activity and runs the deletion (4.9) at 24 months (730 days), never sooner than 30 days after the warning (decision 11). A locked account (Article 18) is left alone. 📋 State the 24-month period in the privacy policy |
| 6, 7 Lawful basis and consent | A basis for each purpose; consent provable | ✅ Consent record (4.8); withdrawing `child_data` consent (Article 7(3)) purges the children's data and keeps the account, with the withdrawal recorded (decision 12). 📋 The basis per purpose (contract for the account, consent for child data and AI generation) |
| 8 Children | Parental responsibility for a child's data | ✅ Adult and parent confirmation (4.8). Children have no accounts, so Cognito holds no child data |
| 12–14 Transparency | Privacy notice | 📋 PRIV-03. List Cognito, SES and WAF, each region, and Google sign-in |
| 15, 20 Access and portability | Copy of the data, machine-readable | ✅ Account export (4.6) |
| 16 Rectification | Correct the data | ✅ Email change in Cognito (4.7); names in the `users` profile |
| 17 Erasure | Delete on request | ✅ Deletion across services and Cognito (4.9). Cognito keeps no backups. Atlas backups keep deleted data until they expire; state that period in the privacy policy. After a restore, the deletion ledger is replayed (`users.replay_deletions`, 4.9), so an erased user stays erased; the ledger keeps only the `uid`, location and time, for the backups' retention period |
| 18, 21 Restriction and objection | Stop processing on request | ✅ `users.lock` restricts the account and records it (4.10); the request's runbook is in [compliance-runbooks.md](compliance-runbooks.md) |
| 25 Privacy by design | Built in, not bolted on | ✅ Pool per jurisdiction, credentials only in Cognito, no global email index, `uid` in logs |
| 27 EU representative | Needed with no EU establishment but EU users | 📋 Appoint one before the first `eu` invitation in prod (decision 6), unless the business sets up in the EU. The `eu` location also holds UK users, who need a UK representative (UK GDPR Article 27), and Swiss users, for whom the revised FADP can require one (15.1) |
| 28 Processors | Agreement with every processor | ✅ AWS's GDPR data processing addendum covers Cognito, SES and WAF. 📋 Google (sign-in) and the AI providers (PRIV-03) |
| 30 Records of processing | Written register | 📋 Rows for Cognito, SES and WAF per region, and Google sign-in |
| 32 Security | Appropriate technical measures | ✅ Managed login, MFA, passkeys, short-lived tokens, rotation, encryption at rest, WAF, least privilege. Plus adds risk-based sign-in and leaked-credential checks. Article 32(1)(b)–(c) availability and resilience: AWS's regional SLA, and pool recovery from `users` (6.6); replicas deferred (decision 5) |
| 33, 34 Breach notification | Tell the regulator within 72 hours | ✅ The breach runbook ([compliance-runbooks.md](compliance-runbooks.md)): detection, containment, the 72-hour clock, who decides, the user notice and the register. 📋 Confirm each location's authority and its own deadlines with the reviewer, before the first invitation there |
| 35 DPIA | Impact assessment for high-risk processing | 📋 **Treat as required, beyond sign-in:** children's data and AI-generated personality and growth profiles. Do it before the first invitation in prod (decision 6); this plan's residency and security design are inputs |
| 44–49 Transfers | Safeguards for data leaving the EU | ⚠️ **Open until phase 5.** Sign-in is in the EU from the start (2.2), but while `served_from` is in force, EU users' API calls and stored data are in ap-south-1 (India has no EU adequacy decision), so Standard Contractual Clauses and a transfer risk assessment are needed for that period, from the first `eu` invitation (decision 6). After phase 5, only the AI providers receive EU data outside the EU (PRIV-03). AWS's data processing addendum includes the Standard Contractual Clauses, and the EU–US Data Privacy Framework applies to US transfers. A customer who rules out any US-owned provider would need the AWS European Sovereign Cloud, which this plan doesn't cover |

None of this is legal advice. Have someone qualified review the lawful bases, the DPIA, the
retention periods and the transfer position before the first invitation in prod.

### 15.1 Children's-data laws beyond GDPR

The review above covers GDPR only. buddy-app keeps data about children (profiles, AI-generated
personality and growth profiles), and child view records what children do themselves (moods and
notes in their own words, game times and scores, `docs/data-residency.md`). The pools serve these
markets too:

| Law | Location | Why it matters here | Status |
|---|---|---|---|
| India: Digital Personal Data Protection Act 2023 and its rules | `in` | A child is anyone under 18; processing their data needs verifiable consent from a parent, and tracking, behavioural monitoring and targeted advertising aimed at children are restricted. The AI profiles and child view's activity are what to check | 📋 Likely the largest market: review before the first `in` invitation in prod |
| US: COPPA | `us` | Applies to personal information collected from children under 13. Child view's notes and activity may count. It expects verifiable parental consent (more than a checkbox), parental access to and deletion of the child's data, and limited retention | 📋 Review before the first `us` invitation in prod |
| Brazil: LGPD, Article 14 | `br` | Children's data processed in their best interest, with specific consent from at least one parent | 📋 Review before the first `br` invitation in prod |
| UK GDPR and the ICO's Age Appropriate Design Code | `eu` (the United Kingdom is in `eu`, `shared/routing.json`) | The code applies to online services likely to be used by children, and child view is; high-privacy defaults, no nudging, a DPIA. UK GDPR also needs a UK representative (Article 27) | 📋 Review with the `eu` steps in decision 6 |
| Switzerland: revised FADP | `eu` | Its own processor and transfer rules, and possibly a Swiss representative | 📋 Check with the `eu` steps |

What the plan already gives these reviews:

- **The first-run step (4.8)** records adult and parent confirmation and the consents, with their
  versions and times. Whether that's *verifiable* parental consent under DPDP and COPPA is the
  question for the reviewer; a stronger method may be needed in `in` and `us`.
- **Export (4.6), deletion (4.9) and withdrawing `child_data` consent (4.8)** cover a parent's
  access to and deletion of their child's data.
- **Children have no accounts,** so Cognito holds no child data; the child data is in the services'
  databases, in the location's region once `served_from` no longer applies.

Each location's privacy notice, consent wording and DPIA should name the laws of that location. None
of this is legal advice.

---

## Sources

- [Amazon Cognito pricing](https://aws.amazon.com/cognito/pricing)
- [Cognito Essentials feature plan](https://docs.aws.amazon.com/cognito/latest/developerguide/feature-plans-features-essentials.html)
- [Cognito Plus plan features](https://docs.aws.amazon.com/cognito/latest/developerguide/feature-plans-features-plus.html)
- [Essentials and Plus feature tiers announcement](https://aws.amazon.com/about-aws/whats-new/2024/11/new-feature-tiers-essentials-plus-amazon-cognito)
- [Regional data considerations](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-regional-data-considerations.html)
- [Multi-Region replication for user pools](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-multi-region.html)
- [Cognito multi-Region replication announcement](https://aws.amazon.com/about-aws/whats-new/2026/06/amazon-cognito-multi-region/)
- [Improve your application resilience with Cognito multi-Region replication (AWS blog)](https://aws.amazon.com/blogs/aws/improve-your-application-resilience-with-amazon-cognito-multi-region-replication/)
- [What's new in Amazon Cognito](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-whats-new.html)
- [Refresh token rotation announcement](https://aws.amazon.com/about-aws/whats-new/2025/04/amazon-cognito-refresh-token-rotation)
- [Using the refresh token](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-refresh-token.html)
- [Associate an AWS WAF web ACL with a user pool](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-waf.html)
- [Customer managed key for encryption at rest](https://aws.amazon.com/about-aws/whats-new/2026/06/amazon-cognito-customer-managed-key/)
- [Data protection in Amazon Cognito](https://docs.aws.amazon.com/cognito/latest/developerguide/data-protection.html)
- [Exporting logs from Cognito user pools](https://docs.aws.amazon.com/cognito/latest/developerguide/exporting-quotas-and-usage.html)
- [Cognito information in CloudTrail](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-info-in-cloudtrail.html)
- [Add Google as a social identity provider](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-social-idp-google.html)
- [Linking federated users to an existing user profile](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-identity-federation-consolidate-users.html)
- [AdminLinkProviderForUser](https://docs.aws.amazon.com/cli/latest/reference/cognito-idp/admin-link-provider-for-user.html)
- [Compliance validation for Amazon Cognito](https://docs.aws.amazon.com/cognito/latest/developerguide/compliance-validation.html)
- [Amazon Cognito features (compliance list)](https://aws.amazon.com/cognito/features/)
- [HIPAA Eligible Services Reference](https://aws.amazon.com/compliance/hipaa-eligible-services-reference/)
- [AWS ISO certified services](https://aws.amazon.com/compliance/iso-certified/)
- [AWS services in scope: FedRAMP](https://aws.amazon.com/compliance/services-in-scope/FedRAMP/)
- [Infrastructure security in Amazon Cognito](https://docs.amazonaws.cn/en_us/cognito/latest/developerguide/infrastructure-security.html)
- [Security Hub controls for Amazon Cognito](https://docs.aws.amazon.com/securityhub/latest/userguide/cognito-controls.html)
- [Cognito threat protection](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pool-settings-advanced-security-threat-protection.html)
- [Audit Manager supported frameworks](https://docs.aws.amazon.com/audit-manager/latest/userguide/framework-overviews.html)
- [Audit Manager SOC 2 framework](https://docs.aws.amazon.com/audit-manager/latest/userguide/SOC2.html)
- [Datadog: Getting started with Datadog sites](https://docs.datadoghq.com/getting_started/site/)
- [Datadog: Organization topology](https://docs.datadoghq.com/account_management/organization_topology/)
- [Atlassian: Understand data residency](https://support.atlassian.com/security-and-access-policies/docs/understand-data-residency/)
- [NIST SP 800-63B-4](https://csrc.nist.gov/pubs/sp/800/63/b/4/final)
- [RFC 9700: OAuth 2.0 Security Best Current Practice](https://www.rfc-editor.org/rfc/rfc9700)
- [RFC 8252: OAuth 2.0 for Native Apps](https://www.rfc-editor.org/rfc/rfc8252)
- [OAuth 2.0 for Browser-Based Applications (IETF draft)](https://datatracker.ietf.org/doc/draft-ietf-oauth-browser-based-apps/)
- [OWASP Application Security Verification Standard](https://owasp.org/www-project-application-security-verification-standard/)
- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- [Cognito user pool groups](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-user-groups.html)
- [Pre token generation Lambda trigger](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-pre-token-generation.html)
- [Amazon Verified Permissions](https://docs.aws.amazon.com/verifiedpermissions/latest/userguide/what-is-avp.html)
- [CloudFront VPC origins](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html)
- [India: Digital Personal Data Protection Act 2023](https://www.meity.gov.in/data-protection-framework)
- [FTC: Children's Online Privacy Protection Rule (COPPA)](https://www.ftc.gov/legal-library/browse/rules/childrens-online-privacy-protection-rule-coppa)
- [ICO: Age Appropriate Design Code](https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/childrens-information/childrens-code-guidance-and-resources/)
- [Supabase: monthly active users](https://supabase.com/docs/guides/platform/manage-your-usage/monthly-active-users)
- [Supabase pricing](https://supabase.com/docs/pricing)
- [Auth0 pricing](https://auth0.com/pricing)
- [Clerk pricing](https://clerk.com/pricing)
- [Clerk: new plans (2026-02-05)](https://clerk.com/changelog/2026-02-05-new-plans-more-value)
- [Google Identity Platform pricing](https://cloud.google.com/identity-platform/pricing)
- [Firebase Authentication pricing (Logto)](https://blog.logto.io/firebase-authentication-pricing)
- [Microsoft Entra External ID pricing](https://azure.microsoft.com/pricing/details/microsoft-entra-external-id/)
- [Entra External ID billing model](https://learn.microsoft.com/en-gb/entra/external-id/external-identities-pricing)
- [Skycloak pricing](https://skycloak.io/pricing/)
- [Cloud-IAM pricing](https://cloud-iam.com/pricing)
- [Keycloak pricing (Authgear)](https://www.authgear.com/post/keycloak-pricing)
