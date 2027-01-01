# Adding and removing regions

An environment grows one region at a time. Each region has two parts, applied separately:

- **its identity stack** (`infra-live-identity`, `terraform-live-identity.yml`): the user pools
  of the region's locations, with their triggers, SES and deletion ledger. Long-lived: no
  workflow destroys it.
- **its backend** (`infra-live-backend`, applied by `terraform-live-all.yml` with the region
  in `backend_regions`): the VPC, ALB, ECS services and Valkey that serve those locations.

The regions and their locations are in `shared/routing.json`:

| Region | Locations |
|---|---|
| `ap-south-1` | `in`, `apac`, `me` |
| `eu-west-1` | `eu` |
| `us-east-1` | `us`, `br` |

## What "live" means

A location is **live** in an environment once its region's identity stack is applied there.
Terraform finds the live locations itself, from the identity stack's SSM parameters
(`/<app>/<env>/identity/<location>/issuer`, in us-east-1):

- **the edge** (`infra-live-edge/terraform/identity.tf`) builds only the live locations' pools
  into its Lambda@Edge functions: their issuers, app clients, keys and sign-in domains;
- **the backend** (`infra-live-backend/terraform/identity.tf`) trusts only the live locations'
  tokens (`COGNITO_POOLS`, `COGNITO_CLIENT_IDS`), and its `users` service manages only the
  live pools of the locations it serves, with their deletion ledgers.

So applying the identity stack in a new region changes nothing until the next full-stack apply,
which picks the new pools up.

