# MongoDB Atlas — One Cluster per Region: Setup & Cutover Runbook

How the database is set up today, and the steps to give each backend region an **Atlas cluster
of its own**, so each user's data is stored in their own region (decided 2026-12-30:
[`docs/production-readiness-review.md`](docs/production-readiness-review.md), DB-01, option B;
[`docs/cognito-auth-plan.md`](docs/cognito-auth-plan.md), phase 5). For *why* the design looks
like this, see [`GLOBAL_ROUTING_MONGO.md`](./GLOBAL_ROUTING_MONGO.md), section 9.

The clusters are made by hand in the Atlas console, as the ap-south-1 one was: Terraform makes
only each region's PrivateLink endpoint (`infra-live-backend/terraform/atlas.tf`). Every step
here is the owner's: the console, the GitHub secret, the workflow runs and the data copy.

---

## Where things stand

| | Today | Target |
|---|---|---|
| Clusters | stg and prod: one Atlas **M10** each in **ap-south-1**, over PrivateLink (DB-01, DEC-02). dev and sbx: an **M0** (free) each in ap-south-1. Every environment has its own Atlas project | stg and prod: **three M10 replica sets** in their Atlas project, one per backend region. dev and sbx: unchanged (one M0 in ap-south-1; they hold no real users) |
| Used by | stg and prod: every service in ap-south-1 only (`served_from`, DEC-01). dev and sbx: every service in all three regions, all on the one M0 | Each region's services use **only their own region's cluster** |
| Data residency | Not enforced — everything is stored in ap-south-1 (India); see [docs/data-residency.md](docs/data-residency.md) | `in`, `apac`, `me` in ap-south-1; `eu` in eu-west-1; `us`, `br` in us-east-1 |
| Code | Ready (phase 5): a region-keyed `MONGODB_URIS` ([docs/ci-cd.md](docs/ci-cd.md)), each region's own connection budget (`region_capacity`, `infra-live-backend/terraform/capacity.tf`), and `403 location_not_served` for a token from a location the region doesn't serve (`backend/common/cognito.py`) | — |

```
Target layout (stg and prod; one Atlas project per environment)
┌──────────────────────────┐ ┌──────────────────────────┐ ┌──────────────────────────┐
│ ap-south-1 M10           │ │ eu-west-1 M10            │ │ us-east-1 M10            │
│ locations in, apac, me   │ │ location eu              │ │ locations us, br         │
│ one database per service │ │ one database per service │ │ one database per service │
└────────────▲─────────────┘ └────────────▲─────────────┘ └────────────▲─────────────┘
             │ PrivateLink               │ PrivateLink               │ PrivateLink
   ap-south-1 services        eu-west-1 services          us-east-1 services
```

Which locations a region holds is not kept here: it is `regions` in
[`shared/routing.json`](shared/routing.json), the same file Lambda@Edge routes API calls by and
the regional workers scope their jobs by (see [`shared/README.md`](shared/README.md)). Nothing is
sharded, so there are no zones or zone ranges.

---

## Step 0 — Check first

1. **Regionalized private endpoints.** Atlas has a project setting, *regionalized private
   endpoints*, that changes the connection strings of clusters reached by private endpoints in
   more than one region. Check in the current Atlas documentation whether a project with three
   single-region clusters, each reached by an endpoint in its own region, needs it. If it does,
   turn it on before Step 5 (it changes the ap-south-1 cluster's private string too, so do it
   with the environment stopped, Step 3), and take every connection string after turning it on.
2. **The MongoDB version.** Make the new clusters on the same major version as the ap-south-1
   one, so a dump restores cleanly.
3. **Cost.** Two more M10s per environment (stg and prod), plus PrivateLink endpoints in two
   more regions: [docs/aws-cost-estimate.md](docs/aws-cost-estimate.md).

---

## Step 1 — Make the eu-west-1 and us-east-1 clusters

For stg first, then prod, in that environment's Atlas project (`superpower-stg`,
`superpower-prod`):

1. **Create → Dedicated → M10**, AWS, region **eu-west-1** (Ireland), named e.g.
   `superpower-prod-eu-west-1`. Repeat for **us-east-1** (N. Virginia).
