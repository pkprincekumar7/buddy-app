# Getting Started

## Quick start (Docker)

The backend is a set of services, each but `shared` with its own worker and its own MongoDB database (design: [backend-design.md](backend-design.md)). `docker compose up` runs all of them locally, behind a gateway that routes each `/api/*` path as the ALB does in AWS.

1. Make `.env` from the example (`.env.example`; the committed `.env.test` is layered on top of it for the test mode, see [Manual and test modes](#manual-and-test-modes)):

   ```bash
   cp .env.example .env
   ```

   Set at least one LLM key (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY`). Signing in needs no key: the local stack signs in on Moto's Cognito pools (step 5). For the manual mode, also the Atlas connection strings, the bucket and the AWS profile; until they're set, use the test mode. Every variable is documented inline in `.env.example`.

2. Create the backend venv once (it runs the e2e scripts, the tests and the tools; the services themselves run in containers):

   ```bash
   cd backend && python3.13 -m venv .venv && \
     .venv/bin/pip install -r requirements-dev.txt -r requirements-test.txt
   ```

3. Nothing to start for Moto (local SNS, SQS, S3, SES and Cognito): it's part of the stack. Compose builds the `moto` service (`local/moto/Dockerfile`, since Docker Desktop's policy here blocks the `motoserver/moto` image), and on every `up` the one-shot `moto-setup` creates the topics, queues, buckets, a user pool per location with its `local` app client, the deletion ledgers and the SES identity (`scripts/local-aws-setup.py`) before any service starts. Moto keeps them in memory, so they're made afresh each time; if the `moto` container alone restarts, run `docker compose up -d` again (with the same env files) to repeat the setup. The pools get the same ids each time, so the running services keep working, but the users in them are gone: seed again (step 5).

4. Start the stack, in test mode (local Mongo and Moto) or, once `.env` has them, manual mode (Atlas and a real bucket):

   ```bash
   docker compose --env-file .env --env-file .env.test up -d --build
   ```

   ```bash
   docker compose up -d --build
   ```

   The first start builds one image per service from `backend/Dockerfile` (`--build-arg SERVICE=<service>`), which downloads their Python packages. Downloads go to a Docker build cache shared by every service's image, so each package is fetched once and later builds reuse it; `docker builder prune` empties it.

5. Seed a user, then sign in with the dev-only form at `http://localhost:8088/auth/signin` ([cognito-auth-plan.md](cognito-auth-plan.md) 6.3, mode 1). The password (15+ characters) goes on stdin, never as an argument:

   ```bash
   printf '%s' "$PASSWORD" | docker compose exec -T users sh -c '. /cognito/cognito.env; exec python -m users.seed "$@"' - in you@example.com
   ```

   `users.seed` runs `users.invite`'s steps without the invitation email and sets the password; seeding the same email again sets a new one. It only works with `APP_ENV=local`. The form signs in on the location's Moto pool and sets the session cookies for `localhost`, so the app on port 5173 sends them too; the services check Moto's tokens against Moto's keys, which they trust only with `APP_ENV=local`. Then do the first-run step (country, name, consents): until then every service but `users` answers `403 onboarding_required`. The web app's own sign-in screen moves to this in phase 2c.

   That's the only data to seed; see [First run: what to seed](#first-run-what-to-seed).

What runs (compose project `superpower`):
- `mongo` (MongoDB 8.0, a single-node replica set: transactions and change streams need one) and `valkey` (rate limits, the authorization cache, leader locks);
- `local-keys`, a one-shot that makes each service's service-token key into the `superpower_local_keys` volume (never the repository or `.env`). It keeps them across restarts; `docker volume rm superpower_local_keys` makes new ones;
- `moto-setup` writes the pools' settings (`COGNITO_POOLS`, `COGNITO_CLIENT_IDS`, `COGNITO_JWKS_URLS`, `USER_POOL_IDS`, `DELETION_LEDGER_BUCKETS`) to `/cognito/cognito.env` in the `superpower_local_cognito` volume, which every service's command sources; a `docker compose exec` command sources it itself, as above;
- `local-signin`, the dev-only sign-in (`backend/tools/local_signin.py`): the gateway sends `/auth/*` to it, where deployed the edge's token handler is;
- `users`, `children`, `onboarding`, `discover`, `grow`, `transform`, `release` and `shared`, each with its worker (`<service>-worker`) except `shared`. Each runs `python -m common.serve <service>`: its public app on 8000 and its internal app on 8001, inside the container only. Internal calls go service to service on 8001, signed as in AWS;
- `gateway` (nginx, config `local/gateway/nginx.conf`, generated from `shared/service-routes.json`): any path no service claims gets the ALB's 404;
- `frontend` (the built web app, served by nginx), which sends `/api/*` to the gateway (`FRONTEND_API_UPSTREAM` changes it).

Ports on the host (each changeable in `.env`):

| What | URL |
|---|---|
| UI | `http://localhost:5173` |
| API (the gateway) | `http://localhost:8088/api/v1/...`; `GET /gateway/health` (the gateway) and `GET /api/health` (shared, through the gateway) |
| MongoDB | `mongodb://localhost:27017/?directConnection=true` |
| Valkey | `redis://localhost:6379` |
| Moto | `http://localhost:5050` |

Notes:
- After changing `VITE_API_URL`, rebuild the frontend image so Vite embeds them (`docker compose build frontend`, then `up -d`). Pass the same env files as the running stack to every `up`: a plain `docker compose up -d` recreates the containers in manual mode.
- There are no schema migrations: each service creates its collections, `$jsonSchema` validators and indexes on startup.
- The services serve no `/docs` page; each HTTP service's spec is committed in `backend/openapi/<service>.json`.
- `shared` (no database) transcribes with `OPENAI_API_KEY` and links the APK from `ASSETS_BUCKET_NAME` (Moto's in test mode, your bucket in manual mode); without them those routes answer `503`.
- `discover-worker`, `grow-worker`, `transform-worker` and `release-worker` generate with the LLM keys in `.env`; without one, each job fails at once with a clear error (the personality shows `failed`; a growth area keeps what it had).
- `backend/.venv/bin/python scripts/check-local-stack.py` checks that Mongo, Valkey and Moto do what the services rely on.

### Manual and test modes

The same stack runs in two modes, chosen by the env files `docker compose` reads. Switching recreates the containers (`up -d` with the other files); each mode keeps its own data.

| | Manual: `docker compose up -d` (`.env`) | Test: `docker compose --env-file .env --env-file .env.test up -d` |
|---|---|---|
| MongoDB | your own Atlas project: `<SERVICE>_MONGODB_URI`, one user per service (`superpower-local-<service>`, `readWrite` plus `collMod` on its own database) | the `mongo` container |
| S3 (photos, the APK link) | a real bucket for manual testing (`UPLOADS_BUCKET_NAME`), through the regional S3 endpoint | Moto |
| SNS, SQS (events) | Moto | Moto |
| Valkey | the `valkey` container | the `valkey` container |
| AWS credentials | `LOCAL_AWS_PROFILE` from `LOCAL_AWS_DIR` (`~/.aws-superpower`, this project's own AWS folder, mounted read-only into each service) | Moto's fake keys |
| For | clicking through the app on real services | the e2e runs, which refuse any other stack |

- `.env.test` (committed, no secrets) only switches back what `.env` points at Atlas and AWS; the keys (the LLM keys) stay in `.env`. Every `docker-compose.yml` default is the test value, so a variable `.env` leaves out falls back to local, never to Atlas or AWS.
- One time, for the manual mode: an Atlas project of your own (not sbx's) with its M0, the 8 users and this machine's IP on the access list; an uploads bucket in ap-south-1 for manual testing only (Block Public Access, SSE-S3, plain HTTP denied, CORS for `http://localhost:5173`), not an environment's, whose CORS and policy Terraform owns; and a profile in `~/.aws-superpower` (region in `config`, an access key in `credentials`) for an IAM user that can reach only that bucket (and the assets bucket's Android prefix, for the APK link). The key stays in `~/.aws-superpower`, never in `.env`; the services read it through the read-only mount. The IAM policy, the bucket policies, CORS and the step-by-step setup are in [local/aws-manual](../local/aws-manual/README.md).
- Moto runs in both modes, for the events and Cognito (signing in; in [mode 2](#mode-2-the-real-sign-in-screens) Cognito is the `local` pools instead); the one-shot `moto-setup` sets it up (`scripts/local-aws-setup.py`) on every `up` either way.
- The automated tests never use either mode's databases: they read `MONGODB_TEST_URI` (the `mongo` container) and Moto, so the `mongo` container runs in both modes.

### Mode 2: the real sign-in screens

Both modes above sign in with the dev-only form on Moto's pools, which has no managed login, Google or passkeys, and checks no MFA code (Moto takes any authenticator app code, and the form answers it itself). To see those as deployed, lay `docker-compose.cognito.yml` over either mode: sign-in then goes to the `local` identity environment's real Cognito pools, in dev's AWS account, with their own users (nothing of dev's; [cognito-auth-plan.md](cognito-auth-plan.md) 6.3, mode 2).

```bash
docker compose -f docker-compose.yml -f docker-compose.cognito.yml up -d --build --force-recreate
docker compose -f docker-compose.yml -f docker-compose.cognito.yml --env-file .env --env-file .env.test up -d --build --force-recreate
```

(the first on your Atlas project, the second on the `mongo` container). Use `--force-recreate` whenever you switch into or out of mode 2, back to mode 1 included (the same `up` without `-f docker-compose.cognito.yml`): every service reads the pools' settings only when it starts, and without it compose recreates only the containers the overlay changes, so the others keep the other mode's pools and answer 401. What changes: `local-signin` runs the edge token handler's own code (`local/token-handler/server.js`), `moto-setup` reads the pools' IDs from SSM (`LOCAL_IDENTITY=aws`), `users` and `users-worker` make their Cognito and deletion ledger calls to AWS (`IDENTITY_ENDPOINT_URL`), and the web app's CSP lets sign-out's redirect reach managed login (`MANAGED_LOGIN_ORIGINS`). Only `moto-setup`, `users` and `users-worker` get AWS credentials; events, mail and everything else stay on Moto, and every service checks tokens against the real pools' keys.

**Once:**

1. **Apply the `local` identity environment.** First check that the domain itself has an A record (`dig +short A <domain> @1.1.1.1` prints an address; your own resolver may not show it): Cognito won't create the `local-auth-*` domains without one ([environments.md](environments.md) §4 step 7, which gives the record to add). Then run `terraform-live-identity` with `environment = local`, `aws_regions = ap-south-1` (not the default's three regions), `action = plan`, then `apply` (dev's GitHub environment, dev's AWS credentials). It makes the `in`, `apac` and `me` pools, their `local` client (public, with `http://localhost:5173` and the mobile app's callback URLs), the `local-auth-<location>.<domain>` domains, `local-mail.<domain>` in SES, and the `superpower-local-developer` role (`infra-live-identity/terraform/iam.tf`; its ARN is the run's `local_developer_role_arn` output).
2. **Google (optional):** in the Google client whose ID and secret are dev's `LOCAL_COGNITO_GOOGLE_CLIENT_ID` / `LOCAL_COGNITO_GOOGLE_CLIENT_SECRET`, add `https://local-auth-in.<domain>/oauth2/idpresponse`, and the same for `apac` and `me`, to the authorised redirect URIs, then apply step 1 again if the client is new. Without them, managed login offers email and password only.
3. **An AWS profile that assumes that role,** in `~/.aws-superpower` (this project's own AWS folder, the one mode 2 mounts; `LOCAL_COGNITO_AWS_DIR` names another). In dev's account, an IAM user without console access (`superpower-local-developer-user`) whose only permission is to assume the role:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Action": "sts:AssumeRole",
       "Resource": "arn:aws:iam::<dev account id>:role/superpower-local-developer"
     }]
   }
   ```

   Its access key goes in `credentials` under a profile of its own, and the profile the containers use assumes the role with it:

   ```ini
   # ~/.aws-superpower/credentials
   [superpower-local-developer-user]
   aws_access_key_id = <the user's access key id>
   aws_secret_access_key = <the user's secret access key>
   ```

   ```ini
   # ~/.aws-superpower/config
   [profile superpower-local-developer]
   role_arn = arn:aws:iam::<dev account id>:role/superpower-local-developer
   source_profile = superpower-local-developer-user
   region = ap-south-1
   ```

   Keep the key out of `[superpower-local-developer]` itself: with a key there, the services would sign with the user's key, which can only assume the role, and every call would be refused. Then set `LOCAL_COGNITO_AWS_PROFILE=superpower-local-developer` in `.env`, and `LOCAL_COGNITO_DOMAIN` to the environments' domain (GitHub's `DOMAIN_NAME`), bare (`example.com`, not `https://…` or the app's address; the frontend refuses to start otherwise): the web app's CSP lets sign-out's redirect go to `local-auth-<location>.<that domain>`, as deployed. The role reaches the `local` pools, their ledger and their SSM parameters only. Check it once the role exists (after step 1): `AWS_CONFIG_FILE=~/.aws-superpower/config AWS_SHARED_CREDENTIALS_FILE=~/.aws-superpower/credentials aws sts get-caller-identity --profile superpower-local-developer` prints an `assumed-role/superpower-local-developer/…` ARN. (A source profile on SSO works too: sign in with `aws sso login` before `up`, since the containers read the token read-only and can't refresh it.)
4. **Email:** dev's account is in the SES sandbox, so the pools' emails (invitations, codes) reach only verified addresses: verify yours in SES in ap-south-1, or seed users (below), which sends none.

**Each time:** `up` as above, then seed a user as in Quick start, step 5, with the same `-f` files after `docker compose` (15 or more characters, the pools' policy), and sign in at `http://localhost:5173`, choosing a country of India, Asia-Pacific or the Middle East (the `local` pools are ap-south-1's only; another location says `unknown_location`). Managed login comes back to `http://localhost:5173/auth/callback`, so use the app on that port: the gateway's port (8088) isn't a callback URL, and the pools were made for 5173 (`local_client_port`).

- The e2e scripts refuse this mode (`scripts/e2e/stack.py`); run them in the test mode without `docker-compose.cognito.yml`.
- The cookies are the local names without `Secure` (plain HTTP), as in mode 1. Chrome and Firefox are fine; Safari may not keep them.
- The users you seed stay in the `local` pools across restarts (unlike Moto's). Seeding the same email again keeps its account and sets a new password. If the `users` database is emptied, though, the pool's user still holds the old `uid`, so seeding that email is refused ("a user in this location's pool already has this email"): delete that user from the pool first (Cognito console → the location's `local` pool → Users, or `aws cognito-idp admin-delete-user` with the profile above), then seed again.
- **The phone app:** a simulator build signs in to the `local` pools too. In `frontend-app/.env`, leave `LOCAL_SIGNIN` out and set `USER_POOLS` to `mobile_pools superpower local` (`scripts/mobile-pools.sh`, run with that profile: `AWS_CONFIG_FILE=~/.aws-superpower/config AWS_SHARED_CREDENTIALS_FILE=~/.aws-superpower/credentials AWS_PROFILE=superpower-local-developer`) and `API_URL` to the gateway (`http://localhost:8088`; `http://10.0.2.2:8088` on the Android emulator).

#### Signing in each way (mode 2)

Every way the app signs in, tried on the `local` pools. The sign-in screens are managed login's
own, as deployed; the settings are in the app, under Your profile → Account settings → Sign-in
and security. Which ways Cognito offers and which the app uses, with their compliance notes, is
[compliance.md](compliance.md) 7.1.

| Way | Set it up | What signing in asks for |
|---|---|---|
| Password (required, by SRP) | `users.seed` (above) sets one, or `users.invite` (below) emails a temporary one | Email, Next, then the password |
| Passkey (optional) | Sign-in and security → **Add a passkey**: managed login's page, then back to the settings. It's bound to `local-auth-<location>.<domain>`, so it signs in to that location's pool only. **Only while no MFA is on:** with the authenticator app (or, expected, the email code) on, Cognito doesn't offer the passkey | After Next, managed login offers the passkey as well as the password |
| Email code (optional MFA) | Sign-in and security → **Email code at sign-in** on | The password, then a code emailed to you |
| Authenticator app (optional MFA) | Sign-in and security → **Set up an authenticator app**: scan the QR code (or type the key), then type the app's first code and **Turn on the app** | The password, then the app's current code |
| Google (optional) | Once step 2 above is done. Google links to an invited account only (the same email); anyone else is refused | The Google button on the first screen |

There's no emailed code in place of the password: it was dropped on 2027-01-02
([cognito-auth-plan.md](cognito-auth-plan.md) 13.1 item 1), so an emailed code only ever
comes after the password.

**Inviting someone, as deployed** (instead of seeding): the pool emails a temporary password,
so the address must be verified in SES first (step 4). In the users container:

```bash
docker compose -f docker-compose.yml -f docker-compose.cognito.yml exec users sh -c '. /cognito/cognito.env; exec python -m users.invite "$@"' - in you@example.com
```

The email links to `http://localhost:5173/Login?location=in`. The first sign-in asks for the
temporary password, then a new one (15 or more characters).

**The authenticator app, step by step:**

1. Sign in with your password, then Sign-in and security → **Set up an authenticator app**. You
   see a QR code, the key in groups of four and an "open it in the app" link.
2. Scan the QR code with an authenticator app (Google Authenticator, Microsoft Authenticator…):
   it shows **Superpower** and your email. Type its current code in **Code from the app**, then
   **Turn on the app**: "Sign-in now asks for a code from your authenticator app."
3. Sign out and in again: after the password, managed login asks for the app's code.
4. With the email code on too, the authenticator app is the one asked for (the preferred
   method); managed login may let you choose the email code instead.
5. **Remove authenticator app** turns it off; delete the entry from the app too, since setting
   it up again makes a new secret.

Each setting can be read back from the pool (the `in` pool's ID is the `in` entry of
`USER_POOL_IDS`: `docker compose -f docker-compose.yml -f docker-compose.cognito.yml exec users
sh -c '. /cognito/cognito.env; echo "$USER_POOL_IDS"'`):

```bash
AWS_CONFIG_FILE=~/.aws-superpower/config AWS_SHARED_CREDENTIALS_FILE=~/.aws-superpower/credentials aws --profile superpower-local-developer cognito-idp admin-get-user --region ap-south-1 --user-pool-id <in pool id> --username you@example.com --query '{status: UserStatus, mfa: UserMFASettingList, preferred: PreferredMfaSetting}'
```

`mfa` lists `EMAIL_OTP` and `SOFTWARE_TOKEN_MFA` for the ones that are on.

**When signing in goes wrong:**

- **"No available challenges for the user":** the user has no password (one that only ever
  signed in with an emailed code, before 2027-01-02). Seed the same email again, which keeps
  the account and sets one.
- **The authenticator app is lost, or its codes are refused:** with the email code on too,
  managed login may offer it instead. Otherwise turn the app off from the terminal, then sign
  in with the password and set it up again:

  ```bash
  AWS_CONFIG_FILE=~/.aws-superpower/config AWS_SHARED_CREDENTIALS_FILE=~/.aws-superpower/credentials aws --profile superpower-local-developer cognito-idp admin-set-user-mfa-preference --region ap-south-1 --user-pool-id <in pool id> --username you@example.com --software-token-mfa-settings Enabled=false,PreferredMfa=false
  ```

  There are no recovery codes: deployed, this is the operator's reset too.
- **A forgotten password:** the forgot-password link on managed login's password screen emails
  a reset code (to a verified address, step 4). A user still on an invitation's temporary
  password can't reset: seed the same email, which sets a permanent password (inviting it
  again is refused, since the pool already has it).
- **An emailed code never arrives:** dev's account is in the SES sandbox, which delivers only to
  verified addresses (step 4), at most 200 a day.

### First run: what to seed

Each mode has its own databases (your Atlas cluster in manual mode, the `mongo_data` volume in test mode), so do this once per mode, and again after emptying one (the test mode's data is the `superpower_mongo_data` volume: `docker compose down` then `docker volume rm superpower_mongo_data` starts it afresh).

1. **A user (required).** `users.seed` in the users container (Quick start, step 5), then the first-run step in the app. In manual mode the account record is in your Atlas `users` database and the Cognito user in Moto, which forgets it on a restart: seed the same email again, which keeps the record and makes the user again.

Nothing else needs seeding:

- **Collections, `$jsonSchema` validators and indexes:** each service creates its own at startup (no migrations). On Atlas, each service's user needs `readWrite` plus the `collMod` action on its database for that ([Manual and test modes](#manual-and-test-modes)).
- **The app's content** (growth areas, the 90-day plans, observations' wording) is in the apps' code, not the database.
- **The events' topics and queues** are Moto's, made by `moto-setup` (`scripts/local-aws-setup.py`, Quick start, step 3), in both modes. Moto keeps them in memory: if the `moto` container alone restarts, run `docker compose up -d` again with the same env files, so `moto-setup` makes them again, or the workers can't publish or consume.
- **Generation** (personality, growth areas, plans, observations) uses the LLM keys in `.env`: real provider calls.
- **The APK download link** answers "no build yet" until `ASSETS_BUCKET_NAME` has an APK under `app-assets/applications/android/` and a `latest.json` there naming it. The build-android-apk workflow publishes both to an environment's assets bucket; locally, upload them yourself (`{"key": "app-assets/applications/android/<file>.apk"}` is the pointer). Only needed to test that link.

### End-to-end runs

They need the test mode: `scripts/e2e/stack.py` checks the running containers and refuses a stack whose services use Atlas or a real bucket. They run against the stack through the gateway, use the LLM keys in `.env` (so a few provider calls each), and seed a new test user themselves (`users.seed`), signing in through the dev-only sign-in. Either the journey, one child from profile to Connect:

```bash
backend/.venv/bin/python scripts/e2e/journey.py
```

or every endpoint (the journey plus a second session, refresh, sign out everywhere, the profile, every kind of generation, speech-to-text, the APK link, the export, `users.lock` and `users.unlock`, and the consent withdrawal; about ten generations):

```bash
backend/.venv/bin/python scripts/e2e/full-journey.py
```

or the journey, then deleting the account and checking nothing of it is left in any service's database, Valkey or the uploads bucket:

```bash
backend/.venv/bin/python scripts/e2e/account-deletion.py
```

or the failure and convergence scenarios (workers killed mid-deletion, a late event and a finishing job, a child's 30-day purge); they stop and start the stack's workers:

```bash
backend/.venv/bin/python scripts/e2e/convergence.py
```

`RUN_E2E=1 ./check.sh` runs the last three after the other checks (about 3–5 minutes on top of the other checks' 9–10, plus 1–2 minutes each way to switch the stack into test mode and back; some 20 LLM calls).

### The apps against the stack

- the web dev server (`npm run dev` in `frontend/`) proxies `/api` to the gateway on `localhost:8088` (set `API_PROXY_TARGET` to change it);
- the Docker `frontend` container on port 5173 sends `/api` to the gateway too;
- the mobile app's `API_URL` in `frontend-app/.env` should be `http://localhost:8088` (see `frontend-app/.env.example`).

The apps call the API on their own origin through these proxies; the services send no CORS headers (in AWS, CloudFront's response headers policy is the only CORS source).

### The apps' clients for the services

Both apps call the services through typed clients (`src/api/services.ts`), generated from the services' specs in `backend/openapi/`. After a service's spec changes (`backend/.venv/bin/python backend/tools/export-openapi.py --service <service> > backend/openapi/<service>.json`), regenerate them; `check.sh` and CI fail while they're stale:

```bash
node scripts/sync-api-clients.mjs
```

It needs `frontend/node_modules` (`npm ci` in `frontend/`), and writes `src/api/generated/<service>.ts` in both apps. Errors come back as `ApiError`, with the service's `detail.code` as `err.code`.

## Local development (without Docker)

Requires **Python 3.13** and **Node.js 22** (versions used by the Docker images).

The services run in Docker only: the backend venv (Quick start, step 2) is for the tests, the tools, Moto and the e2e scripts, not for serving the API. See [tests.md](tests.md) for running the tests; they use `MONGODB_TEST_URI` and `REDIS_URL` (the compose `mongo` and `valkey`), never `MONGODB_URI`.

- Frontend dev server, against the compose stack's gateway:
  ```bash
  cd frontend
  cp .env.example .env   # set ASSETS_BUCKET_NAME to load app assets (avatars, splash videos, etc.) via Vite proxy
  npm install && npm run dev
  ```

## Connecting to MongoDB

Each service has its own database, named after it: `users`, `children`, `onboarding`, `discover`, `grow`, `transform`, `release` (`shared` has none). In test mode they're all on the compose `mongo` service, and in manual mode on your Atlas cluster; compose sets each service's `MONGODB_URI` (`<SERVICE>_MONGODB_URI` in `.env`, or the `mongo` container) and `MONGODB_DB_NAME`.

**Connect with mongosh** (GUI tools such as MongoDB Compass work too, with the same URI):

```bash
mongosh "mongodb://localhost:27017/?directConnection=true"
```

**Collections**, by database (plus `outbox`, `tombstones` and `guards` in each service that publishes events):

| Database | Collections |
|---|---|
| `users` | `accounts` (the account record: email, Cognito username, lock, consents, a deletion in progress), `users` (profiles) |
| `children` | `children`, `pending_uploads`, `child_intros`, `ai_reports` |
| `onboarding` | `conversations`, `child_access` |
| `discover` | `personalities`, `jobs`, `child_access`, copied inputs |
| `grow` | `growth_areas`, `jobs`, `child_access`, `world_runs`, copied inputs |
| `transform` | `plans`, `jobs`, `pending_uploads`, `child_access`, copied inputs |
| `release` | `observations`, `jobs`, `child_access`, copied inputs |

Documents carry `location`, and every index leads with it (`{location: 1, _id: 1}` unique); in the cloud each region's Atlas cluster holds its own locations' documents (one cluster per region, `GLOBAL_ROUTING_MONGO.md` 9). A user's email is in `users.accounts` and in their location's Cognito pool, nowhere else.

**Useful queries (mongosh):**

```js
use children
// A parent's children (filter by location and user_id, as the service does)
db.children.find({ location: "<location>", user_id: "<user_id>" })

use discover
// Pending or failed generation jobs
db.jobs.find({ status: { $in: ["pending", "failed"] } })
```

## Admin setup

There are no admin accounts, roles or allow-list ([cognito-auth-plan.md](cognito-auth-plan.md) 4.10): every caller is a parent, and the `auth` service that held them is deleted. An operator acts on an account with the `users.*` commands instead: `users.invite` makes one, `users.lock` / `users.unlock`, `users.delete`, `users.recover_pool` and `users.replay_deletions` (4.2, 4.9, 6.6). Locally, a user is seeded with `users.seed` (Quick start, step 5).

Neither app has an admin panel: the web app's went in phase 2c and the mobile app's in phase 2d.

---

## Google Sign-In

Google sign-in is on each user pool's managed login, through the identity stack's Google
provider ([cognito-auth-plan.md](cognito-auth-plan.md) 4.11; its secret is
`COGNITO_GOOGLE_CLIENT_SECRET`, rotated with `/rotate-secret`). The web app has no Google button
and no Google client ID of its own: its sign-in screen sends the browser to managed login, which
offers password, passkey and Google. Locally, signing in is the dev-only form (Quick start), which
has no Google, or, in [mode 2](#mode-2-the-real-sign-in-screens), the `local` pools' managed login,
with Google once their Google client is set up.

## Working with Claude Code

Each area has a `CLAUDE.md` with its rules, and `.claude/skills/` has runbooks (`/new-environment`,
`/rotate-secret`, `/diagnose-incident`, …) and the `/standards-review` audit. The list is in the
[README](../README.md#working-with-claude-code).

The skills name real files and workflows. If you rename, move or remove one, fix the skills in the
same change: `./check.sh scripts` (or `python3 scripts/check-skill-paths.py` alone) fails until
you do, and so does CI. It doesn't check section titles or what a skill says, so see
[Keeping the skills current](../README.md#keeping-the-skills-current) for the rest.
