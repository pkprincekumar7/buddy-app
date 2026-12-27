# Amazon Cognito for authentication — plan

**Status:** design decided, with the open decisions in 13.1. Nothing here is built yet.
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
be stored in their location's region (zone-sharded in one Global Cluster, or in one cluster per
region; 2.3), and once stg and prod leave `served_from` (`shared/routing.json`; today they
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
| **Disaster recovery** | stg and prod: each pool has a read-only replica in a second region of the same jurisdiction, with failover of managed login (decided 2026-12-20; [section 13](#13-decisions), decision 5) |
| **Feature plan** | **Plus in prod, Essentials in local, dev, sbx and stg** (decided 2026-12-20; [section 13](#13-decisions), decision 1) |
| **Sign-up** | Invite-only in every environment (local, dev, sbx, stg, prod) and every location; no self sign-up anywhere. Google works only for an invited user (decided 2026-12-27; [section 13](#13-decisions), decision 6) |
| **One account per email** | Within a pool, a first Google sign-in joins the existing account with the same verified email (decided 2026-12-21; [section 13](#13-decisions), decision 7) |
| **User ID** | buddy-app's own permanent `uid`, not Cognito's `sub`: every service keys data by `{uid, location}`, and the access token carries the `uid`, so a lost pool can be rebuilt without losing anyone's data (decided 2026-12-27; [section 13](#13-decisions), decision 8; 5.3, 6.6) |
| **Edge and network** | One CloudFront distribution with WAF in front of the app and the API; a regional WAF on each pool in stg and prod; two Lambda@Edge functions (token handler, JWT check); ALBs locked to CloudFront. No API Gateway, identity pools or ALB Cognito action (6.4) |
| **Roles** | None at launch: every caller is a parent. Cognito groups if a role is ever needed (4.12) |
| **Cost** | Essentials: free up to 10,000 monthly active users (MAU), then $0.015 per MAU. Plus: $0.02 per MAU from the first user, and $0.006 per MAU for the replica. Not running an auth service saves about $243 a month in prod ([section 11](#11-pricing)); other providers compared in 11.4 |

```
  Web / mobile
     │  1. pick country → location (remembered on the device)
     │  2. open that location's managed login (OAuth 2.0 code + PKCE)
     ▼
  ┌───────────────── Cognito user pools (one per location) ─────────────────┐
  │ ap-south-1: in · apac · me     eu-west-1: eu     us-east-1: us · br     │
  │ passwords, passkeys, MFA, Google, tokens; WAF (stg, prod); SES; KMS     │
  │ stg and prod replicas: ap-south-2 · eu-central-1 · us-west-2            │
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
  MongoDB Atlas, keyed {location, _id}: Global Cluster zones APAC · EU · AMERICAS (decided),
  or one cluster per region (alternative, 2.3)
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
   5.3), MFA and passkey settings, the password verifier and linked Google identities. **No names,
   phone numbers, address or country.** Those live in the `users` database in the user's region.
4. **Send email from the same region.** Each pool sends through **Amazon SES in its own region**,
   and its replica through SES in the replica's region.
5. **Encrypt each pool with a customer-managed KMS key in its region.** You control the key, and
   CloudTrail logs every use. In stg and prod the key is a multi-Region key, with its replica key in
   the pool's replica region.
6. **Replicate only within the jurisdiction.** In stg and prod each pool has one replica, in a second
   region of the same jurisdiction ([section 13](#13-decisions), decision 5):

   | Primary region | Pools | Replica region | Jurisdiction |
   |---|---|---|---|
   | ap-south-1 (Mumbai) | `in`, `apac`, `me` | ap-south-2 (Hyderabad) | India |
   | eu-west-1 (Ireland) | `eu` | eu-central-1 (Frankfurt) | EU |
   | us-east-1 (N. Virginia) | `us`, `br` | us-west-2 (Oregon) | US |

   local, dev and sbx have no replicas.
7. **No analytics integrations.** Pinpoint analytics would send data to us-east-1.
8. **Protect each pool with AWS WAF in its region (stg and prod).** A regional web ACL on every pool
   covers managed login and the Cognito API; the replica region has an identical web ACL. local, dev
   and sbx run without it (`enable_waf`, 6.1).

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

Per-location storage can take two forms. **Option A, an Atlas Global Cluster** (M30+, one zone per
backend region), is the current decision (`docs/infra-architecture-multi-region.md`, Change 10d).
**Option B, one Atlas cluster per region**, is under consideration; the owner decides between them.
The full comparison, costs and the list of changes for B are in
[production-readiness-review.md](production-readiness-review.md), DB-01, "Option B".

**B becomes simple once this plan is built.** Today auth's collections `email_index`,
`allowed_emails`, `deletions`, `admin_count` and `worker_state` are unsharded and need one global
place, which only a Global Cluster has: `email_index` and `allowed_emails` keep one email unique
across every region, and the others are counted or claimed across all users. This plan removes all
of them (section 7), so B needs no redesign of those collections: each pool keeps email unique
within its location (decision 3), invitations replace the allow-list (4.2), and the `users` service
keeps the deletion record by `{uid, location}` (4.9). Every query then reads one user's `{uid,
location}`, which lives in one region.

| | A: Global Cluster (decided) | B: one cluster per region (alternative) |
|---|---|---|
| Layout | One cluster, zones APAC (`in`, `apac`, `me`), EU (`eu`), AMERICAS (`us`, `br`) | ap-south-1: today's M10 (`in`, `apac`, `me`); eu-west-1: M10 (`eu`); us-east-1: M10 (`us`, `br`), each created in phase 5 |
| Smallest size and cost | M30 per zone, about $1,200+ a month | M10 per region, about $180–210 a month (list prices; check Atlas's pricing) |
| Sizing per region | Per zone, M30 minimum | Fully independent |
| What keeps data in its region | The zone ranges | Which cluster each region's services connect to |

**This plan is the same under both.** The pools, managed login, tokens, the token handler, the
triggers, routing by `iss` and the `{uid, location}` key don't depend on the database. Under B,
four things in this plan change (the infrastructure changes, such as managing the clusters in
Terraform and the files B retires, are in DB-01's "Option B"):

1. **`backend/common/authz.py`** also refuses a token whose location the region doesn't serve (403),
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
| Passwords | Password policy (12+ characters with upper, lower, digit and symbol, or 15+ with no class rules: open, 13.1), password history | Essentials |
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
| Encryption at rest | Customer-managed KMS key | Essentials |

Lambda triggers: **two.** Pre sign-up (4.11), so an email has one account in its pool whether the
user signs in with a password, a passkey or Google; and Pre token generation (v2, Essentials and
Plus), which copies the user's `uid` into the access token (5.3). No other trigger: each one is
custom authentication code to own and defend.

### 3.2 buddy-app

| Responsibility | Where | How |
|---|---|---|
| Location picker | Web and mobile | The first screen asks for the country (`shared/routing.json`; blocked countries aren't listed), maps it to a location, opens that pool's managed login, and remembers the location on the device |
| Web token handler | Lambda@Edge | For the web app only: exchanges the sign-in code, keeps the tokens in `HttpOnly` cookies, refreshes and signs out (5.1) |
| Token checks at the edge | Lambda@Edge | Verifies the Cognito access token and routes by `iss` (section 5) |
| Token checks in each service | `backend/common/authz.py` | Verifies the token again, reads the `uid` claim and the location from `iss`, queries with `{uid, location}` |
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
| One Google OAuth client, with every pool's redirect URL | Per **region**, shared by that region's pools (ap-south-1 serves `in`, `apac` and `me`): SES, the KMS key, the WAF web ACL (stg and prod) and the Pre sign-up and Pre token generation functions |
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
  `GlobalSignOut` with the user's access token, which revokes every refresh token of the user, on
  every device.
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
`GetUser` reports that the user no longer exists, `users` starts the deletion (4.9).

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

### 4.9 Account deletion (GDPR Article 17)

`DELETE /api/v1/users/me`:

1. The `users` service calls `AdminDisableUser` and `AdminUserGlobalSignOut` on the user's pool: no
   new sign-ins, every refresh token revoked, API access ends within 5 minutes.
2. The `users` service writes the ledger entry (below), records the deletion and publishes
   `user.deletion_requested`.
3. Each service deletes its data for `{uid, location}` and publishes `user.data_deleted`.
4. When every service has confirmed, the `users` service calls `AdminDeleteUser` on the user's pool,
   then deletes its own profile.

A stuck deletion resumes from the `users` service's deletion record. Cognito keeps no backups, and
deleting a user also deletes them from the pool's replica, so the Cognito user is gone at step 4.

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
  backup stays erased.

### 4.10 Admin operations

buddy-app has one administrator. They work in the **AWS console or CLI**, signed in with IAM and MFA:

| Task | Cognito action |
|---|---|
| Invite a user (4.2) | `python -m users.invite <location> <email>` (a one-off ECS task: creates the `uid`, then `AdminCreateUser`); `AdminCreateUser` with `MessageAction = RESEND` to resend |
| Withdraw an unused invitation | `python -m users.delete <location> <uid>` (4.9): an invited user has no service data, so it runs `AdminDeleteUser` (only for a user still in `FORCE_CHANGE_PASSWORD` status) and deletes the `invited` record |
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

- **One function per region**, attached to every pool in that region and, in stg and prod, also
  deployed in the replica region (AWS doesn't replicate Lambda functions). Python, in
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
| **Lambda@Edge** | Reads the access token from the `__Host-access` cookie (web) or `Authorization: Bearer` (mobile). Uses AWS's `aws-jwt-verify` library with every pool of the environment. Accepts only access tokens (`token_use = access`) from the environment's app clients (`client_id`), checks signature, expiry and issuer, maps `iss` → location → region, and forwards to that region's ALB. Anything else is a 401. The pools' JWKS are embedded at deploy time (Lambda@Edge has no environment variables); when a token carries a key ID (`kid`) that isn't embedded, `aws-jwt-verify` fetches that pool's JWKS and caches it, so a Cognito key rotation needs no redeploy |
| **Each service** (`backend/common/authz.py`) | Verifies the same token with the pools' JWKS (cached), and reads the `uid` claim (the user id) and the location (from `iss`). Every query includes `{uid, location}`, so a token from one pool can never read another location's data |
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
| `GET /auth/signin?location=<location>` | Sets the `__Host-loc` and `__Host-pkce` cookies (below), then redirects to the location's managed login with `redirect_uri = https://<app-domain>/auth/callback` |
| `GET /auth/callback` | Checks `state`, picks the pool from `__Host-loc`, exchanges the code with the web client's secret and the PKCE verifier, sets `__Host-access` and `__Secure-refresh`, clears `__Host-pkce`, redirects to the app |
| `POST /auth/refresh` | Calls `GetTokensFromRefreshToken` on the location's pool with the refresh cookie (rotation on), and sets the new cookies |
| `POST /auth/signout` | Revokes the refresh token, clears the cookies, redirects to managed login's logout endpoint |

| Cookie | Holds | Attributes | Lifetime |
|---|---|---|---|
| `__Host-access` | Access token | `HttpOnly; Secure; SameSite=Strict; Path=/` | 5 minutes |
| `__Secure-refresh` | Refresh token | `HttpOnly; Secure; SameSite=Strict; Path=/auth/` (sent only to the handler) | 30 days |
| `__Host-loc` | The location | `Secure; SameSite=Lax; Path=/` | 1 year |
| `__Host-pkce` | PKCE verifier and `state` for one sign-in | `HttpOnly; Secure; SameSite=Lax; Path=/` | 10 minutes; cleared by the callback |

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
| Signature keys | `jwt_public_keys`, built in at deploy | Every pool's JWKS, built in at deploy; an unknown `kid` is fetched from that pool's JWKS and cached (`aws-jwt-verify`), so Cognito's key rotation needs no redeploy |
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
  token Cognito issues. The services read it from there, with no lookup. The edge doesn't need it:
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
| `modules/cognito/` | One user pool: feature plan (`user_pool_tier`), deletion protection, password policy, MFA optional (TOTP and email, SMS off), passkeys (relying party ID set to the pool's custom domain), email through SES, customer-managed KMS key, invite-only (`AllowAdminCreateUserOnly`, fixed in the module), the `custom:uid` attribute (String, immutable; custom attributes can't be changed or removed once added), temporary password validity (7 days), threat protection (Plus: full-function mode, user activity logs to CloudWatch Logs), Google identity provider, managed login domain and branding, app clients |
| App clients (per pool) | `web`: confidential (secret used only by the edge token handler, 5.1). `mobile`: public, no secret. `local` (the `local` pools' only client; they have no `web` or `mobile` client): public, no secret, the only client with `localhost` callback and sign-out URLs (6.3, mode 2). All: authorization code + PKCE only, scopes `openid email aws.cognito.signin.user.admin` (the last for 4.4 and 4.7), callback and sign-out URLs, access token 5 min, ID token 5 min, refresh 30 days, refresh-token rotation on, token revocation on, `prevent_user_existence_errors` on; `custom:uid` readable, not writable |
| `infra-live-identity/terraform/` (every environment) | One stack applied per environment and region, like the other stacks: `tfvars/{local,dev,sbx,stg,prod}.tfvars`, state at `terraform-state-files/{app_name}/{env}/identity/{region}/terraform.tfstate`, each environment in its own AWS account and `local` in dev's (6.3). One module call per location of the region (ap-south-1: `in`, `apac`, `me`; eu-west-1: `eu`; us-east-1: `us`, `br`), with the pools' app clients, KMS key, SES, WAF, domains (on the us-east-1 wildcard certificate, section 2), Google provider, the Pre sign-up and Pre token generation triggers, the deletion ledger bucket (4.9), and the web clients' secrets in us-east-1. Writes pool IDs, issuers, client IDs and the deletion ledger bucket's name to SSM. Applied on its own, before the full stack, and never destroyed by the environment workflows or the scheduler (6.2, 6.5) |
| KMS | One symmetric customer-managed key per region for the pools in that region, with a key policy for the Cognito service principal. stg and prod: a multi-Region key, with a replica key in the replica region (2.1, rule 6) |
| Replication (stg and prod) | Enable ap-south-2 in the account (an opt-in region). Multi-Region replication on each pool to its replica region, the multi-Region issuer setting on, and in the replica region: SES identity and DKIM, the WAF web ACL, the KMS replica key and the Plus activity log group (prod). AWS doesn't copy these; Terraform creates them |
| Failover (stg and prod) | A Route 53 health check per pool, given to the pool's managed login domain, so managed login and Google sign-in move to the replica when the primary region fails |
| SES | A verified domain identity with DKIM in each region (`<domain>`; `local-mail.<domain>` for `local`, 6.3), plus a configuration set. In stg and prod, request SES production access in each region before the first invitation: in the SES sandbox, mail reaches only verified addresses. In local, dev and sbx, SES stays in the sandbox, so invitations reach only verified addresses |
| AWS WAF | `enable_waf`, like `infra-live-edge`'s: false in local, dev and sbx, true in stg and prod. When on, one regional web ACL per region, attached to every pool there: AWS managed common rules and IP reputation list, and a rate limit on the sign-in, password-reset and token paths. No CAPTCHA rule on the TOTP registration path. stg starts with the rules in Count mode: run the sign-in flows (invitation, password, passkey, MFA, Google), check the WAF logged none of them, test the rate limit once, then switch to Block. prod keeps Count for its first days, then Block |
| Certificates and DNS | `[<env>-]auth-<location>.<domain>` per pool (section 2), on the us-east-1 `*.<domain>` certificate already in `ACM_CERTIFICATE_ARNS` (no new certificate), with Route 53 alias records in the environment's hosted zone (`HOSTED_ZONE_ID`, the zone in the environment's own account that the edge already writes to; for `local`, dev's) |
| Google | One Google OAuth client per environment (`local` has its own), with that environment's pools' `/oauth2/idpresponse` URLs as redirect URIs. Its secret is in Secrets Manager and set on each pool by Terraform |
| Pre sign-up and Pre token generation triggers | `modules/cognito/functions/pre_signup.py` (4.11) and `modules/cognito/functions/pre_token.py` (5.3, v2 event, adds the `uid` claim): one Lambda function of each per region, attached to every pool there, and in the replica region in stg and prod. Pre sign-up's role: `ListUsers` and `AdminLinkProviderForUser` on that region's pools only; Pre token generation's needs no permissions beyond writing its logs, since the event carries `custom:uid`. Both are in `infra-live-identity` in every environment, because a pool can't sign anyone in without them |
| `infra-live-edge` | Lambda@Edge reads every pool's issuer, JWKS and client IDs (from SSM) and the location → region map. The token handler's paths (`/auth/signin`, `/auth/callback`, `/auth/refresh`, `/auth/signout`) as their own cache behaviour with caching off; the handler's role may read the web clients' secrets, which `infra-live-identity` keeps in Secrets Manager in us-east-1 (6.2). The validator's `jwt_public_keys`, `jwt_issuer` and `jwt_audience` template inputs (`lambda_edge.tf`) and the `jwt_public_keys` variable are removed |
| `services.tf` | Every service gets `COGNITO_ISSUERS` (issuer → location) and the client IDs. Today's token wiring is removed: the `JWT_KEY_ID`, `JWT_PUBLIC_KEYS`, `JWT_ISSUER` and `JWT_AUDIENCE` environment variables (`jwt_environment`), auth's secret keys `JWT_PRIVATE_KEY`, `GOOGLE_CLIENT_ID` and `EMAIL_HMAC_PEPPER` (`secret_keys`), and the `jwt_key_id` and `jwt_public_keys` variables |
| CloudTrail | Cognito and KMS management events are in each account's CloudTrail event history (90 days, every region, no trail needed); a trail keeps them longer where `enable_cloudtrail` is on (stg and prod backend), and is destroyed with the environment (6.2, deferred SEC-09) |

**Per-environment defaults** (`infra-live-identity/terraform/tfvars/`):

| Setting | local | dev | sbx | stg | prod |
|---|---|---|---|---|---|
| AWS account | dev's | dev | sbx | stg | prod |
| `user_pool_tier` | Essentials | Essentials | Essentials | Essentials | Plus |
| `enable_waf` | false | false | false | true | true |
| Replicas and failover | No | No | No | Yes | Yes |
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
the domains, SES identities and KMS keys every day.

| Kept across a destroy (every environment) | Why it has to survive |
|---|---|
| The user pools | The accounts themselves: `sub`, `custom:uid`, email, credentials, MFA, passkeys, Google links |
| Their app clients | The client IDs are built into the mobile app and the edge; a new ID breaks every installed app |
| The web clients' secrets (Secrets Manager) | Paired with their app clients |
| The pools' customer-managed KMS keys | **The pool's data is encrypted with them; a deleted key makes the pool unreadable.** `prevent_destroy`, and the key policy denies `kms:ScheduleKeyDeletion` and `kms:DisableKey` to every role except the account root |
| The managed login custom domains and their DNS records | Passkeys are bound to the domain (relying party ID); the sign-in URLs are built into the apps |
| The Google identity provider on each pool, and the Google client's secret | Linked Google identities and the redirect URLs |
| The Pre sign-up and Pre token generation functions and their roles | Every pool calls them on invitations, first Google sign-ins and every token; without them, sign-in fails (4.11, 5.3) |
| The deletion ledger buckets (4.9) | The only record of deletions made after an Atlas backup was taken; replayed after a restore |
| SES domain identities, DKIM records and configuration sets | Verification and reset emails; DKIM keys and the sending reputation stay stable |
| The AWS WAF web ACLs on the pools (stg and prod) | Managed login stays reachable while the rest of the environment is down, so it stays protected |
| The log groups for Plus user activity logs (prod) | Sign-in audit history, with its retention period |
| The pools' replicas and, in the replica regions, their KMS replica keys, SES identities, WAF web ACLs, trigger functions, log groups and the Route 53 health checks | The disaster-recovery copy of every account (decision 5); a replica key is protected like its primary key |

Each pool, in every environment, also has `deletion_protection = ACTIVE` and Terraform
`prevent_destroy`, so neither a mistaken workflow run nor a console click can delete it.

**Destroyed with the environment and recreated on apply:** Lambda@Edge (it reads the pools' issuers,
JWKS and client IDs from SSM, written by `infra-live-identity`), the services, ALBs, Valkey, SNS and
SQS. A deletion in progress during a destroy loses its in-flight events; the `users` service
resumes it from its deletion record on the next apply (4.9).

**Destroying an environment for good** takes extra steps after the usual destroy: set deletion
protection off in its identity tfvars and apply; lift `prevent_destroy` for that run (it's a literal
in `modules/cognito`, not a variable) or remove the pools and keys from the state; schedule the KMS
keys' deletion as the account root, since the key policy denies it to every other role; empty the
deletion ledger buckets (governance mode lets the account's administrator delete locked objects with
`s3:BypassGovernanceRetention`); then destroy the identity stack.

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

**Mode 1: test mode with a dev-only sign-in form** (for daily work and every automated test)

```
Browser (localhost)
  → dev-only sign-in form (shown only when APP_ENV=local)
  → POST to a dev-only route on the local gateway
  → Moto's Cognito: InitiateAuth (USER_PASSWORD_AUTH) checks the password
  → the route signs Cognito-shaped tokens, with the uid claim, using a local key
  → it sets the same cookies as 5.1 (__Host-access, __Secure-refresh)
  → services check the tokens against that key's JWKS, trusted only when APP_ENV=local
```

- It covers everything after sign-in: cookies, the token checks in every service, routing by
  `iss`, the first-run step (4.8), export, deletion and sign out everywhere. It runs offline and
  fast.
- Test users are created by a seed script that runs `users.invite`'s steps against Moto, as
  `auth.seed` allow-lists an email today. There's no invitation email, Google, passkey or MFA
  screen. Moto doesn't run Lambda triggers, so the dev-only route signs the tokens itself, with the
  `uid` claim from the Moto user's `custom:uid`.
- The mobile stand-in (`frontend-app/e2e-stand-in/`) gets tokens signed the same way, with the `uid`
  claim.
- The e2e scripts (`scripts/e2e/`), Playwright with the stubbed API, Maestro with the stand-in and
  CI all use this mode.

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
  carries the environment (pools, KMS aliases, Lambda functions, SES configuration sets, WAF,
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
   backend instead of its region. The `local` pools have no WAF, replicas or Plus features, as in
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
| **Route 53** | `<app-domain>` → CloudFront. `[<env>-]auth-<location>.<domain>` → each pool's managed login domain (on the us-east-1 wildcard certificate; section 2). Each region's ALB origin name, which CloudFront uses (`infra-live-backend/terraform/dns_internal.tf`). stg and prod: health checks on the `stg-auth-*` and `auth-*` names move managed login to the replica (6.1) |
| **CloudFront** | One distribution, the only public entry to the app and the API, with the four cache behaviours above. Several distributions would mean several app domains and would break routing by `iss` |
| **WAF, two layers** | The CloudFront web ACL protects everything buddy-app serves. Managed login doesn't pass through buddy-app's CloudFront, so in stg and prod each pool also has a regional web ACL (2.1, rule 8) |
| **Lambda@Edge** | Two functions, deployed from us-east-1: the token handler (5.1), which reads the web clients' secrets from Secrets Manager in us-east-1, and the JWT check (5.2) |
| **ALB** | In public subnets, but its security group takes only CloudFront's prefix list and its listener requires `X-Origin-Verify` (as today, `infra-live-backend/terraform/alb.tf`). Path rules from `shared/service-routes.json` |
| **ECS services** | Verify the token again (`backend/common/authz.py`) and query by `{uid, location}`. The `users` service calls the Cognito API (`GlobalSignOut`, `UpdateUserAttributes`, `AdminDeleteUser`, …) over the NAT, or through a `cognito-idp` interface endpoint to keep that traffic off the internet (check that the endpoint supports every call used) |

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
requirement in dev before phase 1.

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
   `AdminCreateUser` with their email, `email_verified = true` and **their existing `custom:uid`**,
   then `AdminDisableUser` for users marked `locked` (4.10), in batches within Cognito's and SES's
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
  backend through step 1; the mobile app has them built in, so it needs a release (13.1, item 4).
- **Tested in dev** as a runbook (phase 4): destroy a pool on purpose, recover it, and sign in as a
  password user and as a Google user.

---

## 7. What gets built

| Area | Work |
|---|---|
| `backend/auth/` | Deleted, with its worker, its `auth` database, its ECS services, routes and tests, `seed.py` and `promote_admin.py`, and the auth worker's change stream that kept the permission cache current (`app/authz_cache.py`, `app/authz_stream.py`) |
| `modules/cognito/functions/pre_signup.py` | The account-linking trigger (4.11), with unit tests for every case |
| `modules/cognito/functions/pre_token.py` | The Pre token generation trigger (v2) that adds the `uid` claim from `custom:uid` (5.3), with unit tests |
| `.github/workflows/terraform-live-all.yml` | A check, in the `regions` job or a new job before `tf-backend`, that each region's identity SSM parameters exist, on apply only; it stops with "apply the identity stack first" if they don't (6.5). It never applies identity |
| `infra-live-backend/terraform/iam.tf` | The `users` task role gets, on the pools of the locations its region serves (every pool of the environment in stg and prod while `served_from` is in force), `AdminCreateUser`, `AdminDeleteUser`, `AdminDisableUser`, `AdminEnableUser`, `AdminUserGlobalSignOut`, `AdminGetUser` and `ListUsers` (4.2, 4.9, 4.10, 6.6), and `s3:PutObject`, `s3:GetObject` and `s3:ListBucket` on those locations' deletion ledger buckets (4.9; each location's entries go to the bucket in its own region, so they're still found after phase 5). The pool ARNs and the bucket name come from the identity stack's SSM parameters (6.5). `GlobalSignOut`, `UpdateUserAttributes`, `VerifyUserAttribute` and `GetUser` use the user's access token and need no IAM permission |
| `infra-live-identity/` and `.github/workflows/terraform-live-identity.yml` | The long-lived identity stack for every environment, `local` included (6.1, 6.2): plan and apply per environment and region, plus the drift workflows; never called by the full-stack destroy or the scheduler. `infra-live-backend` gets no `cognito.tf` |
| `backend/users/` | Owns the profile, consent and adult record, export, deletion orchestration and the inactive-account rule. Routes: `/users/me`, `/users/me/onboarding`, `/users/me/export`, `/users/me/email`, `/users/me/email/verify`, `/users/me/signout-everywhere`, `DELETE /users/me`; the `users.invite`, `users.delete`, `users.lock`, `users.unlock`, `users.recover_pool` and `users.replay_deletions` commands (4.2, 4.9, 4.10, 6.6) |
| `backend/common/authz.py` | Cognito token verification (JWKS per pool), the `uid` claim and location from the token (`403 account_not_linked` without a `uid`), `403 onboarding_required` until 4.8 is done. The permission cache goes: the Valkey `authz:{id}` read in `authz.py` and the fill from `GET /internal/authz/{id}` in `backend/common/internal_client.py`. A locked or deleted user loses access within 5 minutes through Cognito instead (section 5) |
| `backend/common/permissions.py` | The `parent` and `admin` roles and the admin permissions (`accounts:list`, `accounts:lock`, `accounts:role`, `allowed_emails:*`, `profiles:read:any`, `profiles:write:any`, `children:read:any`) are deleted, with the routes that use them, and so is the `user.role_changed` event (`backend/common/events/catalogue.json`). The role table is deleted; every caller is treated as a parent. Each route keeps only the check that the data is the caller's own (`{uid, location}`) |
| `backend/users/countries.py`, `backend/users/countries_data.py` | Country → location and blocked countries, moved from `backend/auth/` (`countries.py` and its data file) for the first-run step (4.8). `node scripts/sync-routing.mjs` writes the data file there (its `outputs` list) |
| Every service | Documents keyed by `{location, uid}`; deletion and export handlers on the internal API |
| `infra-live-edge/functions/jwt-validator-lambda.js.tpl` | `aws-jwt-verify` with every pool; token from the cookie or the `Authorization` header; routing by `iss`; the `Origin` check |
| `infra-live-edge/functions/` (token handler) | `/auth/signin`, `/auth/callback`, `/auth/refresh`, `/auth/signout` (5.1), with unit tests |
| `shared/service-routes.json`, OpenAPI, clients | No `/auth/*` paths; the `users` routes above; `node scripts/sync-gateway.mjs` and `node scripts/sync-api-clients.mjs` |
| `frontend/`, `frontend-app/` | Location picker; web: redirect to managed login and the `/auth/*` handler, no token handling in the page; mobile: Amplify Auth with managed login; both: first-run step, export, delete account, sign out everywhere, change email, MFA and passkey settings (links to managed login). The admin screens and their API clients are deleted (4.10): `frontend/src/pages/AdminAllowedEmails.tsx`, `frontend/src/api/admin.ts`, `frontend-app/src/screens/Admin.tsx`, `frontend-app/src/api/admin.ts` and its test (`frontend-app/src/__tests__/admin.test.ts`) |
| `docker-compose.yml`, `scripts/local-aws-setup.py`, `scripts/local-keys.py` | Moto pools for each location, the dev-only sign-in form; the `auth` and `auth-worker` containers go. `moto-setup` and `local-keys` use `image: superpower-auth:local` (built by `auth`), so they need their own image. `scripts/local-keys.py` stops generating the JWT keys (`jwt_public_keys.json`, from `JWT_PRIVATE_KEY`) and keeps the service-token keys |
| `backend/requirements-test.txt` | Moto's Cognito extra (`cognitoidp`) is added to the `moto[server,sns,sqs,s3]` pin. `local/moto/Dockerfile` reads this line, so the local Moto service gets it too |
| `.github/workflows/terraform-live-backend.yml`, `terraform-live-edge.yml`, `scripts/fill-service-secrets.sh`, GitHub environments | The JWT checks go: the required-value checks for `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEYS` and `EMAIL_HMAC_PEPPER`, "Check JWT_PUBLIC_KEYS holds JWT_PRIVATE_KEY's public key", `TF_VAR_jwt_public_keys` and `TF_VAR_jwt_key_id`, and the auth keys in the secret fill. Removed from each GitHub environment: the `JWT_PRIVATE_KEY` and `EMAIL_HMAC_PEPPER` secrets and the `JWT_PUBLIC_KEYS` and `JWT_KEY_ID` variables. The `GOOGLE_CLIENT_ID` variable stays only if the Cognito Google provider (6.1) reads it |
| `CLAUDE.md` | The local allow-list step (`docker compose exec auth python -m auth.seed`, `LOCAL_ALLOWED_EMAIL`) is replaced by the seed script that runs `users.invite`'s steps against Moto (6.3) |
| Docs | [data-residency.md](data-residency.md) (Cognito rows), [aws-cost-estimate.md](aws-cost-estimate.md), [GLOBAL_ROUTING_MONGO.md](../GLOBAL_ROUTING_MONGO.md) (tokens, flows), [GLOBAL_ROUTING_MONGO_ATLAS.md](../GLOBAL_ROUTING_MONGO_ATLAS.md) (no `auth` collections), [jwt-keys.md](jwt-keys.md) deleted, since buddy-app holds no signing keys; [auth-users-split.md](auth-users-split.md) deleted, since there's no `auth` service; their links removed from `README.md`, `GLOBAL_ROUTING_MONGO.md`, `GLOBAL_ROUTING_MONGO_ATLAS.md`, `CODE_QUALITY_STANDARDS.md`, `backend/CLAUDE.md`, `backend/common/README.md`, `shared/README.md`, `docs/environments.md`, `docs/infra-operations.md`, `docs/api.md`, `docs/ci-cd.md`, `docs/getting-started.md`, `.env.example`, `check.sh`, the workflows and the code comments. `docs/production-readiness-review.md` keeps its references to the `auth` service in its findings |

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
| Data residency | Pool per location in its region, regional SES, regional KMS key, replicas only within the jurisdiction, analytics off (2.1) |
| Availability | stg and prod: a replica per pool with managed login failover (decision 5) |
| Data minimisation | Cognito holds email, credentials, MFA settings, linked Google identities and the `custom:uid` link to the app's data only |
| Encryption | TLS 1.2+ in transit; customer-managed KMS keys at rest |
| Audit trail | CloudTrail for Cognito, KMS and IAM actions (users recorded by `sub`; `custom:uid` maps each `sub` to its `uid`): the event history in every account, and a trail where `enable_cloudtrail` is on (6.1). Plus: user activity logs (sign-ins, risk decisions) in each region's CloudWatch Logs |
| Data subject rights | Export (4.6), email change (4.7), consent record (4.8), deletion (4.9) |
| Processor agreement | Cognito, SES, KMS and WAF are AWS, covered by the AWS GDPR data processing addendum. Google, for Google sign-in |

### 8.1 Cognito claims checked against AWS's pages (2026-12-20)

| Claim | Confirmed? | Detail |
|---|---|---|
| Fits one AWS account per environment | **Yes** | Pools and KMS keys belong to one account and region, so each environment is fully separate. The 10,000-MAU free tier is per account **or per AWS Organization**, so accounts in one Organization share it |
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
| Customer-managed KMS key | **Yes, Essentials and Plus** | Symmetric key in the pool's region; standard KMS charges |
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
| NIST SP 800-63B-4 | Long passwords, breached-password checks, phishing-resistant options, throttling | Passkeys, lockout and WAF; breached-password checks on Plus (prod). **Deviation:** 3.1's policy (12+ characters with upper, lower, digit and symbol) doesn't match Rev 4, which says not to require character classes and asks for 15+ characters when a password is the only factor, as it is while MFA is optional (13.1). To match, set length 15 and turn the class rules off in `modules/cognito` |
| OWASP ASVS (sessions and tokens) | Short-lived tokens checked on every request (signature, issuer, audience, expiry); CSRF defence; secure cookie attributes | 5-minute access tokens checked at the edge and in every service, `client_id` for audience; `SameSite`, `__Host-` prefix and the `Origin` check (5.1) |
| Defence in depth, least privilege | No single layer trusted alone; narrow roles | WAF → edge check → ALB locked to CloudFront → service check → `{uid, location}` on every query; an account per environment; the Pre sign-up trigger's two-action role (4.11); the Pre token generation trigger's role only writes its logs |

Following these standards makes the design audit-ready; it doesn't make buddy-app compliant by itself.
That also needs the evidence and runbooks in section 14, the owner's steps in section 15 and 15.1,
and the deferred findings in 14.4.

---

## 9. Phases

| Phase | Work | Done when |
|---|---|---|
| 0. Decide | [Section 13](#13-decisions) | Done 2026-12-27, except the open decisions in 13.1: MFA, the database layout (2.3), the password policy and the mobile app's pool settings |
| 1. Infrastructure | `modules/cognito`; `infra-live-identity` for local, dev, sbx, stg and prod (`local` in dev's account); KMS, SES (production access in stg and prod), the `custom:uid` attribute and both triggers (`pre_signup.py`, `pre_token.py`), WAF, domains, Google client, replication and failover (stg, prod), SSM, Moto pools; the `infra-live-identity` workflow and the identity check in `terraform-live-all.yml` (6.5); the `<domain>` A record requirement confirmed (6.5) | `terraform plan` clean in every environment; six pools in dev, sbx, stg and prod and three in `local`, each with its domain, KMS key, `custom:uid` attribute and both triggers, Pre sign-up and Pre token generation (and WAF in stg and prod); in stg, each pool replicated and a failover test passed |
| 2. App | Delete `backend/auth`, the permission cache and the admin role (7); move the country tables to `users`; Cognito token checks in `common/authz.py` and Lambda@Edge; `users` routes (first-run step, export, email change, sign out everywhere, deletion); `{location, uid}` keys in every service; the `users.invite`, `users.delete`, `users.lock`, `users.unlock`, `users.recover_pool` and `users.replay_deletions` commands; the web token handler (5.1); location picker in both apps, Amplify in the mobile app | Unit and e2e tests pass on Moto; dev invitation, sign-in, export and deletion work in every location |
| 3. MFA, passkeys, Google | MFA and passkeys on in every pool; Google sign-in in every pool, for invited users only, with the Pre sign-up trigger in place since phase 1 (4.2, 4.11); app settings screens | Playwright and Maestro flows for each in dev, including Google linking to an invited account and refusing an uninvited one (4.11) |
| 4. Compliance evidence | Security Hub, AWS Config, Audit Manager, runbooks ([section 14](#14-compliance-ownership)), including the pool-recovery runbook (6.6) | Security Hub shows no unexplained failures; prod threat protection in full-function mode; each runbook exists; a pool destroyed in dev on purpose recovered with every user's data |
| 5. Per-location storage | The Global Cluster (option A) or the eu-west-1 and us-east-1 clusters with the moved `eu`, `us` and `br` data (option B, 2.3); remove stg and prod from `served_from`; the edge routes each location to its region | Every location's API calls are handled, and its data stored, in its own region |

---

## 10. Risks

| Risk | Mitigation |
|---|---|
| **Lock-in:** credentials can't be exported | Accepted. Leaving Cognito would mean every user sets a new password or passkey |
| Destroying a pool or its KMS key deletes its users | Every environment: `infra-live-identity`, never destroyed by the workflows; deletion protection, `prevent_destroy` and a key policy that denies key deletion (6.2). If a pool is lost anyway, the data stays under each `uid` and `users.recover_pool` re-invites everyone (6.6); credentials and sessions are lost |
| Users pick the wrong location | The country picker maps to a location; "Signed up in another region?" on the sign-in screen; the country is validated in the first-run step |
| Same email in two locations | Two separate accounts by design (decision 3); the screens in 4.1 keep people in their location; the administrator deletes an unwanted second account (4.9) |
| Cognito API and managed login rate limits | Check Service Quotas in each region before the first invitation; raise them for the expected invitation and sign-in rate as the user count grows |
| Cost grows with users | A billing alarm on Cognito in each account; volume pricing from AWS before 1M MAU; alternatives in 11.4 |
| Moto doesn't cover managed login, passkeys or Plus features | Managed login and passkeys tested in dev and by hand in mode 2 (6.3); Plus features first seen in prod's audit-only period (14.3) |
| The Pre token generation trigger is on every token | A failure, timeout or throttle stops every sign-in and refresh in that region. Keep it tiny (it copies one attribute), alarm on its errors and throttles, and check Lambda concurrency in each region |
| Access stays valid up to 5 minutes after revocation | Accepted. That's the shortest access-token lifetime Cognito allows |
| Refresh-token reuse goes undetected | Today's `auth` service revokes a token's whole family and alarms when an old refresh token is reused (production-readiness-review.md, AUTH-02). Cognito's documentation describes its rotation invalidating the old token (after a grace period), but not revoking the whole family when an old token is reused, so whoever refreshes first with a stolen refresh token gets a new, valid chain that lasts until it expires or a global sign-out, and the other party (often the real owner) is the one signed out. Mitigated by `HttpOnly` cookies scoped to `/auth/` (web), the Keychain or Keystore (mobile), and on Plus, adaptive authentication and activity logs. Confirm Cognito's behaviour in dev |
| Session theft on the web | Tokens only in `HttpOnly` cookies (5.1), `SameSite=Strict`, `Origin` check, strict Content Security Policy |
| Primary region of a pool fails (stg and prod) | Managed login fails over to the same-jurisdiction replica (2.1, rule 6); sign-in, Google sign-in and refresh keep working |
| The replica is read-only | During a failover, sign-up, password and email changes, MFA and passkey setup and account deletion wait for the primary. The `users` service retries the Cognito step of a deletion from its deletion record (4.9) |
| TOTP MFA isn't supported in the replica region | During a failover, users with TOTP sign in with a passkey or an email code; every user who turns on TOTP is also offered email codes |
| Tokens issued in the replica region | Prove in stg, with a failover test, that the edge and the services accept them (issuer, client IDs and JWKS) before prod gets its replicas |
| Replica region not enabled | ap-south-2 is an opt-in region: enable it in the stg and prod accounts in phase 1. All three replica regions support replication (checked 2026-12-21) |
| The linking trigger is authentication code buddy-app owns | Small, one function, unit-tested for every case in 4.11; links only verified emails on both sides; least-privilege role |
| The token handler is code buddy-app owns | Small (four paths), unit-tested, based on AWS's published pattern; reviewed like the rest of the edge |

---

## 11. Pricing

### 11.1 Cognito per-MAU charges (AWS pricing page, 2026-12)

| Feature plan | Free | Price above the free tier |
|---|---|---|
| Lite | 10,000 MAU | Not used: it lacks passkeys, refresh-token rotation and customer-managed keys |
| Essentials | 10,000 MAU | $0.015 per MAU |
| Plus | None | $0.02 per MAU, from the first user |

- The free tier is per AWS account or per AWS Organization, and doesn't expire.
- **Google users count the same as password users** (social sign-in shares the free tier and price).
- **Six pools cost the same as one:** a user is in one pool, so they're counted once.
- A user counts as active in a month when they sign up, sign in or refresh tokens in it.
- **Multi-Region replication** adds $0.0045 per MAU per replica region on Essentials and $0.006 on
  Plus. A user who signs in in both regions is counted once.

### 11.2 Effect on prod's monthly bill

The prod estimate in [aws-cost-estimate.md](aws-cost-estimate.md) includes an auth service: 3 auth
tasks at 2 vCPU / 4 GB ($224) and an auth worker ($19), **$243 a month**. This plan doesn't run them:

| Prod MAU | 1K | 10K | 100K | 1M | 10M | 100M |
|---|---|---|---|---|---|---|
| Grand total in `aws-cost-estimate.md` (with an auth service) | $1,751 | $1,759 | $1,875 | $3,223 | $17,336 | $155,862 |
| Without the auth service | −$243 | −$243 | −$243 | −$243 | −$243 | −$243 |
| + Cognito Essentials | $0 | $0 | $1,350 | $14,850 | $149,850 | $1,499,850 |
| **Total with Essentials** | **$1,508** | **$1,516** | **$2,982** | **$17,830** | **$166,943** | **$1,655,469** |
| Change | −14% | −14% | +59% | +453% | +863% | +962% |
| + Cognito Plus instead | $20 | $200 | $2,000 | $20,000 | $200,000 | $2,000,000 |
| **Total with Plus** | **$1,528** | **$1,716** | **$3,632** | **$22,980** | **$217,093** | **$2,155,619** |
| Change | −13% | −2% | +94% | +613% | +1,152% | +1,283% |
| + Replica on Plus (one region) | $6 | $60 | $600 | $6,000 | $60,000 | $600,000 |
| **Total with Plus and a replica** | **$1,534** | **$1,776** | **$4,232** | **$28,980** | **$277,093** | **$2,755,619** |
| Change | −12% | +1% | +126% | +799% | +1,498% | +1,668% |

Formulas: Essentials = (MAU − 10,000) × $0.015; Plus = MAU × $0.02; replica on Plus = MAU × $0.006
per replica region. **Prod's bill is the "Total with Plus and a replica" row** (decisions 1 and 5).
These rows leave out identity's fixed costs, about $63 a month in prod (11.3).

- **Up to about 10,000 users the bill goes down, or rises by about 5% at 10,000 users with
  identity's fixed costs,** even on Plus with a replica, because there's no auth service.
- **Above about 100,000 users Cognito is the largest line.** At 1M MAU, Cognito Plus with a replica
  ($26,000) is about 9 times the rest of the infrastructure ($2,980). Ask AWS for volume pricing
  before that scale.
- local, dev, sbx and stg on Essentials stay inside the free tier; stg's replica adds a few
  dollars (11.3).

### 11.3 Other costs

| Item | Cost | Notes |
|---|---|---|
| Amazon SES | $0.10 per 1,000 emails | Verification, reset, email codes. ~2 emails per MAU a month: 100K MAU ≈ $20 |
| AWS WAF on the pools | $5 per web ACL + $1 per rule a month, + $0.60 per million requests | stg and prod only (`enable_waf`, 6.1). One web ACL per region: 3 × (~$5 + ~$3) ≈ $24 a month in stg and in prod (the primary regions), plus requests |
| KMS keys for the pools | $1 per key a month, plus requests | 3 regions = ~$3 per environment (`local`: ~$1); stg and prod add 3 replica keys, ~$3 more |
| Replica regions (stg and prod) | WAF and SES as above | A second set of 3 web ACLs, ~$24 a month; Route 53 health checks, $0.50 a month each for an AWS endpoint, 6 per environment: $3 |
| Replication on stg (Essentials) | $0.0045 per MAU | stg's MAU is small: a few dollars a month |
| Custom domains | No new certificate (the wildcard); Route 53 alias records free | Six per environment, three for `local` |
| SMS | Off | Not used |
| Pre sign-up trigger | Under $1 a month | Runs once per invitation or first Google sign-in; inside the Lambda free tier at small scale |
| Pre token generation trigger | $0.20 per million requests, plus duration | Runs on every token Cognito issues, about 12 an hour of active use per user with 5-minute access tokens: inside the Lambda free tier at test volumes, a few dollars a month at 100,000 MAU |
| Deletion ledger (S3, 4.9) | $0.023 per GB a month, plus requests; Object Lock costs nothing extra | One tiny object per deletion, one bucket per region: cents a month |
| Secrets Manager | $0.40 per secret a month | The Google client's secret in each region, and in every environment but `local` the six web clients' secrets in us-east-1 (6.1, 6.4) |

**Fixed identity cost per environment** (list prices, before per-MAU charges; every identity stack
stays up all month, 6.2):

| Environment | Pools and regions | KMS | WAF | Route 53 health checks | Secrets | Logs, Lambda, S3 | **About a month** |
|---|---|---|---|---|---|---|---|
| local | 3, ap-south-1 | $1 | — | — | $0.40 | <$1 | **$2** |
| dev | 6, three regions | $3 | — | — | $3.60 | <$2 | **$7–9** |
| sbx | 6, three regions | $3 | — | — | $3.60 | <$2 | **$7–9** |
| stg | 6, three regions + replicas | $6 | $48 | $3 | $3.60 | ~$2 | **$63** |
| prod | 6, three regions + replicas | $6 | $48 | $3 | $3.60 | ~$2 | **$63** |
| **All five** | | | | | | | **About $145** |

- **WAF:** 6 web ACLs in stg and prod (3 regions and 3 replica regions) at about $8 each (one web
  ACL and three rules), plus $0.60 per million requests.
- **Secrets:** three Google client secrets ($1.20) and six web client secrets ($2.40); `local` has
  one Google secret and no web clients.
- **Per-MAU charges come on top:** Essentials is free under 10,000 MAU, so local, dev, sbx and stg
  pay none at test volumes, apart from stg's replication ($0.0045 per MAU, a few dollars). prod's
  Plus and replica charges are the rows in 11.2, which leave out these fixed costs; add about $63.
- prod's Plus user activity logs add CloudWatch Logs ingestion and storage, which grow with sign-ins.

### 11.4 Compared with other providers (checked 2026-12-21)

Vendors' pricing pages and secondary sources. Figures marked ~ are estimates; Entra's rate above
50,000 MAU and Firebase's rate above 1M MAU weren't shown on the vendors' pages.

| Provider | Free | Paid |
|---|---|---|
| Cognito Essentials | 10,000 MAU | $0.015 per MAU |
| **Cognito Plus + replica (this plan, prod)** | None | $0.02 per MAU + $0.006 per MAU for the replica |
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
| **Cognito Plus + replica** | $260 | $2,600 | $26,000 | $260,000 |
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
and it runs in buddy-app's own AWS accounts. At 1M MAU, Cognito Plus with a replica ($26,000) costs
about 6 times Firebase, 9 times Supabase and more than 10 times self-hosted Keycloak; before that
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
- **stg** mirrors prod's setup, replicas, WAF and invite-only included, on Essentials. The Plus-only
  checks (compromised credentials, adaptive authentication, activity logs) are first seen in prod,
  during its two-week audit-only period (14.3).

---

## 13. Decisions

1. **Feature plan — decided 2026-12-20: Plus in prod, Essentials in local, dev, sbx and stg.** Plus
   is the most Cognito can do for compliance: compromised-credential detection, risk-based sign-in,
   sign-in event logs, and Security Hub's Cognito.1 check passes in prod. The non-production pools
   stay inside the free tier, with Cognito.1 suppressed there (14.3). Prod cost: the "Total with
   Plus and a replica" row in 11.2. The tier is the `user_pool_tier` variable of `modules/cognito`,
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
   with their app clients, KMS keys, domains, SES, WAF, Google provider, Pre sign-up and Pre token
   generation triggers, the deletion ledger, activity logs and replicas, in a per-environment
   `infra-live-identity` stack (6.1, 6.2): local (in dev's account), dev, sbx, stg and prod.
   Destroying an environment for good also destroys its identity stack, as a separate step.
5. **Disaster recovery — decided 2026-12-20: a same-jurisdiction replica for every stg and prod
   pool** (2.1, rule 6): ap-south-1 to ap-south-2, eu-west-1 to eu-central-1, us-east-1 to
   us-west-2. No data leaves its jurisdiction. Managed login fails over through a Route 53 health
   check. The replica is read-only and doesn't support TOTP MFA (section 10). The pools' keys are
   multi-Region KMS keys. local, dev and sbx have no replicas. Prod cost: the "Total with Plus and a
   replica" row in 11.2.
6. **Sign-up — decided 2026-12-27: invite-only in every environment.** Every pool in local, dev,
   sbx, stg and prod is invite-only (4.2), with no self sign-up; Google works only for an invited
   user (4.11). The administrator invites each user with `users.invite` (4.2); there's no allow-list
   collection and no sign-up code in buddy-app.
   - **Before the first invitation in prod:** invitees are real users, so GDPR applies in full. The
     privacy notice, processor agreements and records of processing (PRIV-03), the DPIA and the
     breach runbook exist (section 15). For `eu`, the EU representative is appointed (Article 27),
     with a UK representative too if UK users are invited (UK GDPR Article 27; Switzerland's revised
     FADP can also require one), and, while `served_from` is in force, Standard Contractual Clauses
     and a transfer risk assessment cover EU data in ap-south-1 (Articles 44–49).
7. **Google and password accounts with the same email — decided 2026-12-21: linked by a Pre sign-up
   trigger** (4.11). A first Google sign-in joins the invited account with the same verified email,
   and a Google sign-in with no invited account is refused (decision 6). One account, one `uid` and
   one set of data per email in each pool. The cost is one small function per region.
8. **User ID — decided 2026-12-27: buddy-app's own `uid`, not Cognito's `sub`** (5.3). Every service
   keys data by `{uid, location}`; `users` creates the `uid` at invitation, Cognito stores it as the
   immutable `custom:uid` and the Pre token generation trigger puts it in the access token. A lost
   pool is rebuilt from `users` (6.6), and leaving Cognito needs no ID map (13.3). The cost is a
   second trigger per region.

### 13.1 Open decisions

1. **MFA: optional or required.** The pools have MFA optional (6.1): users may add TOTP, email codes
   or a passkey. That's usual for consumer apps, and in prod adaptive authentication (Plus) asks for
   MFA when a sign-in looks risky. But the accounts hold children's data, so decide on purpose:
   - **Optional** (the pools' setting in 6.1), with a strong prompt to add a passkey after the first
     sign-in;
   - **Required for every user** (`mfa_configuration = ON`), at the cost of a harder first sign-in;
   - **Passkey or MFA required** for every user after the first sign-in.

   Before choosing, check in dev how Cognito combines required MFA with passwordless sign-in
   (passkeys and email codes): which sign-in methods a pool still offers, and whether a passkey
   counts as the second factor.

   Whatever is chosen, every user who sets up TOTP is also offered email codes, since the replica
   region doesn't support TOTP (section 10).
2. **Database layout: keep option A (Global Cluster, the current decision) or switch to option B
   (one cluster per region).** Needed before phase 5; see 2.3 and production-readiness-review.md
   DB-01.
3. **Password policy.** 3.1 asks for 12+ characters with character classes; NIST SP 800-63B-4
   asks for 15+ with no class rules while a password can be the only factor (8.2). Pick one before
   phase 1 builds `modules/cognito`.
4. **Mobile app's pool settings: built in or fetched.** The app has each location's pool and client
   IDs built in, so recreated app clients (6.6) need a release. Reading them at start-up from a
   small config file the frontend deploy publishes would avoid that; decide before phase 2.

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
| Availability | buddy-app's | Regional, under AWS's SLA; the replica covers managed login in stg and prod (decision 5) | Cognito |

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

Cognito's, KMS's, SES's and WAF's servers, storage, encryption, patching, physical security, network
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
| Residency | Pool per location, regional SES and KMS, WAF in stg and prod, replicas only within the jurisdiction | 2.1 |
| Resilience | stg and prod: a replica per pool, failover tested in stg | 6.1, section 10 |
| Data subject rights | Export, email change, consent record, deletion, inactive accounts | 4.6–4.9, section 15 |
| Logging | CloudTrail event history in every account, a trail in stg and prod; Plus activity logs; retention set | CloudTrail design is deferred (SEC-09) |
| Change management | Every change through Terraform and CI with plans and tests | `.github/workflows`, `check.sh` |
| Vulnerability management | Dependency and image scanning (SBOMs, Trivy, CodeQL); patching the token-check libraries | Existing CI |
| Backup and teardown | Every environment's pools, and stg's and prod's replicas, excluded from destroy (`infra-live-identity`); Atlas backups in-region; the deletion ledger with Object Lock (4.9); pool recovery from `users` (6.6) | 4.9, 6.2, 6.6, `infra-operations.md` |
| Incident response | Breach runbook with the GDPR 72-hour clock (section 15, Article 33) | Runbook |
| Access reviews | Quarterly review of IAM users and roles and the GitHub admin | Runbook |
| Vendor management | AWS, MongoDB Atlas, Google, the AI providers: agreements and reports on file | Owner (PRIV-03) |

### 14.3 Prove it continuously

| Tool | What it does | Setup |
|---|---|---|
| **AWS Security Hub** | Automatic checks against the AWS Foundational Security Best Practices standard (Cognito, KMS, IAM, S3, ECS and more) | Every account, in every region the app uses (replica regions included), in Terraform |
| **AWS Config** | Records configuration and runs the rules behind Security Hub's checks | Enabled with Security Hub |
| **AWS Audit Manager** | Prebuilt SOC 2, GDPR and ISO 27001 frameworks; evidence from CloudTrail, Config and Security Hub | Per region. Its SOC 2 framework automates 15 of 61 controls; the other 46 need uploaded evidence |
| AWS Artifact | AWS's reports and agreements (the GDPR data processing addendum) | Download yearly, or when an auditor asks |
| Optional: Vanta or Drata | Evidence collection, policies, audit workflow | Paid; worth it once an audit is booked |

Security Hub, Config and Audit Manager charge by usage; add their lines to `aws-cost-estimate.md`
before enabling them in prod. Artifact is free.

**Security Hub check Cognito.1** requires threat protection in full-function enforcement mode.

- **prod (Plus):** run threat protection in audit-only mode for two weeks from the first invitation,
  as AWS advises, then switch to full function. Cognito.1 passes from then on; until the switch,
  record the audit-only period as a dated exception.
- **local, dev, sbx and stg (Essentials):** suppress Cognito.1 with the note "non-production, Essentials
  by design".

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
| 5(1)(e) Storage limitation | Don't keep data longer than needed | ✅ The `users` worker emails a warning after 23 months without activity and runs the deletion (4.9) at 24 months. 📋 State the 24-month period in the privacy policy |
| 6, 7 Lawful basis and consent | A basis for each purpose; consent provable | ✅ Consent record (4.8). 📋 The basis per purpose (contract for the account, consent for child data and AI generation) |
| 8 Children | Parental responsibility for a child's data | ✅ Adult and parent confirmation (4.8). Children have no accounts, so Cognito holds no child data |
| 12–14 Transparency | Privacy notice | 📋 PRIV-03. List Cognito, SES, KMS and WAF, each region and replica region, and Google sign-in |
| 15, 20 Access and portability | Copy of the data, machine-readable | ✅ Account export (4.6) |
| 16 Rectification | Correct the data | ✅ Email change in Cognito (4.7); names in the `users` profile |
| 17 Erasure | Delete on request | ✅ Deletion across services and Cognito (4.9). Cognito keeps no backups, and the deletion reaches the pool's replica. Atlas backups keep deleted data until they expire; state that period in the privacy policy. After a restore, the deletion ledger is replayed (`users.replay_deletions`, 4.9), so an erased user stays erased; the ledger keeps only the `uid`, location and time, for the backups' retention period |
| 18, 21 Restriction and objection | Stop processing on request | ✅ `users.lock` restricts the account and records it (4.10). 📋 A short runbook for handling the request |
| 25 Privacy by design | Built in, not bolted on | ✅ Pool per jurisdiction, credentials only in Cognito, no global email index, `uid` in logs |
| 27 EU representative | Needed with no EU establishment but EU users | 📋 Appoint one before the first `eu` invitation in prod (decision 6), unless the business sets up in the EU. The `eu` location also holds UK users, who need a UK representative (UK GDPR Article 27), and Swiss users, for whom the revised FADP can require one (15.1) |
| 28 Processors | Agreement with every processor | ✅ AWS's GDPR data processing addendum covers Cognito, SES, KMS and WAF. 📋 Google (sign-in) and the AI providers (PRIV-03) |
| 30 Records of processing | Written register | 📋 Rows for Cognito, SES, KMS and WAF per region and replica region, and Google sign-in |
| 32 Security | Appropriate technical measures | ✅ Managed login, MFA, passkeys, short-lived tokens, rotation, KMS encryption, WAF, least privilege. Plus adds risk-based sign-in and leaked-credential checks. Article 32(1)(b)–(c) availability and resilience: a same-jurisdiction replica per pool |
| 33, 34 Breach notification | Tell the regulator within 72 hours | 📋 A breach runbook: detection (GuardDuty, CloudTrail, Plus activity logs, WAF and sign-in failure alarms), who decides, the regulator per location, the user notice |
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
