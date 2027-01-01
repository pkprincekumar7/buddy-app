# infra-live-backend — ECS, ALB, ECR, Valkey, events (per region)

@../modules/CLAUDE.md

## This stack

- **State and applies are per region.** Each region has its own state, so `terraform-live-all`
  applies them in parallel. The `aws.ssm` provider alias writes the hand-off parameters to
  `us-east-1`, whatever the region is.
- **Adding a backend service is one entry in `local.split_services` (`services.tf`)**, plus its
  routes in `shared/service-routes.json` and its events in `backend/common/events/catalogue.json`.
  Follow `docs/infra-operations.md` → "Adding a backend service". It includes the `service` help
  text in the deploy, restart and promote workflows, which `scripts/check-service-lists.sh` checks.
- **ALB listener rules come from `shared/service-routes.json`**, and AWS allows 5 condition values
  per rule (`X-Origin-Verify` takes one). Run `node scripts/sync-gateway.mjs` after changing that
  file so the local gateway matches.
- **Service-token keys rotate by bumping `service-token-versions.json`.** That file is shared by
  every environment (`docs/infra-operations.md`, "Rotating a value").
- **dev and sbx get new NAT IPs on every apply**, which have to go into the Atlas IP access list
  (`docs/infra-operations.md`, "After every apply"). stg and prod use PrivateLink. A change to the
  network or Atlas wiring must keep both paths working.
- **Some skills describe what is inside this stack's files, and the skill path check can't see
  that.** It only checks that the files they name exist. Renaming or reshaping one of these means
  fixing those skills by hand, in the same change:
  `local.split_services` (`add-backend-service`), `runtime_sizes` and its tiers
  (`add-backend-service`, `scale-service`), `desired_count` and `worker_spot` (`scale-service`),
  `mongodb_connection_budget`, `region_capacity` (`capacity.tf`) and the
  peak-connections check in `ecs.tf` (`scale-service`, `new-environment`, `destroy-environment`),
  and `service-token-versions.json` (`rotate-secret`).
- **A destroy refuses a region that the edge stack still routes to.** To drop a region, apply
  edge without it first.