2. Set each one as [docs/infra-operations.md](docs/infra-operations.md) "Atlas clusters (stg and
   prod)" lists for its environment: backup (continuous restore in prod), storage
   auto-scaling, compute auto-scaling in prod, termination protection.
3. **Snapshots stay in the cluster's jurisdiction.** A cluster's snapshots are stored in its own
   region. If you turn on snapshot copy to a second region, pick one in the same jurisdiction:
   eu-west-1 → an EU region (e.g. eu-central-1); us-east-1 → a US region (e.g. us-west-2).
4. **No IP access list.** The services reach each cluster only through PrivateLink, which
   `atlas.tf` makes in each region on its apply (Step 5). The copy in Step 4 needs a temporary
   entry for the machine that runs it; nothing else does.

There is no `cn`/`ru` cluster. Those countries are blocked at registration (and at the WAF in
stg/prod); a few legacy accounts may still carry `location: "cn"/"ru"` and are already refused
(503) at the edge.

---

## Step 2 — Database users and `MONGODB_URIS`

1. **Database Access → Add New Database User**, one per service with a database (users,
   children, onboarding, discover, grow, transform, release; shared has none), **for each new
   cluster**, named `<APP_NAME>-<env>-<service>-<region>` (e.g. `superpower-prod-users-eu-west-1`),
   with the same custom role as the ap-south-1 users (**readWrite** plus the **collMod** action
   on that service's database only) and **"Restrict access to specific clusters"** set to that
   region's cluster. Restrict the existing `<APP_NAME>-<env>-<service>` users to the ap-south-1
   cluster the same way: Atlas users are project-wide by default, and a region's credentials
   should open only its own cluster.
2. Build each user's connection string from its cluster's **private-endpoint** (`-pl-0`) host
   (**Connect → Private Endpoint → Drivers**), as for ap-south-1 today.
3. **Set `MONGODB_URIS` keyed by region** in the environment's GitHub environment secret:
   `{"ap-south-1": {"users": "…", …}, "eu-west-1": {"users": "…", …}, "us-east-1": {"users":
   "…", …}}`, each region's object with every service that has a database
   ([docs/ci-cd.md](docs/ci-cd.md)). The ap-south-1 entry is today's flat object, unchanged. A
   region's apply fills its services' secrets from its own entry and refuses to run without one
   (`scripts/fill-service-secrets.sh`); secrets that already hold a value are never overwritten.

Nothing uses the new clusters yet: the environment is still served from ap-south-1.

---

## Step 3 — Stop the environment

The copy needs nothing writing to the moving locations' documents. Stop the environment as the
nightly schedule does, by destroying its stacks (`terraform-live-all`, action `destroy`; prod
needs `confirm: destroy prod`, `/destroy-environment`, "for now"). What the copy needs survives
a destroy: the Atlas clusters and their data, the uploads buckets, and the identity stack (the
user pools, the deletion ledger), which no workflow destroys.

Before the destroy, let in-flight work finish: no generation job `running` or `queued` (the
`PendingJobCount` metric at 0) and every outbox empty (`db.outbox.countDocuments({published_at:
null, set_aside_at: null})` is 0 in each service's database), so nothing is left half-done in the old region.

While no environment holds data to keep (true today: root `CLAUDE.md`, "Operating model"),
skipping Steps 3, 4 and 7 is also fine; then the moved locations' test users find no account in
their new region and are best deleted (`python -m users.delete <location> <uid>`, run in their
new region after Step 5, `docs/infra-operations.md` "Inviting users to an environment").

---

## Step 4 — Copy the eu, us and br data and uploads

Run from a machine with `mongodump`/`mongorestore` (MongoDB Database Tools 100.x), `mongosh` and
the AWS CLI. Add that machine's IP to the project's IP access list for the copy only, and use
the clusters' **standard** (not private-endpoint) connection strings with an admin user of the
project. Remove the IP entry and the admin user's access when Step 7 is done.

For each target region and its locations — eu-west-1: `eu`; us-east-1: `us`, `br`:

1. **Copy each service's documents for those locations.** Every collection the services make
   carries `location` except two: `index_builds` (each cluster builds its own indexes on the
   services' first start) and `inbox` (event ids, expiring in 15 days). Skip both:

   ```bash
   SRC='mongodb+srv://<admin>:<pass>@<ap-south-1 cluster host>/'
   DST='mongodb+srv://<admin>:<pass>@<eu-west-1 cluster host>/'
   QUERY='{"location": {"$in": ["eu"]}}'          # us-east-1: ["us", "br"]
   for db in users children onboarding discover grow transform release; do
     for coll in $(mongosh "$SRC$db" --quiet --eval 'db.getCollectionNames().join(" ")'); do
       case "$coll" in index_builds|inbox|system.*) continue ;; esac
       mongodump --uri="$SRC" --db="$db" --collection="$coll" --query="$QUERY" --out=dump
     done
   done
   mongorestore --uri="$DST" --noIndexRestore dump
   ```

   `--noIndexRestore`: the services create their own indexes and validators on their first
   start (`runtime.prepare()`, `docs/infra-operations.md` "MongoDB indexes: built once per
   release"), as they do on an empty cluster.
2. **Check the counts.** For every collection copied, the source's
   `countDocuments(<QUERY>)` equals the target's `countDocuments({})`.
3. **Copy the uploads.** Each region has its own uploads bucket (`UPLOADS_BUCKET_NAMES`), and a
   photo's key is `uploads/<location>/…` (`backend/common/uploads.py`), the same in every
   bucket, so the stored keys need no change:

   ```bash
   aws s3 sync "s3://<ap-south-1 uploads bucket>/uploads/eu/" "s3://<eu-west-1 uploads bucket>/uploads/eu/"
   ```

   (us-east-1: `uploads/us/` and `uploads/br/`.) Check the object counts match.

---

## Step 5 — Serve every region from its own cluster

1. **Drop the environment from `served_from`** in `shared/routing.json`, run
   `node scripts/sync-routing.mjs`, and commit the result (it regenerates
   `backend/common/regions_data.py`, so it is a backend release). Without it, Terraform refuses
   the environment's backend in eu-west-1 and us-east-1 (`infra-live-backend/terraform/variables.tf`).
2. **Apply the whole environment** with all three regions: `terraform-live-all`, action `apply`,
   `backend_regions` `ap-south-1,eu-west-1,us-east-1`, as `/restart-environment` brings back a
   destroyed environment; stg first, then prod on the same commit (prod applies only what stg
   applied, and its run applies only infrastructure: then `promote-live-backend` and
   `promote-live-frontend` from stg). The run stops if a region has no identity stack
   (`terraform-live-identity`). Each region's apply makes its PrivateLink endpoint (`atlas.tf`)
   and fills its service secrets from its `MONGODB_URIS` entry; the edge then routes each
   location to its own region (`infra-live-edge/terraform/routing.tf`).
3. **Each region's budget.** One M10 per region gives each region 1050 connections (70% of 1500),
   so `mongodb_connection_budget` holds as it is. A region that needs another budget or pool
   size gets a `region_capacity` entry in the environment's tfvars
   (`infra-live-backend/terraform/capacity.tf`, `/scale-service`).
4. **Replay the deletion ledger** for each moved location, in its new region:
   `python -m users.replay_deletions <location>` (`docs/infra-operations.md`, "Inviting users to
   an environment"). The copy was taken from a live cluster, so it should find nothing; it makes
   sure no account erased before the copy is back.

---

## Step 6 — Check

- The smoke test passes (`scripts/smoke.sh`: the full-stack run's smoke job, or the promotes'
  in prod).
- A test account in each moved location (`eu`, `us`, `br`) signs in and sees its children and
  photos; one in `in` still does.
- Each new cluster's **Metrics** show connections from its own region's tasks; the ap-south-1
  cluster's connection count drops.
- No `location_not_served` warnings in the services' logs beyond a few at the switch (the edge
  routes by the token's pool, so the 403 is a backstop).

---

## Step 7 — Delete the moved data from ap-south-1

Only after Step 6. This is permanent: the copies in eu-west-1 and us-east-1 are the only ones
left. For each service database, delete the moved locations' documents from the ap-south-1
cluster, and the moved uploads from the ap-south-1 bucket:

```bash
for db in users children onboarding discover grow transform release; do
  mongosh "$SRC$db" --quiet --eval '
    db.getCollectionNames().filter(c => !c.startsWith("system.")).forEach(c =>
      print(c, db[c].deleteMany({location: {$in: ["eu", "us", "br"]}}).deletedCount))'
done
aws s3 rm --recursive "s3://<ap-south-1 uploads bucket>/uploads/eu/"   # and uploads/us/, uploads/br/
```

The ap-south-1 cluster's **backups** still hold the moved documents until they expire (and its
snapshot copy, if on): note it in [docs/data-residency.md](docs/data-residency.md) until the
retention window has passed. Then remove the copy machine's IP entry (Step 4).

---

## Local development

Any single MongoDB **replica set** works (the services use transactions and change streams, which
a standalone server lacks). The compose stack's `mongo` service is a single-node replica set, and
every service in compose connects to it with its own database (`MONGODB_DB_NAME` = the service):

```
# inside compose (set by docker-compose.yml):
MONGODB_URI=mongodb://mongo:27017/?directConnection=true
# from the host (tests: MONGODB_TEST_URI):
mongodb://localhost:27017/?directConnection=true
```

Local workers process every location: region scoping is off when `APP_ENV=local`, which compose
sets, and so is the `location_not_served` check.

---

## Adding a country, location or region

Everything starts in [`shared/routing.json`](shared/routing.json) — see
[`shared/README.md`](shared/README.md) for the rules and per-change steps. In short: edit the file,
run `node scripts/sync-routing.mjs`, commit the regenerated files, deploy backend + frontends
together, and apply the edge Terraform (it reads the JSON directly). Atlas-specific extras:

- **New location** on an existing region: nothing in Atlas; its documents go in that region's
  cluster.
- **New AWS region:** make its cluster and database users (Steps 1–2) and add its entry to
  `MONGODB_URIS`; deploy the backend there; add it to the edge's `backend_regions`.

---

## Checklist (per environment, stg then prod)

- [ ] Step 0 checked: regionalized private endpoints, the MongoDB version, the cost
- [ ] eu-west-1 and us-east-1 M10s made, set as `docs/infra-operations.md` lists; snapshots in-jurisdiction
- [ ] One database user per service per region, restricted to its own cluster; `readWrite` plus `collMod` on its own database only
- [ ] `MONGODB_URIS` keyed by region, every region with every service
- [ ] Environment stopped with no job or outbox row pending; data and uploads copied; counts match
- [ ] `served_from` entry removed, synced, committed; full apply in all three regions (stg first)
- [ ] `users.replay_deletions` run for `eu`, `us`, `br` in their new regions
- [ ] Smoke test and sign-ins pass in each location
- [ ] Moved documents and uploads deleted from ap-south-1; the copy machine's IP entry removed
- [ ] `docs/data-residency.md` updated (the backups note, then the new state)

---

## Key design decisions

### One cluster per region, not a Global Cluster

Chosen 2026-12-30 (DB-01 option B): three M10 replica sets cost far less than a Global Cluster
(M30 or larger, sharded), each region can be sized on its own, and nothing needs sharding
commands or zone ranges. What it gives up: one connection string for every region; each region
has its own (`MONGODB_URIS` keyed by region).

### No global email index

An email is unique within a location: its Cognito pool refuses a second account, and
`users.accounts` has a unique `{ location: 1, email: 1 }` index. The same email in two locations
is two accounts, each in its own region's cluster
([docs/cognito-auth-plan.md](docs/cognito-auth-plan.md) 4.1). Sign-in needs no database read: the
user picks their location before signing in, which picks the pool.

### Transactions stay in one cluster

The services use transactions (for example account-deletion start, job creation), each within one
user's documents in one service's database, so in one region's cluster. Account deletion's record
sits on the user's `users.accounts` document (`backend/users/app/deletion.py`,
docs/cognito-auth-plan.md 4.9).

### `location` is immutable

Set by the invitation, from the user's country, which picks their pool; never changed when a user
moves. Changing it would move the Cognito user and all of a user's documents to another region
with no atomic guarantee, and GDPR allows data to stay where it was lawfully collected.

### TTL indexes can't include `location`

MongoDB TTL indexes must be single-field, so they don't lead with `location`; each region's
cluster expires its own documents. `jobs` uses `completed_at` (7 days), and the outbox,
tombstones and guards their own timestamps.
