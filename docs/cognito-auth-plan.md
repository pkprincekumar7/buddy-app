# Amazon Cognito for authentication — plan

**Status:** design decided (2026-12-21); updated 2026-12-27 with the per-region database option
(2.3), what's central and what's per location (3.3), roles through Cognito groups (4.12), the edge
check's changes (5.2), the edge and network layout (6.4), the standards it follows (8.2), the open
decisions on MFA, database layout and password policy (13.1) and children's-data laws beyond GDPR (15.1). Nothing here is built yet. The
production-readiness findings it replaces are marked in
[production-readiness-review.md](production-readiness-review.md).

buddy-app uses Amazon Cognito for **all** of its sign-up, sign-in, MFA, passkeys, Google sign-in,
password reset and tokens. buddy-app stores no passwords, signs no tokens and keeps no sessions. Its
only authentication code is a small web token handler at the edge (5.1), which keeps the web app's
Cognito tokens in `HttpOnly` cookies, and a Pre sign-up trigger that keeps one account per email
(4.11). The app also does what Cognito can't: data subject rights across its own databases, the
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
| **How a request finds its region** | The token's issuer (`iss`) is its user pool, and each pool belongs to one location and region. Lambda@Edge routes by `iss`. No custom claims |
| **What the app still owns** | The web token handler at the edge (`HttpOnly` cookies, 5.1), the account-linking trigger (4.11), consent and adult confirmation, account export, account deletion across the services (orchestrated by `users`), and checking tokens at the edge and in each service |
| **Not built** | No `auth` service or worker, no email index, no sessions collection, no allow-list collection, no JWT signing keys, no login throttle, no Google token verification, no permission cache, no admin role |
| **Disaster recovery** | stg and prod: each pool has a read-only replica in a second region of the same jurisdiction, with failover of managed login (decided 2026-12-20; [section 13](#13-decisions), decision 5) |
| **Feature plan** | **Plus in prod, Essentials in dev, sbx and stg** (decided 2026-12-20; [section 13](#13-decisions), decision 1) |
| **Sign-up at launch** | stg and prod: invite-only in every location; each location opens to self sign-up on its own (decided 2026-12-20; [section 13](#13-decisions), decision 6) |
| **One account per email** | Within a pool, a first Google sign-in joins the existing account with the same verified email (decided 2026-12-21; [section 13](#13-decisions), decision 7) |
| **Edge and network** | One CloudFront distribution with WAF in front of the app and the API; a regional WAF on each pool; two Lambda@Edge functions (token handler, JWT check); ALBs locked to CloudFront. No API Gateway, identity pools or ALB Cognito action (6.4) |
| **Roles** | None at launch: every caller is a parent. Cognito groups if a role is ever needed (4.12) |
| **Cost** | Essentials: free up to 10,000 monthly active users (MAU), then $0.015 per MAU. Plus: $0.02 per MAU from the first user, and $0.006 per MAU for the replica. Not running an auth service saves about $243 a month in prod ([section 11](#11-pricing)); other providers compared in 11.4 |

```
  Web / mobile
     │  1. pick country → location (remembered on the device)
     │  2. open that location's managed login (OAuth 2.0 code + PKCE)
     ▼
  ┌───────────────── Cognito user pools (one per location) ─────────────────┐
  │ ap-south-1: in · apac · me     eu-west-1: eu     us-east-1: us · br     │
  │ passwords, passkeys, MFA, Google, tokens; AWS WAF; regional SES; KMS    │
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
     verify the token again; query with {sub, location}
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
| `in` | ap-south-1 | `buddy-<env>-in` | `auth-in.<domain>` | APAC |
| `apac` | ap-south-1 | `buddy-<env>-apac` | `auth-apac.<domain>` | APAC |
| `me` | ap-south-1 | `buddy-<env>-me` | `auth-me.<domain>` | APAC |
| `eu` | eu-west-1 | `buddy-<env>-eu` | `auth-eu.<domain>` | EU |
| `us` | us-east-1 | `buddy-<env>-us` | `auth-us.<domain>` | AMERICAS |
| `br` | us-east-1 | `buddy-<env>-br` | `auth-br.<domain>` | AMERICAS |

A pool per location, not per region, means the pool *is* the location. The issuer in every token
then tells the edge and the services the user's location, with no custom attribute and no token
customisation. Cognito charges per monthly active user, not per pool, and each user is in one pool,
so six pools cost the same as one.

### 2.1 Residency rules

1. **Generate the pools from `routing.json`.** Terraform reads `shared/routing.json` (`regions` and
   their `locations`), the same way `infra-live-edge/terraform/routing.tf` does. A new location there
   is a new pool.
2. **A user stays in their pool for life.** Cognito can't export password verifiers or passkeys, so
   a user can't be copied to another pool. This matches the rule that `location` never changes
   (`GLOBAL_ROUTING_MONGO.md` 3.3).
3. **Store as little as possible in Cognito:** email, `email_verified`, MFA and passkey settings, the
   password verifier and linked Google identities. **No names, phone numbers, address or country.**
   Those live in the `users` database in the user's region.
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

   dev and sbx have no replicas.
7. **No analytics integrations.** Pinpoint analytics would send data to us-east-1.
8. **Protect each pool with AWS WAF in its region.** A regional web ACL on every pool covers managed
   login and the Cognito API; the replica region has an identical web ACL.

### 2.2 While `served_from` keeps stg and prod in ap-south-1

stg and prod serve every location's API calls from ap-south-1 (`served_from`, DEC-01) until
per-location storage exists (2.3). The user pools are in their own regions from the start, so:

- **Credentials go straight from the user's device to their pool.** An EU user signs in at
  `auth-eu.<domain>` in eu-west-1. Their password, passkey and MFA codes never reach ap-south-1.
- **API calls** reach ap-south-1, as every other piece of data does while `served_from` is in force
  ([data-residency.md](data-residency.md)).
- When stg and prod leave `served_from`, the edge routes each location to its own region. The pools
  need no change.

### 2.3 Database layout: two options

Per-location storage can take two forms. **Option A, an Atlas Global Cluster** (M30+, one zone per
backend region), is the decision today (`docs/infra-architecture-multi-region.md`, Change 10d).
**Option B, one Atlas cluster per region**, is under consideration; the owner decides between them.
The full comparison, costs and the list of changes for B are in
[production-readiness-review.md](production-readiness-review.md), DB-01, "Option B".

**B becomes simple once this plan is built.** Today auth's collections `email_index`,
`allowed_emails`, `deletions`, `admin_count` and `worker_state` are unsharded and need one global
place, which only a Global Cluster has: `email_index` and `allowed_emails` keep one email unique
across every region, and the others are counted or claimed across all users. This plan removes all
of them (section 7), so B needs no redesign of those collections: each pool keeps email unique within its location (decision 3), invitations
replace the allow-list (4.2), and the `users` service keeps the deletion record by
`{sub, location}` (4.9). Every query then reads one user's `{sub, location}`, which lives in one
region.

| | A: Global Cluster (decided) | B: one cluster per region (alternative) |
|---|---|---|
| Layout | One cluster, zones APAC (`in`, `apac`, `me`), EU (`eu`), AMERICAS (`us`, `br`) | ap-south-1: today's M10 (`in`, `apac`, `me`); eu-west-1: M10 (`eu`); us-east-1: M10 (`us`, `br`), each created when its first location opens |
| Smallest size and cost | M30 per zone, about $1,200+ a month | M10 per region, about $180–210 a month (list prices; check Atlas's pricing) |
| Sizing per region | Per zone, M30 minimum | Fully independent |
| What keeps data in its region | The zone ranges | Which cluster each region's services connect to |

**This plan is the same under both.** The pools, managed login, tokens, the token handler, the Pre
sign-up trigger, routing by `iss` and the `{sub, location}` key don't depend on the database. Under B,
four things in this plan change (the infrastructure changes, such as managing the clusters in
Terraform and the files B retires, are in DB-01's "Option B"):

1. **`backend/common/authz.py`** also refuses a token whose location the region doesn't serve (403),
   since a request in the wrong region would otherwise write into the wrong cluster. Under A, such a
   write still lands in the right zone.
2. **`users.delete <location> <sub>`** (4.10) runs as a one-off task in the user's region.
3. **Phase 5** (section 9) creates the eu-west-1 and us-east-1 clusters instead of a Global Cluster,
   and moves the `eu`, `us` and `br` users' documents, and their uploads in the ap-south-1 uploads
   bucket, written while `served_from` was in force, to their region. `eu` stays invite-only until
   phase 5 (decision 6), so little of its data needs moving. `us` and `br` may open to self sign-up
   after phase 4, before phase 5; under B, either keep them invite-only until phase 5 as well, or plan
   for a larger move. The move needs a cutover: copy, then pause those locations' writes (or run a
   final catch-up copy) while the edge switches them to their region, so nothing written in
   ap-south-1 during the copy is lost.
4. **Each region's capacity** (`mongodb_connection_budget`, `max_capacity`, `mongodb_max_pool_size`)
   needs per-region values, because each cluster has its own connection limit.

---

## 3. Who does what

### 3.1 Cognito

| Capability | Cognito feature | Lowest plan with it |
|---|---|---|
| Sign-up and sign-in pages | Managed login, branded with the managed login branding editor | Essentials |
| Passwords | Password policy (length 12+, upper, lower, digit, symbol), password history | Essentials |
| Passwordless | Passkeys (up to 20 per user) and email one-time codes | Essentials |
| MFA | Authenticator app (TOTP) and email codes. SMS off | TOTP: Lite; email codes: Essentials |
| Google sign-in | Google as a social identity provider on every pool, shown on managed login | Lite |
| Email verification, password reset, email change | Built in, sent by the pool's regional SES | Lite |
| Tokens | ID, access and refresh tokens, signed by Cognito. Access token 5 minutes, refresh 30 days, refresh-token rotation, token revocation | Rotation: Essentials |
| Sign-out | Global sign-out and token revocation | Lite |
| Lockout and throttling | Built-in lockout after repeated failures; AWS WAF on the pool | Lite |
| Compromised-credential detection | Blocks sign-up, sign-in and password change with leaked credentials | **Plus** |
| Risk-based sign-in | Adaptive authentication: more checks or a block for risky sign-ins | **Plus** |
| Sign-in event logs | User activity logs exported to CloudWatch Logs or S3 in the pool's region | **Plus** |
| Encryption at rest | Customer-managed KMS key | Essentials |

Lambda triggers: **one, Pre sign-up** (4.11), so an email has one account in its pool whether the
user signs in with a password, a passkey or Google. No other trigger: each one is custom
authentication code to own and defend.

### 3.2 buddy-app

| Responsibility | Where | How |
|---|---|---|
| Location picker | Web and mobile | The first screen asks for the country (`shared/routing.json`; blocked countries aren't listed), maps it to a location, opens that pool's managed login, and remembers the location on the device |
| Web token handler | Lambda@Edge | For the web app only: exchanges the sign-in code, keeps the tokens in `HttpOnly` cookies, refreshes and signs out (5.1) |
| Token checks at the edge | Lambda@Edge | Verifies the Cognito access token and routes by `iss` (section 5) |
| Token checks in each service | `backend/common/authz.py` | Verifies the token again, reads `sub` and the location from `iss`, queries with `{sub, location}` |
| Consent and adult confirmation | `users` service | First-run step after the first sign-in (4.8) |
| Account export | `users` service | 4.6 |
| Account settings | `users` service | Email change and sign out everywhere, with the user's access token (4.4, 4.7) |
| Account deletion | `users` service | Orchestrates the services' deletion, then deletes the Cognito user (4.9) |
| One account per email | Pre sign-up trigger | Links a first Google sign-in to the existing account and refuses duplicates (4.11) |
| Inactive accounts | `users` worker | Warns at 23 months without activity, deletes at 24 (section 15) |
| Admin operations | AWS console or CLI with IAM | Cognito admin actions; no admin APIs in the app (4.10) |

### 3.3 What's central and what's per location

There's no central user directory, by design: an EU user's credentials, passkeys and MFA settings
exist only in eu-west-1 (2.1, decision 3). What users see is still one product, because everything
around the accounts is shared:

| Shared by every location | Per location |
|---|---|
| One app domain and one CloudFront distribution: the web app, the `/auth/*` token handler and `/api/*` (6.4) | The user pool, and so the accounts: the same email in two locations is two accounts (4.1) |
| One sign-in entry point, `GET /auth/signin?location=<location>`, which sends the user to their pool's managed login | The managed login domain, `auth-<location>.<domain>`, with the same branding on every pool |
| One JWT check at the edge, which accepts every pool's tokens and routes by `iss` (section 5) | The location remembered on the device; on a new device the user picks their country again, and "Signed up in another region?" catches a wrong pick |
| One Google OAuth client, with every pool's redirect URL | Per **region**, shared by that region's pools (ap-south-1 serves `in`, `apac` and `me`): SES, the KMS key, the WAF web ACL and the Pre sign-up function |
| One Terraform module, `modules/cognito`, so password policy, MFA, token lifetimes and the trigger match everywhere | Admin work: the administrator opens the location's pool; there's no single list of every user (4.10) |

The choice of database layout (one Global Cluster or one cluster per region, 2.3) doesn't change
any of this: sign-in is Cognito's job, and every service query stays `{sub, location}`.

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
  → both end at https://auth-<location>.<domain>/oauth2/authorize?response_type=code&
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
  - The sign-up screen names where the account will be stored, for example "Your account and data
    will be stored in Europe".
  - A failed sign-in shows "Make sure you chose the country you signed up with", next to "Signed up
    in another region?".
  - A user with an unwanted second account asks the administrator, who deletes it with the normal
    deletion (4.10, 4.9).
- The country picked here is saved to the user's profile in the first-run step (4.8). The `users`
  service accepts only a country whose location is the token's pool.

### 4.2 Sign-up

Every stg and prod pool starts **invite-only** ([section 13](#13-decisions), decision 6). dev and
sbx pools allow self sign-up, for test users. The `self_signup` variable of `modules/cognito` sets it
per pool (`AllowAdminCreateUserOnly` on the pool).

**Invite-only (every stg and prod location at launch):**

1. The invitee tells the administrator their country, which gives the location and so the pool
   (4.1).
2. The administrator runs `AdminCreateUser` on that pool with the email and `email_verified = true`.
   Cognito emails a temporary password through the pool's SES, using the pool's invitation template,
   which carries the location's managed login link.
3. The invitee signs in on managed login, sets their own password, can add a passkey or MFA, and
   continues with the first-run step (4.8).
4. The temporary password is valid for 7 days (`temporary_password_validity_days`). Each week the
   administrator lists the pending invitations (`ListUsers` with the filter
   `cognito:user_status = "FORCE_CHANGE_PASSWORD"`) and deletes the expired ones with
   `AdminDeleteUser`, so Cognito doesn't keep the email of someone who never joined. Resending is
   `AdminCreateUser` with `MessageAction = RESEND`.

Google isn't among an invite-only pool's identity providers on its app clients, so it can't be used
to get round the invitation.

**Self sign-up (dev and sbx, and a stg or prod location that has opened), all in managed login:**

1. Email and password, or a passkey, or Continue with Google.
2. For email sign-up, a verification code sent by the pool's regional SES. Google has already
   verified a Google user's email.
3. Optional: set up TOTP, email-code MFA or a passkey.
4. Redirect back with an authorization code; the edge token handler (web, 5.1) or Amplify (mobile,
   4.3) exchanges it for tokens with PKCE.

On Plus, compromised-credential detection blocks a sign-up with a known-leaked password.

**Opening a location** is one Terraform change for that pool: `self_signup = true` and Google added
to its app clients. A location opens when its conditions in decision 6 are met.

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
every service's internal API for `{sub, location}`'s data, adds `AdminGetUser` output from the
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

The pool keeps the original email active until the new one is verified
(`AttributesRequireVerificationBeforeUpdate`). These calls need the `aws.cognito.signin.user.admin`
scope on the access token (6.1).

### 4.8 First-run step: consent and adult confirmation (GDPR Articles 6, 7 and 8)

After the first sign-in, before any other screen, the app asks for:

- the country (prefilled from 4.1, validated against the pool's location);
- the parent's names (the profile);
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
2. The `users` service records the deletion and publishes `user.deletion_requested`.
3. Each service deletes its data for `{sub, location}` and publishes `user.data_deleted`.
4. When every service has confirmed, the `users` service calls `AdminDeleteUser` on the user's pool,
   then deletes its own profile.

A stuck deletion resumes from the `users` service's deletion record. Cognito keeps no backups, and
deleting a user also deletes them from the pool's replica, so the Cognito user is gone at step 4.

### 4.10 Admin operations

buddy-app has one administrator. They work in the **AWS console or CLI**, signed in with IAM and MFA:

| Task | Cognito action |
|---|---|
| Invite a user (invite-only mode, 4.2) | `AdminCreateUser` on the invitee's location's pool; `MessageAction = RESEND` to resend |
| Withdraw an unused invitation | `AdminDeleteUser` (only for a user still in `FORCE_CHANGE_PASSWORD` status) |
| Lock / unlock | `AdminDisableUser` + `AdminUserGlobalSignOut` / `AdminEnableUser` |
| Look up a user | Pick the location's pool, then `AdminGetUser` or `ListUsers` |
| Delete a user on request | A one-off ECS task of the `users` service, `python -m users.delete <location> <sub>`, which runs 4.9 |

Every action is in CloudTrail with the IAM identity. There are no admin APIs or admin screens in the
app, and no cross-jurisdiction user listing, because each pool is listed on its own.

### 4.11 One account per email: linking Google (decided 2026-12-21)

Cognito keeps a Google sign-in and a password account as two users with two `sub`s, even with the
same email. A **Pre sign-up trigger** on every pool joins them, using AWS's documented
`AdminLinkProviderForUser`. It runs only when Cognito is about to create a user:

| Trigger source | Case | What the trigger does |
|---|---|---|
| `PreSignUp_ExternalProvider` | First Google sign-in, and Google says the email is verified | Looks up a user with that email in the same pool (`ListUsers`, filter `email = "<address>"`). If one exists with `email_verified = true`, links the Google identity to it (`AdminLinkProviderForUser`, source attribute `Cognito_Subject`). From then on the user signs in to their existing account, with its `sub` and data. The sign-in that does the linking may fail once with an error from Cognito (a known behaviour when linking in Pre sign-up); managed login then needs a second "Continue with Google", which reaches the linked account. The app's sign-in error screen says to try again |
| `PreSignUp_ExternalProvider` | A user with that email exists but hasn't verified it | Refuses: "Finish signing up with your email first." Linking to an unverified account would let whoever created it take over the Google user's account |
| `PreSignUp_ExternalProvider` | No user with that email | Allows: a new Google account |
| `PreSignUp_ExternalProvider` | Google says the email isn't verified | Refuses |
| `PreSignUp_SignUp` | Password or passkey sign-up with an email that already has a Google account | Refuses: "This email signs in with Google." |
| `PreSignUp_AdminCreateUser` | An invitation (4.2) | Allows |

- **One function per region**, attached to every pool in that region and, in stg and prod, also
  deployed in the replica region (AWS doesn't replicate Lambda functions). Python, in
  `modules/cognito/functions/pre_signup.py`, so dev, sbx, stg and prod run the same code.
- **Least privilege:** its role may call only `cognito-idp:ListUsers` and
  `cognito-idp:AdminLinkProviderForUser` on the pools of its own region. It logs the pool, the trigger
  source and the outcome, never the email.
- **Linking is permanent.** A linked user always signs in to the same account, by password, passkey
  or Google. Deleting the account (4.9) deletes the link with it.
- **Tested in dev** against a real pool, including the linking sign-in and the one after it (to see
  exactly what the user meets on the first try), with unit tests for every row of the table.
- In dev and sbx the trigger runs from the start. In stg and prod, Google is off while a pool is
  invite-only (4.2), so linking starts when the location opens.

### 4.12 Roles, if the app needs them again

At launch there are no roles. `backend/common/permissions.py`'s `parent` and `admin` roles and the
admin permissions are deleted (section 7), every caller is a parent, and every route checks only that
the data is the caller's own (`{sub, location}`). The admin role goes because its permissions
(`accounts:list`, `profiles:read:any`, `children:read:any`) would let one person read users in every
jurisdiction from the app, and with six pools the administrator would need an account in each. Admin
work is in the AWS console instead (4.10).

Cognito can carry roles, but it never enforces them: it puts them in the token, and the edge and the
services check them. If a role is needed later (a support role, for example):

| Option | What it gives | When to use it |
|---|---|---|
| **User pool groups** (recommended) | Groups in each pool, assigned with `AdminAddUserToGroup`; Cognito puts them in the `cognito:groups` claim of the ID and access tokens | Roles that are a list of names. Bring back a role → permission table in `permissions.py` (section 7 deletes today's) and `require(...)` checks on the routes that need them; `backend/common/authz.py` reads the role from `cognito:groups` (no group = `parent`) instead of the permission cache. The edge can also refuse `/api/v1/admin/*` without the group |
| Custom scopes (resource servers) | Scopes in the access token's `scope` claim | Per app client, not per user; per-user scopes need the trigger below |
| Pre token generation trigger (v2, Essentials and Plus) | A Lambda that adds claims or scopes as each token is issued | Roles that depend on more than a group list. A second trigger, against "one trigger only" (3.1) |
| Amazon Verified Permissions | Cedar policies checked per request, with Cognito as the identity source | Fine-grained rules (per-child sharing, organisations). Charged per check |

A role change reaches the token at the next refresh, within 5 minutes, like revocation (section 5).
Cognito never checks ownership (this child belongs to this parent); that stays in the services.
Bringing a role back is a decision on which data it may see in each location, not only a code change.

---

## 5. Token verification

| Where | What |
|---|---|
| **Lambda@Edge** | Reads the access token from the `__Host-access` cookie (web) or `Authorization: Bearer` (mobile). Uses AWS's `aws-jwt-verify` library with every pool of the environment. Accepts only access tokens (`token_use = access`) from the environment's app clients (`client_id`), checks signature, expiry and issuer, maps `iss` → location → region, and forwards to that region's ALB. Anything else is a 401. The pools' JWKS are embedded at deploy time (Lambda@Edge has no environment variables); when a token carries a key ID (`kid`) that isn't embedded, `aws-jwt-verify` fetches that pool's JWKS and caches it, so a Cognito key rotation needs no redeploy |
| **Each service** (`backend/common/authz.py`) | Verifies the same token with the pools' JWKS (cached), and reads `sub` (the user id) and the location (from `iss`). Every query includes `{sub, location}`, so a token from one pool can never read another location's data |
| **Revocation** | Access tokens last 5 minutes. Disabling, deleting or globally signing out a user revokes their refresh tokens at once, so API access ends within 5 minutes. No revocation cache |
| **User id** | Cognito's `sub` (a UUID). Every service keys its documents by `{location, sub}` |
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

---

## 6. Infrastructure

### 6.1 Terraform

| Where | What |
|---|---|
| `modules/cognito/` | One user pool: feature plan (`user_pool_tier`), deletion protection, password policy, MFA optional (TOTP and email, SMS off), passkeys (relying party = the pool's custom domain), email through SES, customer-managed KMS key, invite-only switch (`self_signup`: false in stg and prod at launch, true in dev and sbx; Google on the app clients only when true), temporary password validity (7 days), threat protection (Plus: full-function mode, user activity logs to CloudWatch Logs), Google identity provider, managed login domain and branding, app clients |
| App clients (per pool) | `web`: confidential (secret used only by the edge token handler, 5.1). `mobile`: public, no secret. Both: authorization code + PKCE only, scopes `openid email aws.cognito.signin.user.admin` (the last for 4.4 and 4.7), callback and sign-out URLs, access token 5 min, ID token 5 min, refresh 30 days, refresh-token rotation on, token revocation on, `prevent_user_existence_errors` on |
| `infra-live-identity/` (stg and prod) or `infra-live-backend/terraform/cognito.tf` (dev and sbx) | One module call per location of the region (ap-south-1: `in`, `apac`, `me`; eu-west-1: `eu`; us-east-1: `us`, `br`), with the pools' KMS key, SES, WAF, domains, Google provider and Pre sign-up trigger. Writes pool IDs, issuers and client IDs to SSM. In stg and prod it's its own stack that the environment workflows never destroy (6.2) |
| KMS | One symmetric customer-managed key per region for the pools in that region, with a key policy for the Cognito service principal. stg and prod: a multi-Region key, with a replica key in the replica region (2.1, rule 6) |
| Replication (stg and prod) | Enable ap-south-2 in the account (an opt-in region). Multi-Region replication on each pool to its replica region, the multi-Region issuer setting on, and in the replica region: SES identity and DKIM, the WAF web ACL, the KMS replica key and the Plus activity log group (prod). AWS doesn't copy these; Terraform creates them |
| Failover (stg and prod) | A Route 53 health check per pool, given to the pool's managed login domain, so managed login and Google sign-in move to the replica when the primary region fails |
| SES | A verified domain identity with DKIM in each region, plus a configuration set. In stg and prod, request SES production access in each region before the first invitation: in the SES sandbox, mail reaches only verified addresses |
| AWS WAF | One regional web ACL per region, attached to every pool there: AWS managed common rules and IP reputation list, and a rate limit on sign-in and sign-up paths. No CAPTCHA rule on the TOTP registration path |
| Certificates and DNS | `auth-<location>.<domain>` per pool, with ACM certificates in us-east-1 and Route 53 alias records |
| Google | One Google OAuth client, with every pool's `/oauth2/idpresponse` URL as a redirect URI. Its secret is in Secrets Manager and set on each pool by Terraform |
| Pre sign-up trigger | `modules/cognito/functions/pre_signup.py` (4.11): one Lambda function per region, attached to every pool there, and in the replica region in stg and prod. Its role: `ListUsers` and `AdminLinkProviderForUser` on that region's pools only. In stg and prod it's in `infra-live-identity`, because a pool can't sign anyone up without it |
| `infra-live-edge` | Lambda@Edge reads every pool's issuer, JWKS and client IDs (from SSM) and the location → region map. The token handler's paths (`/auth/signin`, `/auth/callback`, `/auth/refresh`, `/auth/signout`) as their own cache behaviour with caching off; the web clients' secrets in Secrets Manager in us-east-1, readable only by the handler's role. The validator's `jwt_public_keys`, `jwt_issuer` and `jwt_audience` template inputs (`lambda_edge.tf`) and the `jwt_public_keys` variable are removed |
| `services.tf` | Every service gets `COGNITO_ISSUERS` (issuer → location) and the client IDs. Today's token wiring is removed: the `JWT_KEY_ID`, `JWT_PUBLIC_KEYS`, `JWT_ISSUER` and `JWT_AUDIENCE` environment variables (`jwt_environment`), auth's secret keys `JWT_PRIVATE_KEY`, `GOOGLE_CLIENT_ID` and `EMAIL_HMAC_PEPPER` (`secret_keys`), and the `jwt_key_id` and `jwt_public_keys` variables |
| CloudTrail | Cognito and KMS management events in every account and region |

### 6.2 Destroy and recreate (decided 2026-12-20)

Destroying a user pool deletes every account in it: the `sub` (so the user's MongoDB data no longer
belongs to anyone), email, password verifier, passkeys, MFA secrets, linked Google identities and
sessions. None of it can be exported or restored. So **in stg and prod, everything users depend on
outlives a destroy of the environment**, in the same way the Atlas cluster and the uploads bucket
already do (`docs/infra-operations.md`, `infra-live-backend/terraform/s3.tf`).

**dev and sbx:** the identity resources are part of the environment and are destroyed with it. Their
users are test users.

**stg and prod:** the identity resources are in their own Terraform stack, `infra-live-identity`,
applied per region and **never destroyed by the environment workflows**:

| Kept across a destroy (stg and prod) | Why it has to survive |
|---|---|
| The six user pools | The accounts themselves: `sub`, email, credentials, MFA, passkeys, Google links |
| Their app clients | The client IDs are built into the mobile app and the edge; a new ID breaks every installed app |
| The web clients' secrets (Secrets Manager) | Paired with their app clients |
| The pools' customer-managed KMS keys | **The pool's data is encrypted with them; a deleted key makes the pool unreadable.** `prevent_destroy`, and the key policy denies `kms:ScheduleKeyDeletion` and `kms:DisableKey` to every role except the account root |
| The managed login custom domains, their ACM certificates and DNS records | Passkeys are bound to the domain (relying party ID); the sign-in URLs are built into the apps |
| The Google identity provider on each pool, and the Google client's secret | Linked Google identities and the redirect URLs |
| The Pre sign-up trigger functions and their roles | Every pool calls them on sign-up; without them, sign-up and first Google sign-in fail (4.11) |
| SES domain identities, DKIM records and configuration sets | Verification and reset emails; DKIM keys and the sending reputation stay stable |
| The AWS WAF web ACLs on the pools | Managed login stays reachable while the rest of the environment is down, so it stays protected |
| The log groups for Plus user activity logs (prod) | Sign-in audit history, with its retention period |
| The pools' replicas and, in the replica regions, their KMS replica keys, SES identities, WAF web ACLs, trigger functions, log groups and the Route 53 health checks | The disaster-recovery copy of every account (decision 5); a replica key is protected like its primary key |

Each pool also has `deletion_protection = ACTIVE` and Terraform `prevent_destroy`, so neither a
mistaken workflow run nor a console click can delete it.

**Destroyed with the environment and recreated on apply:** Lambda@Edge (it reads the pools' issuers,
JWKS and client IDs from SSM, written by `infra-live-identity`), the services, ALBs, Valkey, SNS and
SQS. A deletion in progress during a destroy loses its in-flight events; the `users` service
resumes it from its deletion record on the next apply (4.9).

**Outside the environment, already preserved:** the Atlas clusters (users' app data) and the uploads
buckets (children's photos).

**Not yet preserved:** CloudTrail and GuardDuty are destroyed and recreated with the environment
(`docs/infra-operations.md`). For a continuous audit trail, move the trail and its bucket to
`infra-live-identity` or another long-lived stack; this is part of the deferred SEC-09.

### 6.3 Local development and tests

- **Test mode (Docker Compose):** Moto mocks `cognito-idp` but not managed login, and there's no
  CloudFront locally. A dev-only sign-in form, enabled only when `APP_ENV=local`, posts to a dev-only
  route on the local gateway that signs in with Moto's `InitiateAuth` (`USER_PASSWORD_AUTH`) and sets
  the same cookies as 5.1. The mobile stand-in gets Moto-signed tokens directly. Services verify them
  with Moto's JWKS.
- **Unit tests:** Moto's Cognito mock for token checks, export, deletion, account settings, the
  `users.delete` command and every case of the Pre sign-up trigger (4.11). The 99% coverage floor
  applies.
- **Managed login, passkeys, Google, MFA and Plus features** are tested in dev against real pools,
  with the Playwright (web) and Maestro (mobile) flows.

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
     ▲  managed login at auth-<location>.<domain>, behind each pool's regional WAF
     └─ devices sign in here directly; the token handler calls the pool's token endpoint
```

| Piece | Design |
|---|---|
| **Route 53** | `<app-domain>` → CloudFront. `auth-<location>.<domain>` → each pool's managed login domain (ACM certificates in us-east-1). Each region's ALB origin name, which CloudFront uses (`infra-live-backend/terraform/dns_internal.tf`). stg and prod: health checks on the `auth-*` names move managed login to the replica (6.1) |
| **CloudFront** | One distribution, the only public entry to the app and the API, with the four cache behaviours above. Several distributions would mean several app domains and would break routing by `iss` |
| **WAF, two layers** | The CloudFront web ACL protects everything buddy-app serves. Managed login doesn't pass through buddy-app's CloudFront, so each pool also has a regional web ACL (2.1, rule 8) |
| **Lambda@Edge** | Two functions, deployed from us-east-1: the token handler (5.1), which reads the web clients' secrets from Secrets Manager in us-east-1, and the JWT check (5.2) |
| **ALB** | In public subnets, but its security group takes only CloudFront's prefix list and its listener requires `X-Origin-Verify` (as today, `infra-live-backend/terraform/alb.tf`). Path rules from `shared/service-routes.json` |
| **ECS services** | Verify the token again (`backend/common/authz.py`) and query by `{sub, location}`. The `users` service calls the Cognito API (`GlobalSignOut`, `UpdateUserAttributes`, `AdminDeleteUser`, …) over the NAT, or through a `cognito-idp` interface endpoint to keep that traffic off the internet (check that the endpoint supports every call used) |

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

---

## 7. What gets built

| Area | Work |
|---|---|
| `backend/auth/` | Deleted, with its worker, its `auth` database, its ECS services, routes and tests, `seed.py` and `promote_admin.py`, and the auth worker's change stream that kept the permission cache current (`app/authz_cache.py`, `app/authz_stream.py`) |
| `modules/cognito/functions/pre_signup.py` | The account-linking trigger (4.11), with unit tests for every case |
| `infra-live-identity/` and `.github/workflows/terraform-live-identity.yml` | The long-lived identity stack for stg and prod (6.2): apply only, never called by the full-stack destroy or the scheduler |
| `backend/users/` | Owns the profile, consent and adult record, export, deletion orchestration and the inactive-account rule. Routes: `/users/me`, `/users/me/onboarding`, `/users/me/export`, `/users/me/email`, `/users/me/email/verify`, `/users/me/signout-everywhere`, `DELETE /users/me`; the `users.delete` command (4.10) |
| `backend/common/authz.py` | Cognito token verification (JWKS per pool), `sub` and location from the token, `403 onboarding_required` until 4.8 is done. The permission cache goes: the Valkey `authz:{id}` read in `authz.py` and the fill from `GET /internal/authz/{id}` in `backend/common/internal_client.py`. A locked or deleted user loses access within 5 minutes through Cognito instead (section 5) |
| `backend/common/permissions.py` | The `parent` and `admin` roles and the admin permissions (`accounts:list`, `accounts:lock`, `accounts:role`, `allowed_emails:*`, `profiles:read:any`, `profiles:write:any`, `children:read:any`) are deleted, with the routes that use them, and so is the `user.role_changed` event (`backend/common/events/catalogue.json`). The role table is deleted; every caller is treated as a parent. Each route keeps only the check that the data is the caller's own (`{sub, location}`) |
| `backend/users/countries.py`, `backend/users/countries_data.py` | Country → location and blocked countries, moved from `backend/auth/` (`countries.py` and its data file) for the first-run step (4.8). `node scripts/sync-routing.mjs` writes the data file there (its `outputs` list) |
| Every service | Documents keyed by `{location, sub}`; deletion and export handlers on the internal API |
| `infra-live-edge/functions/jwt-validator-lambda.js.tpl` | `aws-jwt-verify` with every pool; token from the cookie or the `Authorization` header; routing by `iss`; the `Origin` check |
| `infra-live-edge/functions/` (token handler) | `/auth/signin`, `/auth/callback`, `/auth/refresh`, `/auth/signout` (5.1), with unit tests |
| `shared/service-routes.json`, OpenAPI, clients | No `/auth/*` paths; the `users` routes above; `node scripts/sync-gateway.mjs` and `node scripts/sync-api-clients.mjs` |
| `frontend/`, `frontend-app/` | Location picker; web: redirect to managed login and the `/auth/*` handler, no token handling in the page; mobile: Amplify Auth with managed login; both: first-run step, export, delete account, sign out everywhere, change email, MFA and passkey settings (links to managed login). The admin screens and their API clients are deleted (4.10): `frontend/src/pages/AdminAllowedEmails.tsx`, `frontend/src/api/admin.ts`, `frontend-app/src/screens/Admin.tsx`, `frontend-app/src/api/admin.ts` and its test (`frontend-app/src/__tests__/admin.test.ts`) |
| `docker-compose.yml`, `scripts/local-aws-setup.py`, `scripts/local-keys.py` | Moto pools for each location, the dev-only sign-in form; the `auth` and `auth-worker` containers go. `moto-setup` and `local-keys` use `image: superpower-auth:local` (built by `auth`), so they need their own image. `scripts/local-keys.py` stops generating the JWT keys (`jwt_public_keys.json`, from `JWT_PRIVATE_KEY`) and keeps the service-token keys |
| `backend/requirements-test.txt` | Moto's Cognito extra (`cognitoidp`) is added to the `moto[server,sns,sqs,s3]` pin. `local/moto/Dockerfile` reads this line, so the local Moto service gets it too |
| `.github/workflows/terraform-live-backend.yml`, `terraform-live-edge.yml`, `scripts/fill-service-secrets.sh`, GitHub environments | The JWT checks go: the required-value checks for `JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEYS` and `EMAIL_HMAC_PEPPER`, "Check JWT_PUBLIC_KEYS holds JWT_PRIVATE_KEY's public key", `TF_VAR_jwt_public_keys` and `TF_VAR_jwt_key_id`, and the auth keys in the secret fill. Removed from each GitHub environment: the `JWT_PRIVATE_KEY` and `EMAIL_HMAC_PEPPER` secrets and the `JWT_PUBLIC_KEYS` and `JWT_KEY_ID` variables. The `GOOGLE_CLIENT_ID` variable stays only if the Cognito Google provider (6.1) reads it |
| `CLAUDE.md` | The local allow-list step (`docker compose exec auth python -m auth.seed`, `LOCAL_ALLOWED_EMAIL`) is replaced by creating a user in the local Moto pool |
| Docs | [data-residency.md](data-residency.md) (Cognito rows), [aws-cost-estimate.md](aws-cost-estimate.md), [GLOBAL_ROUTING_MONGO.md](../GLOBAL_ROUTING_MONGO.md) (tokens, flows), [GLOBAL_ROUTING_MONGO_ATLAS.md](../GLOBAL_ROUTING_MONGO_ATLAS.md) (no `auth` collections), [jwt-keys.md](jwt-keys.md) deleted, since buddy-app holds no signing keys; [auth-users-split.md](auth-users-split.md) deleted, since there's no `auth` service; their links removed from `README.md`, `GLOBAL_ROUTING_MONGO.md`, `GLOBAL_ROUTING_MONGO_ATLAS.md`, `CODE_QUALITY_STANDARDS.md`, `backend/CLAUDE.md`, `backend/common/README.md`, `shared/README.md`, `docs/environments.md`, `docs/infra-operations.md`, `docs/api.md`, `docs/ci-cd.md`, `docs/getting-started.md`, `.env.example`, `check.sh`, the workflows and the code comments. `docs/production-readiness-review.md` keeps its references as history |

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
| Brute force | Cognito lockout, AWS WAF rate limit on each pool, CloudFront WAF on the API |
| Account enumeration | `prevent_user_existence_errors` on every app client |
| One account per email | The Pre sign-up trigger links Google to an existing verified account and refuses duplicates (4.11) |
| Token security | Cognito-signed, 5-minute access tokens, refresh-token rotation, revocation; verified at the edge and in every service. Web tokens only in `HttpOnly`, `Secure`, `SameSite=Strict` cookies, sign-in cookies `Lax` with a `state` check (5.1); mobile tokens in the Keychain or Keystore |
| Data residency | Pool per location in its region, regional SES, regional KMS key, replicas only within the jurisdiction, analytics off (2.1) |
| Availability | stg and prod: a replica per pool with managed login failover (decision 5) |
| Data minimisation | Cognito holds email, credentials, MFA settings and linked Google identities only |
| Encryption | TLS 1.2+ in transit; customer-managed KMS keys at rest |
| Audit trail | CloudTrail for Cognito, KMS and IAM actions (users recorded by `sub`). Plus: user activity logs (sign-ins, risk decisions) in each region's CloudWatch Logs |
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
| Defence in depth, least privilege | No single layer trusted alone; narrow roles | WAF → edge check → ALB locked to CloudFront → service check → `{sub, location}` on every query; an account per environment; the trigger's two-action role (4.11) |

Following these standards makes the design audit-ready; it doesn't make buddy-app compliant by itself.
That also needs the evidence and runbooks in section 14, the owner's steps in section 15 and 15.1,
and the deferred findings in 14.4.

---

## 9. Phases

| Phase | Work | Done when |
|---|---|---|
| 0. Decide | [Section 13](#13-decisions) | Done 2026-12-21, except the open decisions in 13.1: MFA, the database layout (2.3) and the password policy |
| 1. Infrastructure | `modules/cognito`; `infra-live-identity` (stg, prod) and `cognito.tf` (dev, sbx); KMS, SES (production access in stg and prod), WAF, domains, Google client, replication and failover (stg, prod), CloudTrail, SSM, Moto pools; an apply-only workflow for `infra-live-identity` | `terraform plan` clean in dev; six pools per environment, each with its domain, WAF, KMS key and Pre sign-up trigger; in stg, each pool replicated and a failover test passed |
| 2. App | Delete `backend/auth`, the permission cache and the admin role (7); move the country tables to `users`; Cognito token checks in `common/authz.py` and Lambda@Edge; `users` routes (first-run step, export, email change, sign out everywhere, deletion); `{location, sub}` keys in every service; the web token handler (5.1); location picker in both apps, Amplify in the mobile app | Unit and e2e tests pass on Moto; dev sign-up, sign-in, export and deletion work in every location |
| 3. MFA, passkeys, Google | MFA and passkeys on in every pool; Google and the Pre sign-up trigger on in dev and sbx (stg and prod at opening); app settings screens | Playwright and Maestro flows for each in dev, including Google linking to an existing account (4.11) |
| 4. Compliance evidence | Security Hub, AWS Config, Audit Manager, runbooks ([section 14](#14-compliance-ownership)) | Security Hub shows no unexplained failures; prod threat protection in full-function mode; each runbook exists |
| 5. Per-location storage | The Global Cluster (option A) or the eu-west-1 and us-east-1 clusters with the moved `eu`, `us` and `br` data (option B, 2.3); remove stg and prod from `served_from`; the edge routes each location to its region | Every location's API calls are handled, and its data stored, in its own region |
| 6. Open per location | After phase 4, per location, `self_signup = true` and Google on, once decision 6's opening conditions are met (for `eu`, after phase 5) | Self sign-up and Google sign-up work in that location; the others stay invite-only |

---

## 10. Risks

| Risk | Mitigation |
|---|---|
| **Lock-in:** credentials can't be exported | Accepted. Leaving Cognito would mean every user sets a new password or passkey |
| Destroying a pool or its KMS key deletes its users | stg and prod: `infra-live-identity`, never destroyed by the workflows; deletion protection, `prevent_destroy` and a key policy that denies key deletion (6.2) |
| Users pick the wrong location | The country picker maps to a location; "Signed up in another region?" on the sign-in screen; the country is validated in the first-run step |
| Same email in two locations | Two separate accounts by design (decision 3); the screens in 4.1 keep people in their location; the administrator deletes an unwanted second account (4.9) |
| Cognito API and managed login rate limits | Check Service Quotas in each region before the first invitation; raise them for the expected sign-up rate before a location opens (decision 6) |
| Cost grows with users | A billing alarm on Cognito in each account; volume pricing from AWS before 1M MAU; alternatives in 11.4 |
| Moto doesn't cover managed login, passkeys or Plus features | Tested in dev against real pools (6.3) |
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

- **Up to about 10,000 users the bill goes down or stays level,** even on Plus with a replica,
  because there's no auth service.
- **Above about 100,000 users Cognito is the largest line.** At 1M MAU, Cognito Plus with a replica
  ($26,000) is about 9 times the rest of the infrastructure ($2,980). Ask AWS for volume pricing
  before that scale.
- dev, sbx and stg on Essentials stay inside the free tier; stg's replica adds a few dollars (11.3).

### 11.3 Other costs

| Item | Cost | Notes |
|---|---|---|
| Amazon SES | $0.10 per 1,000 emails | Verification, reset, email codes. ~2 emails per MAU a month: 100K MAU ≈ $20 |
| AWS WAF on the pools | $5 per web ACL + $1 per rule a month, + $0.60 per million requests | One web ACL per region: 3 × (~$5 + ~$3) ≈ $24 a month in prod, plus requests |
| KMS keys for the pools | $1 per key a month, plus requests | 3 regions = ~$3 per environment; stg and prod add 3 replica keys, ~$3 more |
| Replica regions (stg and prod) | WAF and SES as above | A second set of 3 web ACLs, ~$24 a month; Route 53 health checks, $0.50 a month each for an AWS endpoint, 6 per environment: $3 |
| Replication on stg (Essentials) | $0.0045 per MAU | stg's MAU is small: a few dollars a month |
| Custom domains | ACM certificates free; Route 53 alias records free | Six per environment |
| SMS | Off | Not used |
| Pre sign-up trigger | Under $1 a month | Runs once per sign-up or first Google sign-in; inside the Lambda free tier at small scale |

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
scale, ask AWS for volume pricing.

---

## 12. Environments

- **dev and sbx** run the backend in any subset of the three regions (the `backend_regions` input,
  [environments.md](environments.md)), each applied region with its own pools, on Essentials, with
  self sign-up and no replicas. Their pools are destroyed with the environment (6.2). Open point:
  `cognito.tf` is in the per-region backend stack, so pools exist only in the regions applied; a
  location whose region isn't applied has no pool, and the "six pools" check in phase 1 holds only
  when all three regions are applied.
- **stg** mirrors prod's setup, replicas and invite-only included, on Essentials. The Plus-only
  checks (compromised credentials, adaptive authentication, activity logs) are first seen in prod,
  during its two-week audit-only period (14.3).

---

## 13. Decisions

1. **Feature plan — decided 2026-12-20: Plus in prod, Essentials in dev, sbx and stg.** Plus is the
   most Cognito can do for compliance: compromised-credential detection, risk-based sign-in, sign-in
   event logs, and Security Hub's Cognito.1 check passes in prod. The non-production pools stay
   inside the free tier, with Cognito.1 suppressed there (14.3). Prod cost: the "Total with Plus and
   a replica" row in 11.2. The tier is the `user_pool_tier` variable of `modules/cognito`, set per
   environment.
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
4. **Destroy policy — decided 2026-12-20: stg and prod pools are excluded from destroy**, with their
   app clients, KMS keys, domains, SES, WAF, Google provider, Pre sign-up trigger, activity logs and
   replicas, in the `infra-live-identity` stack (6.2). dev and sbx pools are destroyed with their
   environment.
5. **Disaster recovery — decided 2026-12-20: a same-jurisdiction replica for every stg and prod
   pool** (2.1, rule 6): ap-south-1 to ap-south-2, eu-west-1 to eu-central-1, us-east-1 to us-west-2.
   No data leaves its jurisdiction. Managed login fails over through a Route 53 health check. The
   replica is read-only and doesn't support TOTP MFA (section 10). The pools' keys are multi-Region
   KMS keys. dev and sbx have no replicas. Prod cost: the "Total with Plus and a replica" row in
   11.2.
6. **Sign-up at launch — decided 2026-12-20: invite-only, opened per location.** Every stg and prod
   pool starts invite-only (4.2); dev and sbx allow self sign-up. The administrator invites each
   user with `AdminCreateUser`; there's no allow-list collection and no sign-up code in buddy-app.
   - **Before the first invitation in prod:** invitees are real users, so GDPR applies in full. The
     privacy notice, processor agreements and records of processing (PRIV-03), the DPIA and the
     breach runbook exist (section 15). For `eu`, the EU representative is appointed (Article 27),
     with a UK representative too if UK users are invited (UK GDPR Article 27; Switzerland's revised
     FADP can also require one), and,
     while `served_from` is in force, Standard Contractual Clauses and a transfer risk assessment
     cover EU data in ap-south-1 (Articles 44–49).
   - **Before a location opens to self sign-up and Google:** prod threat protection is in
     full-function mode and Security Hub shows no unexplained failures (phase 4, 14.3); Cognito's
     Service Quotas in that region are raised for the expected sign-up rate (section 10). For `eu`,
     phase 5 has moved EU data to eu-west-1, so the transfers stay small.
7. **Google and password accounts with the same email — decided 2026-12-21: linked by a Pre sign-up
   trigger** (4.11). A first Google sign-in joins the existing account with the same verified email;
   a password sign-up with an email that already uses Google is refused. One account, one `sub` and
   one set of data per email in each pool. The cost is one small function per region, the only
   Lambda trigger in the design.

### 13.1 Open decisions

1. **MFA: optional or required.** The pools have MFA optional (6.1): users may add TOTP, email codes
   or a passkey. That's usual for consumer apps, and in prod adaptive authentication (Plus) asks for
   MFA when a sign-in looks risky. But the accounts hold children's data, so decide on purpose:
   - **Optional** (as now), with a strong prompt to add a passkey after the first sign-in;
   - **Required for every user** (`mfa_configuration = ON`), at the cost of a harder first sign-in;
   - **Passkey or MFA required** once a location opens to self sign-up.

   Before choosing, check in dev how Cognito combines required MFA with passwordless sign-in
   (passkeys and email codes): which sign-in methods a pool still offers, and whether a passkey
   counts as the second factor.

   Whatever is chosen, every user who sets up TOTP is also offered email codes, since the replica
   region doesn't support TOTP (section 10).
2. **Database layout: Global Cluster (option A, decided today) or one cluster per region (option
   B).** Needed before phase 5; see 2.3 and production-readiness-review.md DB-01. Under B, also decide
   whether `us` and `br` stay invite-only until phase 5 (2.3, item 3).
3. **Password policy.** 3.1 asks for 12+ characters with character classes; NIST SP 800-63B-4
   asks for 15+ with no class rules while a password can be the only factor (8.2). Pick one before
   phase 1 builds `modules/cognito`.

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
left for buddy-app is configuration, the token checks, the linking trigger, data subject rights and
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
| Cognito configuration | Password policy, MFA, passkeys, token lifetimes, rotation, revocation, enumeration protection, threat protection mode, the Pre sign-up trigger | `modules/cognito`, reviewed in Terraform plans |
| Token checks | Edge and service verification of issuer, client, token use, expiry and signature; the web token handler and its cookies | Section 5, 5.1 |
| Access control | Admin actions through IAM with MFA only; no person has standing access to app databases; least-privilege roles | `iam.tf`, 4.10 |
| Residency | Pool per location, regional SES, KMS and WAF, replicas only within the jurisdiction | 2.1 |
| Resilience | A replica per pool, failover tested in stg | 6.1, section 10 |
| Data subject rights | Export, email change, consent record, deletion, inactive accounts | 4.6–4.9, section 15 |
| Logging | CloudTrail in every account and region; Plus activity logs; retention set | CloudTrail design is deferred (SEC-09) |
| Change management | Every change through Terraform and CI with plans and tests | `.github/workflows`, `check.sh` |
| Vulnerability management | Dependency and image scanning (SBOMs, Trivy, CodeQL); patching the token-check libraries | Existing CI |
| Backup and teardown | Pools and their replicas excluded from destroy in stg and prod; Atlas backups in-region | 6.2, `infra-operations.md` |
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
- **dev, sbx and stg (Essentials):** suppress Cognito.1 with the note "non-production, Essentials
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
| 5(1)(c) Minimisation | Only the data needed | ✅ Cognito holds email, credentials, MFA settings and linked Google identities only (2.1 rule 3) |
| 5(1)(e) Storage limitation | Don't keep data longer than needed | ✅ The `users` worker emails a warning after 23 months without activity and runs the deletion (4.9) at 24 months. 📋 State the 24-month period in the privacy policy |
| 6, 7 Lawful basis and consent | A basis for each purpose; consent provable | ✅ Consent record (4.8). 📋 The basis per purpose (contract for the account, consent for child data and AI generation) |
| 8 Children | Parental responsibility for a child's data | ✅ Adult and parent confirmation (4.8). Children have no accounts, so Cognito holds no child data |
| 12–14 Transparency | Privacy notice | 📋 PRIV-03. List Cognito, SES, KMS and WAF, each region and replica region, and Google sign-in |
| 15, 20 Access and portability | Copy of the data, machine-readable | ✅ Account export (4.6) |
| 16 Rectification | Correct the data | ✅ Email change in Cognito (4.7); names in the `users` profile |
| 17 Erasure | Delete on request | ✅ Deletion across services and Cognito (4.9). Cognito keeps no backups, and the deletion reaches the pool's replica. Atlas backups keep deleted data until they expire; state that period in the privacy policy |
| 18, 21 Restriction and objection | Stop processing on request | ✅ `AdminDisableUser` restricts the account (4.10). 📋 A short runbook for handling the request |
| 25 Privacy by design | Built in, not bolted on | ✅ Pool per jurisdiction, credentials only in Cognito, no global email index, `sub` in logs |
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
