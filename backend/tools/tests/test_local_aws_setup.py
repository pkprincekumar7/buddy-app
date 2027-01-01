"""scripts/local-aws-setup.py's mode 2 (LOCAL_IDENTITY=aws, docs/cognito-auth-plan.md 6.3): the
`local` identity environment's pools, read from its SSM parameters into the services' settings
and the token handler stand-in's."""

from __future__ import annotations

import importlib.util
import json
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType
from typing import Any

import boto3
import pytest
from moto import mock_aws

SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "local-aws-setup.py"
PREFIX = "/superpower/local/identity"


def _load() -> ModuleType:
    spec = importlib.util.spec_from_file_location("local_aws_setup", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def setup(monkeypatch) -> Iterator[tuple[ModuleType, Any]]:
    """The script, with Moto for SSM and SES (its Moto clients made without an endpoint)."""
    for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"):
        monkeypatch.setenv(name, "local")
    monkeypatch.delenv("AWS_PROFILE", raising=False)
    module = _load()
    with mock_aws():
        monkeypatch.setattr(
            module,
            "_client",
            lambda name, region="ap-south-1": boto3.client(name, region_name=region),
        )
        yield module, boto3.client("ssm", region_name="us-east-1")


def _put(ssm: Any, name: str, value: str) -> None:
    ssm.put_parameter(Name=f"{PREFIX}/{name}", Value=value, Type="String")


def _apply_ap_south_1(ssm: Any) -> None:
    """What infra-live-identity's ssm_write.tf writes for local in ap-south-1."""
    for location in ("in", "apac", "me"):
        pool = f"ap-south-1_{location.capitalize()}Pool1"
        _put(ssm, f"{location}/user_pool_id", pool)
        _put(ssm, f"{location}/issuer", f"https://cognito-idp.ap-south-1.amazonaws.com/{pool}")
        _put(ssm, f"{location}/client_ids", json.dumps({"local": f"{location}localclient"}))
        _put(ssm, f"{location}/domain", f"local-auth-{location}.example.com")
    _put(ssm, "ap-south-1/user_pool_arns", "[]")
    _put(ssm, "ap-south-1/deletion_ledger_bucket", "superpower-local-deletion-ledger-1-ap-south-1")


def test_the_applied_regions_pools_become_the_settings(setup) -> None:
    module, ssm = setup
    _apply_ap_south_1(ssm)
    # Another environment's parameters aren't read.
    ssm.put_parameter(Name="/superpower/dev/identity/eu/issuer", Value="x", Type="String")

    settings = module.aws_identity(ssm)

    assert settings["COGNITO_POOLS"] == {
        location: f"https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_{location.capitalize()}Pool1"
        for location in ("apac", "in", "me")
    }
    assert settings["COGNITO_CLIENT_IDS"] == ["apaclocalclient", "inlocalclient", "melocalclient"]
    assert settings["USER_POOL_IDS"]["in"] == "ap-south-1_InPool1"
    assert settings["DELETION_LEDGER_BUCKETS"] == {
        "ap-south-1": "superpower-local-deletion-ledger-1-ap-south-1"
    }
    assert settings["TOKEN_HANDLER_POOLS"]["me"] == {
        "domain": "local-auth-me.example.com",
        "region": "ap-south-1",
        "client_id": "melocalclient",
    }
    # The services fetch the real pools' keys, and the dev-only form isn't used.
    assert "COGNITO_JWKS_URLS" not in settings
    assert "LOCAL_SIGNIN_CLIENTS" not in settings
    # users' mail still goes through Moto's SES.
    identities = boto3.client("ses", region_name="ap-south-1").list_identities()["Identities"]
    assert module.MAIL_DOMAIN in identities


def test_no_pool_says_to_apply_the_local_identity_stack(setup) -> None:
    module, ssm = setup
    with pytest.raises(SystemExit, match="terraform-live-identity for the local environment"):
        module.aws_identity(ssm)


def test_a_pool_without_the_local_client_is_refused(setup) -> None:
    module, ssm = setup
    _apply_ap_south_1(ssm)
    ssm.put_parameter(
        Name=f"{PREFIX}/in/client_ids",
        Value=json.dumps({"web": "x"}),
        Type="String",
        Overwrite=True,
    )
    with pytest.raises(SystemExit, match="in/client_ids has no local client"):
        module.aws_identity(ssm)


def test_unreadable_parameters_name_the_profile(setup) -> None:
    module, _ = setup

    class Refusing:
        def get_paginator(self, name: str) -> Any:
            from botocore.exceptions import NoCredentialsError

            raise NoCredentialsError()

    with pytest.raises(SystemExit, match="LOCAL_COGNITO_AWS_PROFILE"):
        module.aws_identity(Refusing())


def test_an_unknown_mode_is_refused(setup, monkeypatch) -> None:
    module, _ = setup
    monkeypatch.setattr(module, "LOCAL_IDENTITY", "cloud")
    monkeypatch.setattr(module, "BUCKETS", ())
    monkeypatch.setattr(
        module.topology, "apply_local", lambda sns, sqs, prefix: {"topics": [], "queues": []}
    )
    with pytest.raises(SystemExit, match="LOCAL_IDENTITY must be moto or aws"):
        module.main()


def test_main_writes_the_aws_pools_settings(setup, monkeypatch, tmp_path) -> None:
    module, ssm = setup
    _apply_ap_south_1(ssm)
    monkeypatch.setattr(module, "LOCAL_IDENTITY", "aws")
    monkeypatch.setattr(module, "BUCKETS", ())
    monkeypatch.setattr(
        module.topology, "apply_local", lambda sns, sqs, prefix: {"topics": [], "queues": []}
    )
    original = module.aws_identity
    monkeypatch.setattr(module, "aws_identity", lambda: original(ssm))
    target = tmp_path / "cognito.env"
    monkeypatch.setattr(module, "COGNITO_ENV_FILE", str(target))

    assert module.main() == 0

    text = target.read_text()
    assert "export TOKEN_HANDLER_POOLS='" in text
    assert "COGNITO_JWKS_URLS" not in text
