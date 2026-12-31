variable "aws_region" {
  description = "AWS region to deploy resources. This module is applied once per region as an independent stack (its state key already includes {region} — see provider.tf); each region needs its own ACM cert, uploads bucket, and logging bucket, each this region's entry of the ACM_CERTIFICATE_ARNS, UPLOADS_BUCKET_NAMES and REGIONAL_LOGGING_BUCKET_NAMES GitHub environment variables (terraform-live-backend.yml)."
  type        = string

  validation {
    condition     = contains(keys(jsondecode(file("${path.module}/../../shared/routing.json")).regions), var.aws_region)
    error_message = "aws_region must be one of shared/routing.json's regions: ${join(", ", keys(jsondecode(file("${path.module}/../../shared/routing.json")).regions))}."
  }

  # An environment in routing.json's served_from runs in that region only (stg and prod
  # until their other regions' Atlas clusters are made: production-readiness review,
  # DEC-01); nothing routes elsewhere.
  validation {
    condition     = lookup(lookup(jsondecode(file("${path.module}/../../shared/routing.json")), "served_from", {}), var.environment, var.aws_region) == var.aws_region
    error_message = "${var.environment} is served from one region only (shared/routing.json served_from, DEC-01): its backend can't be applied in ${var.aws_region}."
  }
}

variable "app_name" {
  description = "Application name used for resource naming and tagging"
  type        = string
}

variable "environment" {
  description = "Deployment environment (dev, sbx, stg, prod)"
  type        = string

  validation {
    condition     = contains(["dev", "sbx", "stg", "prod"], var.environment)
    error_message = "environment must be one of: dev, sbx, stg, prod."
  }
}

# -- Networking ---------------------------------------------------------------

# One /16 per (environment, region), so any two backend VPCs can later be
# peered or joined by a Transit Gateway — e.g. eu-west-1/us-east-1 reaching
# the ap-south-1 Atlas cluster privately (DEC-01 = B), or an Atlas Global
# Cluster (DB-01 Stage 2). Identical CIDRs would rule that out, and changing a
# VPC or subnet CIDR later replaces everything inside it (NET-01).
#
# Every environment lists all supported regions, deployed or not, so each
# region's block is reserved up front. Plan (10.<env base + region index>):
#   dev 10.2-4, stg 10.12-14, prod 10.22-24, sbx 10.32-34 — ap-south-1 first.
# Keep the Atlas project CIDR outside 10.0.0.0/8 (e.g. 192.168.248.0/21).
# Subnets are derived from the block in vpc.tf; they aren't configurable.
variable "vpc_cidrs" {
  description = "Backend VPC CIDR per AWS region, for this environment — a /16 per region, unique across regions (and, by the plan above, across environments). The VPC uses the entry for aws_region; subnets are derived from it with cidrsubnet() in vpc.tf."
  type        = map(string)

  validation {
    condition     = contains(keys(var.vpc_cidrs), var.aws_region)
    error_message = "vpc_cidrs has no entry for aws_region — add this region's /16 to tfvars/<env>.tfvars."
  }

  validation {
    condition     = alltrue([for r in keys(var.vpc_cidrs) : contains(keys(jsondecode(file("${path.module}/../../shared/routing.json")).regions), r)])
    error_message = "vpc_cidrs keys may only be shared/routing.json's regions: ${join(", ", keys(jsondecode(file("${path.module}/../../shared/routing.json")).regions))}."
  }

  validation {
    condition = alltrue([
      for c in values(var.vpc_cidrs) :
      can(cidrnetmask(c)) && endswith(c, "/16") && can(cidrsubnet(c, 0, 0)) && cidrsubnet(c, 0, 0) == c && startswith(c, "10.")
    ])
    error_message = "Every vpc_cidrs value must be a 10.x.0.0/16 network address (e.g. \"10.22.0.0/16\") — the subnet layout in vpc.tf assumes a /16, and 10.0.0.0/8 keeps it clear of the Atlas CIDR."
  }

  validation {
    condition     = length(distinct(values(var.vpc_cidrs))) == length(var.vpc_cidrs)
    error_message = "vpc_cidrs values must be unique — two regions with the same CIDR can never be peered (NET-01)."
  }
}