**What the full stack refuses** (the "0 · Identity stack applied" job of
`terraform-live-all.yml`, and the same postconditions in both stacks' `identity.tf`):

- a plan or apply when no location is live: apply the identity stack in at least one region
  first;
- in dev and sbx, a backend region whose own identity stack isn't applied: that region serves
  its own locations, so their pools must exist. stg and prod are served from one region
  (`served_from` in `shared/routing.json`), which serves every live location, so this rule
  doesn't apply to them.

The job's log lists the regions with an identity stack and the live locations: check them on
the first run after each change.

**What a user sees at each stage**, for a country whose location is:

| State | Web and mobile sign-in |
|---|---|
| not live (no identity stack in its region) | The sign-in screen says the region isn't available (`unknown_location` from the edge; the mobile app built without that pool says the same) |
| live, but its region has no backend (dev and sbx only) | Sign-in works; API calls get a 503 from the edge, as there's nowhere to route them |
| live, with its backend (or `served_from`) | Works |

## Before a region's first apply in an environment

Once per region and environment, before any step below:

1. **The deploy role** can list the identity parameters. With `AdministratorAccess` there's
   nothing to do; a scoped policy needs `ssm:GetParametersByPath` on
   `arn:aws:ssm:us-east-1:<account>:parameter/<app>/<env>/identity*` (as well as the
   `ssm:GetParameter` it already has).
2. **The network:** the environment's `vpc_cidrs` in
   `infra-live-backend/terraform/tfvars/<env>.tfvars` has an entry for the region
   (`docs/environments.md` §3.3). Every existing region is already listed.
3. **GitHub environment variables** (`docs/ci-cd.md`, "Required GitHub environment variables
   and secrets"): the region's ACM certificate ARN in `ACM_CERTIFICATE_ARNS`, and its buckets in
   `UPLOADS_BUCKET_NAMES` and `REGIONAL_LOGGING_BUCKET_NAMES` (made once per account,
   `docs/environments.md` §4). In dev and sbx, only for a region that gets a backend.
4. **Quotas** in the region (`docs/environments.md` §5): the Fargate vCPU quota and Elastic IPs,
   for a region that gets a backend.
5. **MongoDB:** dev and sbx share one M0 cluster, so `mongodb_connection_budget` is split
   across the backend regions (`docs/environments.md` §3.3): lower it, with the `max_capacity`
   values, when a second region gets a backend. Where a region has its own cluster
   (`region_capacity`), create it and its users and add the region to `MONGODB_URIS` first.

## Adding a region to an environment

Take dev, adding `us-east-1` next to `ap-south-1`:

1. **Apply its identity stack:** `terraform-live-identity.yml`, environment `dev`,
   `aws_regions = us-east-1`, `action = plan`, then `apply`. Only the new region: the others
   keep their own state. Prod only after stg at the same commit.
2. **Google sign-in** (where `COGNITO_GOOGLE_CLIENT_ID` is set): add each new pool's
   `https://<pool's auth domain>/oauth2/idpresponse` to the Google OAuth client's authorised
   redirect URIs. The domains are in the apply's output and in SSM
   (`/<app>/<env>/identity/<location>/domain`).
3. **stg and prod:** request SES production access in the new region before the first
   invitation from its pools (the identity workflow warns while it's in the sandbox).
4. **Apply the full stack:** `terraform-live-all.yml`, `action = plan`, then `apply`, with
   `backend_regions` as the **full** set the environment should run, such as
   `ap-south-1,us-east-1` (dev and sbx), or `ap-south-1` as before (stg and prod, while
   `served_from` holds). The edge and the backend in every region pick up the new pools; check
   the identity job's "Live locations" line and, in the backend and edge plans, the
   `COGNITO_POOLS` keys and the pools in the Lambda@Edge functions.
5. **dev and sbx, a new backend region:** add its NAT IPs to the Atlas IP access list after the
   apply (`docs/infra-operations.md`, "After every apply").
6. **The mobile app:** its pools are built in at build time (`scripts/mobile-pools.sh` leaves
   out a location without a pool, with a notice), so build and release the app again for its
   users to sign in to the new locations.
7. **Users:** invite them to the new locations (`docs/infra-operations.md`, "Inviting users to
   an environment").

The identity stack can also go first in every region the environment will ever have, and the
backends follow one at a time: each full-stack apply then needs only the selected backend
regions' identity stacks.

### A region new to the project

For a fourth region, before the steps above:

1. Add it with its locations to `shared/routing.json` and run `node scripts/sync-routing.mjs`
   (`shared/README.md`). Moving a location to it from another region is a business and
   compliance decision; while no environment holds data, it needs no migration.
2. Add its `vpc_cidrs` entry to every environment's tfvars.
3. Follow `docs/infra-architecture-multi-region.md`, "Checklist for Activating a New Region",
   for what the stacks need (certificate, buckets, Atlas).
4. Run the narrow checks: `./check.sh terraform scripts frontend app`.

### stg and prod beyond one region

stg and prod are served from `ap-south-1` only while `served_from` names them (until the
per-region Atlas clusters, DEC-01). A backend in another region is refused there. Every live
location is served from `ap-south-1` meanwhile, so adding a region to stg or prod is steps 1–4
and 6–7 above with `backend_regions = ap-south-1`. Serving a region from its own backend needs
its Atlas cluster, then the environment's entry removed from `served_from`.

## Removing a region from an environment

This takes away the region's **backend**; its pools stay, and so do its users' accounts.

1. **The edge first:** `terraform-live-edge.yml` with `backend_regions` without the region (same
   `bootstrap_region`, unless the region being dropped is it). Its locations' API calls then get
   a 503 in dev and sbx.
2. **The backend:** `terraform-live-backend.yml`, `plan-destroy`, then `destroy`, for that
   region only. It refuses while the edge still routes there.
3. **The region maps:** drop the region from `ACM_CERTIFICATE_ARNS`, `UPLOADS_BUCKET_NAMES`,
   `REGIONAL_LOGGING_BUCKET_NAMES`, and the scheduler's `target_aws_regions` (re-apply the
   scheduler), so the next start doesn't bring it back.
4. **MongoDB:** recompute `mongodb_connection_budget` for the remaining regions where they share
   a cluster.

The `destroy-environment` skill (`region`) walks through these steps.

**The identity stack isn't removed by any workflow** (`docs/cognito-auth-plan.md` 6.2): its
pools hold the users' accounts. Taking a region's locations out of service for good, pools
included, is a decision about those accounts (export, notice, deletion under the retention
rules in `docs/compliance.md`), done by hand outside the workflows. Until then the locations
stay live: users can still sign in, and in dev and sbx their API calls get a 503.
