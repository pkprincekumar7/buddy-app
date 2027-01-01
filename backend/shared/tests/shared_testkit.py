"""Shared pieces of the shared service's tests (conftest.py exposes the fixtures).

The service has no database, so nothing here needs MONGODB_TEST_URI: `running` wires it to
an in-process Moto S3 (the assets bucket) and a fake OpenAI client, and signs Cognito-shaped
tokens with a key made per run (common.cognito_testing).
"""

from __future__ import annotations

import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any

import boto3
import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
from moto import mock_aws

from common.cognito_testing import TestPools
from common.internal_client import InternalClient, ServiceTokenSigner
from common.limiter import RateLimits
from shared.app import main
from shared.app.runtime import _S3_CONFIG, ASSETS_REGION, Runtime, SharedSettings

PARENT = str(uuid.uuid4())
POOLS = TestPools()
BUCKET = "superpower-assets-test"


@pytest.fixture
def fake_aws_credentials(monkeypatch, tmp_path):
    """Never let a test pick up this machine's real AWS profile."""
    for name in ("AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_SESSION_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "config"))
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "credentials"))
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "t")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "t")


SHARED_PRIVATE = (
    ed25519.Ed25519PrivateKey.generate()
    .private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    .decode()
)


def auth_header(uid: str = PARENT, *, onboarded: bool = True) -> dict[str, str]:
    return POOLS.header(uid, "in", onboarded=onboarded)


@dataclass
class FakeOpenAI:
    """`audio.transcriptions.create`: records each call, answers `text` or raises `error`."""

    text: str = "He gets upset when his tower falls over"
    error: Exception | None = None
    calls: list[dict[str, Any]] = field(default_factory=list)
    closed: bool = False

    def __post_init__(self) -> None:
        self.audio = SimpleNamespace(transcriptions=SimpleNamespace(create=self._create))

    async def _create(self, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        if self.error is not None:
            raise self.error
        return SimpleNamespace(text=self.text)

    async def close(self) -> None:
        self.closed = True


@dataclass
class Running:
    runtime: Runtime
    http: httpx.AsyncClient
    internal: httpx.AsyncClient
    openai: FakeOpenAI
    s3: Any


@asynccontextmanager
async def running(*, openai: bool = True, assets: bool = True) -> AsyncIterator[Running]:
    with mock_aws():
        s3 = boto3.client(
            "s3",
            region_name=ASSETS_REGION,
            aws_access_key_id="t",
            aws_secret_access_key="t",
            config=_S3_CONFIG,
        )
        s3.create_bucket(Bucket=BUCKET)
        fake = FakeOpenAI()
        # APP_ENV pinned: settings also read the process environment.
        settings = SharedSettings.model_validate(
            {"APP_ENV": "local", **({"ASSETS_BUCKET_NAME": BUCKET} if assets else {})}
        )
        runtime = Runtime(
            settings=settings,
            authorizer=POOLS.authorizer(),
            internal=InternalClient(ServiceTokenSigner("shared", "s1", SHARED_PRIVATE)),
            limits=RateLimits(None, prefix="shared"),
            openai=fake if openai else None,
            s3=s3 if assets else None,
        )
        main.configure(runtime)
        http = httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://s")
        internal = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=main.internal_app), base_url="http://s"
        )
        try:
            yield Running(runtime, http, internal, fake, s3)
        finally:
            await http.aclose()
            await internal.aclose()
            await runtime.aclose()
            main.configure(None)