variable "nat_gateway_count" {
  description = "Number of NAT Gateways to provision (1 for dev/sbx, 2 for stg, 3 for prod). Each NAT GW is placed in a distinct public subnet AZ. Private subnets without a dedicated NAT GW share the nearest one."
  type        = number

  validation {
    condition     = contains([1, 2, 3], var.nat_gateway_count)
    error_message = "nat_gateway_count must be 1, 2, or 3."
  }
}

variable "origin_verify_secret" {
  description = "Shared secret CloudFront attaches as the X-Origin-Verify header on every request to this ALB (see infra-live-edge's alb-backend origin custom_header). The listener rule in alb.tf rejects any request missing or mismatching it with a fixed 403, so traffic that reaches this ALB via the shared AWS CloudFront IP range but did not pass through this app's own CloudFront distribution — and therefore never hit the Lambda@Edge token check — is rejected before reaching ECS. Must equal infra-live-edge's origin_verify_secret; both are set from the same ORIGIN_VERIFY_SECRET GitHub Environment Secret. Rotate with origin_verify_secret_next below — see docs/infra-operations.md \"Rotating the origin-verify secret\"."
  type        = string
  sensitive   = true
}

variable "origin_verify_secret_next" {
  description = "Incoming X-Origin-Verify value during a rotation, from the optional ORIGIN_VERIFY_SECRET_NEXT GitHub Environment Secret. When set, the ALB listener rule accepts BOTH it and origin_verify_secret (http_header values are OR-matched), so CloudFront can switch to it with zero 403s. Empty (the default) outside a rotation. See docs/infra-operations.md \"Rotating the origin-verify secret\"."
  type        = string
  sensitive   = true
  default     = ""
  nullable    = false
}

variable "elasticache_replica_count" {
  description = "Number of replica nodes (0 = primary only; 1 = primary + 1 replica; 2 = primary + 2 replicas). dev/sbx/stg: 0, prod: 1."
  type        = number

  validation {
    condition     = contains([0, 1, 2], var.elasticache_replica_count)
    error_message = "elasticache_replica_count must be 0, 1, or 2."
  }
}

variable "elasticache_multi_az" {
  description = "Enable automatic failover and multi-AZ. Must be false when elasticache_replica_count = 0. dev/sbx/stg: false, prod: true."
  type        = bool
}

variable "elasticache_preferred_azs" {
  description = "Valkey's availability zones per region, in order of preference: the first elasticache_replica_count + 1 hold the nodes, primary first. A region not listed (the usual case) lets AWS choose. Not set in tfvars: which zone is full changes from day to day, so the Apply step sets it with -var only when retrying a create that found a zone full (scripts/valkey-capacity.sh). Read only when the group is created."
  type        = map(list(string))
  default     = {}

  validation {
    condition     = alltrue([for r, azs in var.elasticache_preferred_azs : alltrue([for az in azs : can(regex("^${r}[a-z]$", az))])])
    error_message = "elasticache_preferred_azs: each zone must be in the region it's listed under (e.g. \"ap-south-1\" = [\"ap-south-1b\"])."
  }
}

# -- DNS / TLS ----------------------------------------------------------------

variable "subdomain_internal" {
  description = "Internal subdomain prefix for the ALB (e.g. 'superpower-internal' → superpower-internal-dev-ap-south-1.learning-dev.com in dev/ap-south-1)"
  type        = string
}

variable "domain_name" {
  description = "Root domain name (e.g. learning-dev.com)"
  type        = string
}

variable "hosted_zone_id" {
  description = "Route 53 hosted zone ID for the domain"
  type        = string
}

