# This region's MongoDB capacity (docs/cognito-auth-plan.md 2.3, option B; TF-03, DB-02): the
# environment's values, or region_capacity's for this region where it has an entry. Each region
# has its own Atlas cluster, so each region's budget is checked against its own cluster's limit
# (the precondition in ecs.tf).

locals {
  region_capacity = lookup(var.region_capacity, var.aws_region, null)

  mongodb_connection_budget = (
    local.region_capacity == null ? var.mongodb_connection_budget
    : coalesce(local.region_capacity.mongodb_connection_budget, var.mongodb_connection_budget)
  )
  mongodb_max_pool_size = (
    local.region_capacity == null ? var.mongodb_max_pool_size
    : coalesce(local.region_capacity.mongodb_max_pool_size, var.mongodb_max_pool_size)
  )
  # Per tier; desired_count and min_capacity stay the environment's.
  max_capacity = {
    for tier, size in var.runtime_sizes : tier => (
      local.region_capacity == null ? size.max_capacity
      : lookup(local.region_capacity.max_capacity, tier, size.max_capacity)
    )
  }
}
