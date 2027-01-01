"""Sets a retention on log groups that AWS services create without one.

Production-readiness review, OBS-01 fix 7 (infra-live-edge/terraform/log_retention.tf).
Two kinds of group are made at run time, so Terraform can't own them:

- Lambda@Edge writes /aws/lambda/us-east-1.<function> in whichever region's edge
  cache ran it, about 13 regions, not only where it was deployed;
- each backend region's API canary (infra-live-backend/terraform/canary.tf) runs as a
  function Synthetics makes, /aws/lambda/cwsyn-<canary>-<id>.

Both start with no retention, so they'd keep logs for ever. Once a day this goes through
every region the account has enabled and gives any group under LOG_GROUP_PREFIXES that
has no retention RETENTION_DAYS. A group that already has one is left alone, so a value
set by hand stays. A region that fails is logged and the rest still run; the invocation
then fails, so the Errors alarm fires.
"""

import json
import logging
import os

import boto3

logger = logging.getLogger()
logger.setLevel(logging.INFO)

# The retention values CloudWatch Logs accepts.
VALID_DAYS = {1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653}


def config(env):
    """The prefixes and retention from the function's environment, checked."""
    prefixes = json.loads(env["LOG_GROUP_PREFIXES"])
    if not isinstance(prefixes, list) or not prefixes or not all(isinstance(p, str) and p.startswith("/aws/lambda/") for p in prefixes):
        raise ValueError("LOG_GROUP_PREFIXES must be a non-empty JSON list of /aws/lambda/ prefixes")
    days = int(env["RETENTION_DAYS"])
    if days not in VALID_DAYS:
        raise ValueError(f"RETENTION_DAYS={days} isn't a retention CloudWatch Logs accepts")
    return prefixes, days


def enabled_regions(ec2):
    """The regions this account can use (DescribeRegions leaves out opt-in ones not enabled)."""
    return sorted(r["RegionName"] for r in ec2.describe_regions()["Regions"])


def sweep_region(logs, prefixes, days):
    """Sets `days` on each group under a prefix that has no retention. Returns their names."""
    changed = []
    paginator = logs.get_paginator("describe_log_groups")
    for prefix in prefixes:
        for page in paginator.paginate(logGroupNamePrefix=prefix):
            for group in page.get("logGroups", []):
                if "retentionInDays" in group:
                    continue
                logs.put_retention_policy(logGroupName=group["logGroupName"], retentionInDays=days)
                changed.append(group["logGroupName"])
    return changed


def sweep(regions, logs_client, prefixes, days):
    """Every region; returns ({region: [groups set]}, {region: error})."""
    changed, failed = {}, {}
    for region in regions:
        try:
            names = sweep_region(logs_client(region), prefixes, days)
        except Exception as err:  # noqa: BLE001 - one region's failure mustn't stop the rest
            logger.error("log_retention region=%s error=%s", region, err)
            failed[region] = f"{type(err).__name__}: {err}"
            continue
        for name in names:
            logger.info("log_retention region=%s group=%s retention_days=%d", region, name, days)
        if names:
            changed[region] = names
    return changed, failed


def lambda_handler(event, context):
    prefixes, days = config(os.environ)
    regions = enabled_regions(boto3.client("ec2"))
    changed, failed = sweep(regions, lambda r: boto3.client("logs", region_name=r), prefixes, days)
    total = sum(len(v) for v in changed.values())
    logger.info("log_retention regions=%d set=%d failed=%d", len(regions), total, len(failed))
    if failed:
        raise RuntimeError(f"log retention failed in {sorted(failed)}: {failed}")
    return {"regions": len(regions), "set": total, "changed": changed}