variable "acm_certificate_arn" {
  description = "ACM certificate ARN in the backend region covering the internal ALB subdomain"
  type        = string
}

# -- S3 -----------------------------------------------------------------------

variable "assets_bucket_name" {
  description = "Pre-existing S3 bucket name for backend application use (us-east-1, shared across regions)"
  type        = string
}

# -- Database ------------------------------------------------------------------

# -- ElastiCache ---------------------------------------------------------------

variable "elasticache_node_type" {
  description = "ElastiCache (Valkey) node type. dev/sbx: cache.t4g.micro, stg: cache.t4g.small, prod: cache.t4g.medium."
  type        = string
}

# -- ECS / Fargate -------------------------------------------------------------

variable "runtime_sizes" {
  description = <<-EOT
    Task size and count per runtime tier (docs/backend-design.md, 15.3). Every
    runtime in services.tf uses one tier:
      http              — the HTTP services (users, children, the circles, shared)
      worker            — the users, children and onboarding workers
      generating-worker — discover, grow, transform and release workers (LLM jobs)
      collector         — the OpenTelemetry collector
    desired_count is the initial count (deploys and autoscaling own it after);
    min_capacity / max_capacity bound autoscaling.
  EOT
  type = map(object({
    cpu           = number
    memory        = number
    desired_count = number
    min_capacity  = number
    max_capacity  = number
  }))

  validation {
    condition     = length(setsubtract(["http", "worker", "generating-worker", "collector"], keys(var.runtime_sizes))) == 0
    error_message = "runtime_sizes needs every tier: http, worker, generating-worker, collector."
  }
  validation {
    condition = alltrue([
      for t in values(var.runtime_sizes) : t.min_capacity >= 1 && t.min_capacity <= t.desired_count && t.desired_count <= t.max_capacity
    ])
    error_message = "Each tier needs 1 <= min_capacity <= desired_count <= max_capacity (a consumer always keeps one task polling, 15.5)."
  }
}

variable "otel_collector_image" {
  description = "The OpenTelemetry collector's image (AWS Distro for OpenTelemetry), pinned. It reads its configuration from AOT_CONFIG_CONTENT (otel_collector.tf)."
  type        = string
  default     = "public.ecr.aws/aws-observability/aws-otel-collector:v0.40.0@sha256:cdd2092033efbad8f4289eb53c2d729fdc2167b5395d71c175628f7eb1eb78aa"
}

variable "worker_spot" {
  description = "How the workers spread over Fargate Spot (production-readiness review, TF-03): the first on_demand_base tasks of each worker on demand, then spot_weight Spot tasks for each further on-demand one. spot_weight = 0: on demand only. Spot tasks can be stopped with 2 minutes' notice; a worker finishes the job in hand on SIGTERM (APP-06) and an unfinished one is claimed again (JOB-01). HTTP services stay on demand."
  type = object({
    on_demand_base = number
    spot_weight    = number
  })
  default = { on_demand_base = 1, spot_weight = 3 }

  validation {
    condition     = var.worker_spot.on_demand_base >= 0 && var.worker_spot.spot_weight >= 0 && var.worker_spot.spot_weight <= 1000
    error_message = "worker_spot: on_demand_base and spot_weight must be 0 or more (spot_weight at most 1000)."
  }
}

variable "mongodb_connection_budget" {
  description = "MongoDB connections this region's tasks may open at most (TF-03, DB-02): the Atlas cluster's connection limit (M0: 500, M10: 1500, M20/M30: 3000), or 70% of it for headroom as prod does (DB-01), divided between the regions that share the cluster; a region with its own cluster can have its own in region_capacity. Every Mongo runtime's peak task count (its max_capacity, or a deploy's surge if larger) times (mongodb_max_pool_size + 6 monitoring connections, 2 per replica-set member) must fit; the plan fails otherwise."
  type        = number

  validation {
    condition     = var.mongodb_connection_budget >= 1
    error_message = "mongodb_connection_budget must be positive."
  }
}

