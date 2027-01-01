"""Tests for log_retention.py, with no AWS access (standard library only).

    python3 infra-live-edge/lambda/test_log_retention.py
"""

import json
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

# boto3 isn't needed: the clients are fakes.
_boto3 = types.ModuleType("boto3")
_boto3.client = lambda *a, **k: None  # type: ignore[attr-defined]
sys.modules.setdefault("boto3", _boto3)
sys.path.insert(0, str(Path(__file__).resolve().parent))

import log_retention  # noqa: E402

# What log_retention.tf sets on the prod function.
PREFIXES = ["/aws/lambda/us-east-1.superpower-prod-", "/aws/lambda/cwsyn-api-health-prod-"]
ENV = {"LOG_GROUP_PREFIXES": json.dumps(PREFIXES), "RETENTION_DAYS": "90"}


class FakeLogs:
    """describe_log_groups by prefix (in pages of 2) and put_retention_policy."""

    def __init__(self, groups, fail=None):
        self.groups = groups  # {name: retention or None}
        self.fail = fail
        self.put = []

    def get_paginator(self, name):
        assert name == "describe_log_groups"
        fake = self

        class _P:
            def paginate(self, logGroupNamePrefix):
                if fake.fail:
                    raise fake.fail
                names = sorted(n for n in fake.groups if n.startswith(logGroupNamePrefix))
                for i in range(0, len(names), 2):
                    yield {
                        "logGroups": [
                            {"logGroupName": n, **({"retentionInDays": fake.groups[n]} if fake.groups[n] else {})}
                            for n in names[i : i + 2]
                        ]
                    }

        return _P()

    def put_retention_policy(self, logGroupName, retentionInDays):
        self.put.append((logGroupName, retentionInDays))
        self.groups[logGroupName] = retentionInDays


class ConfigTest(unittest.TestCase):
    def test_reads_prefixes_and_days(self):
        self.assertEqual(log_retention.config(ENV), (PREFIXES, 90))

    def test_refuses_bad_values(self):
        for env in (
            {**ENV, "LOG_GROUP_PREFIXES": "[]"},
            {**ENV, "LOG_GROUP_PREFIXES": '["/ecs/superpower"]'},
            {**ENV, "LOG_GROUP_PREFIXES": '"/aws/lambda/x"'},
            {**ENV, "RETENTION_DAYS": "45"},
        ):
            with self.subTest(env=env), self.assertRaises(ValueError):
                log_retention.config(env)


class SweepTest(unittest.TestCase):
    def test_sets_only_groups_without_retention_under_the_prefixes(self):
        logs = FakeLogs(
            {
                "/aws/lambda/us-east-1.superpower-prod-jwt-validator": None,
                "/aws/lambda/us-east-1.superpower-prod-other": 14,  # set by hand: kept
                "/aws/lambda/cwsyn-api-health-prod-0a1b2c": None,
                "/aws/lambda/cwsyn-api-health-prod-3d4e5f": None,
                "/aws/lambda/cwsyn-api-health-prod-6a7b8c": None,
                "/aws/lambda/someone-elses": None,  # not ours: untouched
            }
        )
        names = log_retention.sweep_region(logs, PREFIXES, 90)
        self.assertEqual(
            sorted(names),
            [
                "/aws/lambda/cwsyn-api-health-prod-0a1b2c",
                "/aws/lambda/cwsyn-api-health-prod-3d4e5f",
                "/aws/lambda/cwsyn-api-health-prod-6a7b8c",
                "/aws/lambda/us-east-1.superpower-prod-jwt-validator",
            ],
        )
        self.assertEqual(logs.groups["/aws/lambda/us-east-1.superpower-prod-other"], 14)
        self.assertIsNone(logs.groups["/aws/lambda/someone-elses"])
        self.assertTrue(all(d == 90 for _, d in logs.put))

    def test_second_run_changes_nothing(self):
        logs = FakeLogs({"/aws/lambda/us-east-1.superpower-prod-jwt-validator": None})
        log_retention.sweep_region(logs, PREFIXES, 90)
        self.assertEqual(log_retention.sweep_region(logs, PREFIXES, 90), [])

    def test_a_failing_region_does_not_stop_the_others(self):
        clients = {
            "eu-west-1": FakeLogs({}, fail=RuntimeError("AccessDenied")),
            "us-east-1": FakeLogs({"/aws/lambda/us-east-1.superpower-prod-jwt-validator": None}),
        }
        changed, failed = log_retention.sweep(["eu-west-1", "us-east-1"], clients.__getitem__, PREFIXES, 90)
        self.assertEqual(changed, {"us-east-1": ["/aws/lambda/us-east-1.superpower-prod-jwt-validator"]})
        self.assertEqual(list(failed), ["eu-west-1"])


class HandlerTest(unittest.TestCase):
    def _run(self, clients):
        ec2 = types.SimpleNamespace(describe_regions=lambda: {"Regions": [{"RegionName": r} for r in clients]})

        def client(name, region_name=None):
            return ec2 if name == "ec2" else clients[region_name]

        with mock.patch.dict("os.environ", ENV, clear=True), mock.patch.object(log_retention.boto3, "client", client):
            return log_retention.lambda_handler({}, None)

    def test_every_enabled_region(self):
        clients = {
            "ap-south-1": FakeLogs({"/aws/lambda/us-east-1.superpower-prod-jwt-validator": None}),
            "us-east-1": FakeLogs({"/aws/lambda/us-east-1.superpower-prod-jwt-validator": 90}),
        }
        out = self._run(clients)
        self.assertEqual(out["regions"], 2)
        self.assertEqual(out["set"], 1)
        self.assertEqual(clients["ap-south-1"].put, [("/aws/lambda/us-east-1.superpower-prod-jwt-validator", 90)])

    def test_fails_the_invocation_when_a_region_fails(self):
        clients = {"ap-south-1": FakeLogs({}, fail=RuntimeError("Throttling"))}
        with self.assertRaisesRegex(RuntimeError, "ap-south-1"):
            self._run(clients)


if __name__ == "__main__":
    unittest.main()