variable "mongodb_max_pool_size" {
  description = "MongoDB connections per task (MONGODB_MAX_POOL_SIZE). Every task's pool, plus its monitoring connections, counts toward the Atlas cluster's limit: mongodb_connection_budget checks the total (15.3, TF-03)."
  type        = number
  default     = 5
}

variable "region_capacity" {
  description = <<-EOT
    Per-region values in place of the environment's, keyed by AWS region (docs/cognito-auth-plan.md
    2.3, option B: each region has its own Atlas cluster, so its connection budget follows its
    own cluster's tier). A region listed here takes mongodb_connection_budget,
    mongodb_max_pool_size and any tier's max_capacity from its entry; whatever the entry leaves
    out, and every region not listed, uses the environment's values. Empty by default: an M10
    per region fits the environment's budget as it stands.
  EOT
  type = map(object({
    mongodb_connection_budget = optional(number)
    mongodb_max_pool_size     = optional(number)
    max_capacity              = optional(map(number), {})
  }))
  default = {}

  validation {
    condition     = length(setsubtract(keys(var.region_capacity), keys(jsondecode(file("${path.module}/../../shared/routing.json")).regions))) == 0
    error_message = "region_capacity's keys must be shared/routing.json's regions."
  }
  validation {
    condition = alltrue([
      for r in values(var.region_capacity) : (
        (r.mongodb_connection_budget == null ? true : r.mongodb_connection_budget >= 1)
        && (r.mongodb_max_pool_size == null ? true : r.mongodb_max_pool_size >= 1)
      )
    ])
    error_message = "region_capacity: mongodb_connection_budget and mongodb_max_pool_size must be positive."
  }
  validation {
    condition = alltrue(flatten([
      for r in values(var.region_capacity) : [
        for tier, n in r.max_capacity : contains(keys(var.runtime_sizes), tier) && n >= var.runtime_sizes[tier].desired_count
      ]
    ]))
    error_message = "region_capacity: each max_capacity names a runtime_sizes tier and is at least that tier's desired_count."
  }
}

variable "enable_execute_command" {
  description = "Enable ECS Exec (aws ecs execute-command) for live container debugging. Disable in prod."
  type        = bool
}

# -- Application settings ------------------------------------------------------

variable "openai_model" {
  description = "OpenAI model identifier (gpt-5.4-mini is a valid, tested model identifier — not a typo)"
  type        = string
}

variable "anthropic_model" {
  type = string
}

variable "gemini_model" {
  type = string
}

variable "llm_timeout_seconds" {
  type = number

  # A stopping worker gets this + 30 s to finish its LLM call (services.tf, stop_timeout),
  # and Fargate allows at most 120 s.
  validation {
    condition     = var.llm_timeout_seconds >= 10 && var.llm_timeout_seconds <= 90
    error_message = "llm_timeout_seconds must be 10–90: a stopping worker gets it + 30 s, and Fargate's stop timeout is at most 120 s."
  }
}

variable "llm_hourly_limit" {
  type = number
}

# -- Photo URLs (EDGE-05) -------------------------------------------------------

variable "uploads_url_ttl_seconds" {
  description = "How long an S3 presigned GET URL for a photo stays valid (seconds). Also bounds how long a deleted photo stays reachable through an already-issued URL. A URL can end sooner if the task role's temporary credentials expire first."
  type        = number
  default     = 3600

  validation {
    condition     = var.uploads_url_ttl_seconds >= 300 && var.uploads_url_ttl_seconds <= 86400
    error_message = "uploads_url_ttl_seconds must be between 300 (5 min) and 86400 (24 h)."
  }
}

variable "cookie_domain" {
  description = "The public CloudFront FQDN (derived in the workflow): the web app's origin (PUBLIC_ORIGINS, the uploads bucket's CORS)"
  type        = string
}

# -- S3 (managed externally — Terraform configures, does not create) ----------

variable "uploads_bucket_name" {
  description = "Pre-existing S3 bucket for user uploads (backend region); Terraform manages CORS, lifecycle, and IAM only"
  type        = string
}

variable "regional_logging_bucket_name" {
  description = "Pre-existing S3 logging bucket in this backend region (ALB access logs, regional CloudTrail, VPC flow logs, the API canary's run artifacts — all write to this one bucket). Must be non-empty when enable_cloudtrail, enable_alb_access_logs, enable_vpc_flow_logs or enable_api_canary is true."
  type        = string
  default     = ""

  validation {
    condition     = !(var.enable_cloudtrail || var.enable_alb_access_logs || var.enable_vpc_flow_logs || var.enable_api_canary) || length(var.regional_logging_bucket_name) > 0
    error_message = "regional_logging_bucket_name must be set when enable_cloudtrail, enable_alb_access_logs, enable_vpc_flow_logs or enable_api_canary is true."
  }
}

# -- Observability -------------------------------------------------------------

variable "log_retention_days" {
  description = "CloudWatch log retention in days. 7 = dev/sbx, 30 = stg, 365 = prod: CERT-In wants 180 days of logs kept in India, and India's DPDP Rules a year (docs/compliance.md C-30)."
  type        = number
  default     = 90
}

variable "ops_email" {
  description = "Operator email address for CloudWatch alarm SNS notifications. Must be non-empty when enable_ops_email = true."
  type        = string
  default     = ""

  validation {
    condition     = !var.enable_ops_email || length(var.ops_email) > 0
    error_message = "ops_email must be set when enable_ops_email = true."
  }
}

variable "enable_ops_email" {
  description = "Create an SNS email subscription for CloudWatch alarm notifications. Set per environment in tfvars."
  type        = bool
  default     = false
}

variable "enable_basic_alarms" {
  description = "Create ALB HealthyHostCount and 5XX alerting alarms. true on stg and prod, false on dev/sbx."
  type        = bool
  default     = false
}

variable "enable_api_canary" {
  description = "Run a CloudWatch Synthetics canary that calls this region's ALB /api/health every 5 minutes with the origin-verify header, alarming after two failed runs (canary.tf, production-readiness review OBS-01 fix 8). About $10.50 a month per region. Needs regional_logging_bucket_name (its artifacts) and the alerts topic. true on stg and prod, false on dev/sbx."
  type        = bool
  default     = false
}

variable "enable_all_alarms" {
  description = "Create full set of ECS, Redis, and ALB alerting alarms (superset of enable_basic_alarms). true on stg and prod."
  type        = bool
  default     = false
}

variable "enable_dashboard" {
  description = "Create CloudWatch dashboard. true on prod, optional on stg, false on dev/sbx."
  type        = bool
  default     = false
}

variable "xray_default_sampling_rate" {
  description = "Share of ordinary traces the OpenTelemetry collector keeps (tail sampling, otel_collector.tf); every error and slow trace is kept regardless. 0.05 (5%%) for dev/sbx/stg, 0.01 (1%%) for prod."
  type        = number
  default     = 0.05
}

variable "enable_container_insights" {
  description = "Turn on ECS Container Insights for the backend cluster (task-level CPU/memory/network/storage, task counts, performance log events). It costs $0.30 per metric per month, and a cluster publishes about 12 + 25 × (number of services) metrics. Nothing in this stack depends on it: autoscaling, alarms and the dashboard use the free AWS/ECS and AWS/ApplicationELB metrics. prod: true; dev/sbx/stg: false."
  type        = bool
  default     = true
}

# -- Security ------------------------------------------------------------------

variable "enable_guardduty" {
  description = "Provision GuardDuty detector with ECS Runtime Monitoring in this backend region, created and destroyed with the environment (its own AWS account). false on dev/sbx, true on stg/prod. Environments sharing an account: only one may set it (docs/environments.md, 5)."
  type        = bool
  default     = true
}

variable "enable_cloudtrail" {
  description = "Provision CloudTrail regional trail in this backend region, created and destroyed with the environment (its own AWS account; CloudTrail Event history covers the gaps). false on dev/sbx, true on stg/prod."
  type        = bool
  default     = true
}

variable "enable_alb_access_logs" {
  description = "Enable ALB access logs to regional_logging_bucket_name (see alb.tf's access_logs block). Independent of enable_cloudtrail — both happen to be set the same way per environment today (false on dev/sbx, true on stg/prod), but either can be flipped on its own without affecting the other. Both share the same bucket/policy resource (see s3.tf), so either flag being true is enough to create the policy."
  type        = bool
  default     = false
}

variable "enable_vpc_flow_logs" {
  description = "Log every flow of the backend VPC to regional_logging_bucket_name under vpc-flow-logs/, as Parquet (production-readiness review, L10; modules/network). About $0.28 per GB delivered plus S3 storage. prod: true; dev/sbx/stg: false."
  type        = bool
  default     = false
}

variable "enable_ecr_enhanced_scanning" {
  description = "Turn this account and region's ECR registry to enhanced scanning (Amazon Inspector): every image of this app's repositories is scanned on push and rescanned as new CVEs come out (production-readiness review, L19; ecr.tf). About $0.09 per image pushed and $0.01 per rescan. Registry-wide, so only one stack per account and region may set it. prod: true; dev/sbx/stg: false (basic scan on push)."
  type        = bool
  default     = false
}

variable "llm_tokens_alarm_per_hour" {
  description = "Alarm when every circle's LLM tokens (input and output) in an hour pass this (JOB-03). Set it a few times above the busiest normal hour."
  type        = number
  default     = 5000000

  validation {
    condition     = var.llm_tokens_alarm_per_hour > 0
    error_message = "llm_tokens_alarm_per_hour must be positive."
  }
}

# The AWS accounts promote-live-backend copies this environment's images to, when
# they're other accounts (production-readiness review, CI-09): each gets pull on every
# service repository. Empty (the default): no repository policy; same-account promotes
# need none.
variable "ecr_pull_account_ids" {
  description = "AWS account IDs allowed to pull this environment's service images (promote targets in other accounts)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for id in var.ecr_pull_account_ids : can(regex("^[0-9]{12}$", id))])
    error_message = "ecr_pull_account_ids must be 12-digit AWS account IDs."
  }
}

variable "repository" {
  description = "The GitHub repository (owner/name) this stack is applied from, for the Repo default tag (L2). The workflows pass github.repository."
  type        = string
  default     = ""
}

variable "atlas_project_id" {
  description = "The Atlas project holding this environment's M10 cluster. Set (stg, prod): Terraform creates the PrivateLink endpoint to it (atlas.tf, DEC-02) and needs MONGODB_ATLAS_PUBLIC_KEY / MONGODB_ATLAS_PRIVATE_KEY. Empty (dev, sbx on M0): no private endpoint; the public connection string is used."
  type        = string
  default     = ""

  validation {
    condition     = var.atlas_project_id == "" || can(regex("^[0-9a-f]{24}$", var.atlas_project_id))
    error_message = "atlas_project_id must be empty or a 24-character Atlas project ID."
  }

  # Served from one region (routing.json served_from) means one cluster reached privately.
  validation {
    condition     = var.atlas_project_id != "" || !contains(keys(lookup(jsondecode(file("${path.module}/../../shared/routing.json")), "served_from", {})), var.environment)
    error_message = "${var.environment} reaches its Atlas cluster through PrivateLink (DEC-02): set atlas_project_id (the ATLAS_PROJECT_ID variable)."
  }
}
