"""Shared pieces of users' tests (conftest.py exposes the fixtures).

users' tests run against MONGODB_TEST_URI (a throwaway replica set), never MONGODB_URI.

    MONGODB_TEST_URI="mongodb://localhost:27017/?directConnection=true" pytest users/tests

Without it the database tests skip; with REQUIRE_LIVE_SERVICES=1 a skip is a failure, as in
common/tests. `running` wires the service to a throwaway database and in-process Moto (with
the topology scripts/local-aws-setup.py creates), checks Cognito-shaped tokens signed with a
key made per run (common.cognito_testing), and records every audit event.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

import boto3
import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
from moto import mock_aws
from pymongo import AsyncMongoClient

from common.audit import AuditEvent, AuditLog
from common.cognito_testing import TestPools
from common.events import topology
from common.internal_client import InternalClient, ServiceTokenSigner, ServiceTokenVerifier
from common.limiter import RateLimits
from common.mongo import MongoClient
from users.app import main
from users.app.consents import CURRENT_VERSIONS
from users.app.identity import CognitoUser, Identity, IdentityError, Mfa, NoSecret, PoolUser
from users.app.ledger import Ledger
from users.app.mailer import Mailer, MailUnavailable
from users.app.runtime import Runtime, UsersSettings
from users.app.store import ACCOUNTS, USERS, new_account, new_profile

MONGO_URI = os.environ.get("MONGODB_TEST_URI")

REGION = "ap-south-1"
LOCATION = "in"
PARENT = str(uuid.uuid4())
OTHER = str(uuid.uuid4())
POOLS = TestPools()
POOL_IDS = {"in": "ap-south-1_TestIn", "eu": "eu-west-1_TestEu"}
EMAIL = "jane@example.com"
USERNAME = "cognito-jane"
TOTP_SECRET = "JBSWY3DPEHPK3PXP"  # a made-up base32 secret
LEDGER_BUCKET = "test-deletion-ledger"


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    report = outcome.get_result()
    if (
        report.skipped
        and not hasattr(report, "wasxfail")
        and os.environ.get("REQUIRE_LIVE_SERVICES") == "1"
        and item.get_closest_marker("live_service")
    ):
        reason = report.longrepr[-1] if isinstance(report.longrepr, tuple) else report.longrepr
        report.outcome = "failed"
        report.longrepr = f"live service required (REQUIRE_LIVE_SERVICES=1) but skipped: {reason}"


@pytest.fixture
def mongo_uri() -> str:
    if not MONGO_URI:
        pytest.skip("MONGODB_TEST_URI not set (a throwaway replica set, e.g. docker compose mongo)")
    return MONGO_URI


@pytest.fixture
def fake_aws_credentials(monkeypatch, tmp_path):
    """Never let a test pick up this machine's real AWS profile."""
    for name in ("AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_SESSION_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_CONFIG_FILE", str(tmp_path / "config"))
    monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", str(tmp_path / "credentials"))
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "t")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "t")


# ── keys and tokens (generated per run, never real) ────────────────────────────


def _ed() -> tuple[str, str]:
    key = ed25519.Ed25519PrivateKey.generate()
    private = key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ).decode()
    public = key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    return private, public.decode()


USERS_PRIVATE, USERS_PUBLIC = _ed()
GROW_PRIVATE, GROW_PUBLIC = _ed()
SERVICE_KEYS = {
    "users": {"u1": USERS_PUBLIC},
    "grow": {"g1": GROW_PUBLIC},
}


def auth_header(
    uid: str | None = PARENT, location: str = LOCATION, *, onboarded: bool = True
) -> dict[str, str]:
    """A Cognito access token from the location's test pool (common.cognito_testing)."""
    return POOLS.header(uid, location, onboarded=onboarded)


def settings(db_name: str, mongo_uri: str, **extra: str) -> UsersSettings:
    # APP_ENV pinned: settings also read the process environment, and it sets the topic prefix.
    return UsersSettings.model_validate(
        {
            "MONGODB_URI": mongo_uri,
            "MONGODB_DB_NAME": db_name,
            "AWS_REGION": REGION,
            "APP_ENV": "local",
            **extra,
        }
    )


# ── Cognito, faked at its boundary ─────────────────────────────────────────────


class FakeIdentity(Identity):
    """One Cognito user, the caller: records each call; `errors[method]` makes it fail."""

    def __init__(self) -> None:
        super().__init__(POOL_IDS)
        self.email = EMAIL
        self.email_verified = True
        self.username = USERNAME
        self.errors: dict[str, IdentityError] = {}
        self.found: PoolUser | None = None
        self.email_mfa = False
        self.totp_mfa = False
        self.totp_started = False
        self.calls: list[tuple[Any, ...]] = []

    def _record(self, method: str, *args: Any) -> None:
        self.calls.append((method, *args))
        if method in self.errors:
            raise self.errors[method]

    async def get_user(self, location: str, access_token: str) -> CognitoUser:
        self._record("get_user", location)
        return CognitoUser(self.username, self.email, self.email_verified)

    async def change_email(self, location: str, access_token: str, email: str) -> None:
        self._record("change_email", location, email)

    async def verify_email(self, location: str, access_token: str, code: str) -> None:
        self._record("verify_email", location, code)

    async def set_onboarded(self, location: str, username: str, onboarded: bool) -> None:
        self._record("set_onboarded", location, username, onboarded)

    async def find_user(self, location: str, email: str) -> PoolUser | None:
        self._record("find_user", location)
        return self.found

    async def disable(self, location: str, username: str) -> None:
        self._record("disable", location, username)

    async def sign_out_user_everywhere(self, location: str, username: str) -> None:
        self._record("sign_out_user_everywhere", location, username)

    async def delete_user(self, location: str, username: str) -> None:
        self._record("delete_user", location, username)

    async def get_mfa(self, location: str, username: str) -> Mfa:
        self._record("get_mfa", location, username)
        methods = ("EMAIL_OTP",) * self.email_mfa + ("SOFTWARE_TOKEN_MFA",) * self.totp_mfa
        return Mfa(email=self.email_mfa, totp=self.totp_mfa, methods=methods)

    async def set_mfa(self, location: str, username: str, *, email: bool, totp: bool) -> None:
        self._record("set_mfa", location, username, email, totp)
        self.email_mfa, self.totp_mfa = email, totp

    async def start_totp(self, location: str, access_token: str) -> str:
        self._record("start_totp", location)
        self.totp_started = True
        return TOTP_SECRET

    async def verify_totp(self, location: str, access_token: str, code: str) -> None:
        self._record("verify_totp", location, code)
        if not self.totp_started:
            raise NoSecret("SoftwareTokenMFANotFoundException")

    async def export_user(self, location: str, username: str) -> dict[str, Any]:
        self._record("export_user", location, username)
        return {
            "username": username,
            "attributes": {"email": self.email, "custom:uid": PARENT},
            "enabled": True,
            "status": "CONFIRMED",
            "created_at": datetime(2026, 12, 1, tzinfo=UTC),
            "modified_at": None,
            "preferred_mfa": None,
            "mfa_methods": [],
        }


def onboarding(**changes: Any) -> dict[str, Any]:
    """A `PUT /users/me/onboarding` body accepting every consent in force."""
    return {
        "country_code": "IN",
        "first_name": "Jane",
        "last_name": "Doe",
        "address_line_one": "1 Main Road",
        "adult_and_guardian": True,
        "consents": [{"type": t, "version": v} for t, v in CURRENT_VERSIONS.items()],
        **changes,
    }


class FakeMailer(Mailer):
    """SES faked at its boundary: records each message; `fail` makes it refuse."""

    def __init__(self) -> None:
        super().__init__("Superpower <no-reply@example.com>")
        self.sent: list[tuple[str, str, str, str]] = []
        self.fail = False

    async def send(self, region: str, to: str, subject: str, text: str) -> None:
        if self.fail:
            raise MailUnavailable("MessageRejected")
        self.sent.append((region, to, subject, text))


async def create_account(
    r: Running,
    uid: str = PARENT,
    location: str = LOCATION,
    *,
    email: str = EMAIL,
    username: str | None = USERNAME,
    **fields: Any,
) -> dict[str, Any]:
    """What users.invite stores (users.app.commands)."""
    doc = {**new_account(uid, location, email, datetime.now(UTC)), "username": username, **fields}
    await r.runtime.db[ACCOUNTS].insert_one(doc)
    return doc


# ── the running service ────────────────────────────────────────────────────────


@dataclass
class Running:
    runtime: Runtime
    http: httpx.AsyncClient  # the public app
    internal: httpx.AsyncClient  # the internal app
    layout: dict[str, Any]
    audit: list[AuditEvent] = field(default_factory=list)


def ledger_bucket(region: str = REGION) -> Any:
    """The region's deletion ledger in Moto, with Object Lock as infra-live-identity makes it."""
    s3 = boto3.client("s3", region_name=region)
    s3.create_bucket(
        Bucket=LEDGER_BUCKET,
        CreateBucketConfiguration={"LocationConstraint": region},
        ObjectLockEnabledForBucket=True,
    )
    s3.put_object_lock_configuration(
        Bucket=LEDGER_BUCKET,
        ObjectLockConfiguration={
            "ObjectLockEnabled": "Enabled",
            "Rule": {"DefaultRetention": {"Mode": "GOVERNANCE", "Days": 1}},
        },
    )
    return s3


async def _one_address(host: str, port: int) -> list[str]:
    return ["10.0.0.1"]


@asynccontextmanager
async def running(
    mongo_uri: str,
    identity: Identity | None = None,
    *,
    ledger: bool = True,
    peers: httpx.MockTransport | None = None,
    mailer: Mailer | None = None,
) -> AsyncIterator[Running]:
    """`peers` answers users' internal calls to the other services (their export parts)."""
    with mock_aws():
        aws = {"region_name": REGION, "aws_access_key_id": "t", "aws_secret_access_key": "t"}
        sns, sqs = boto3.client("sns", **aws), boto3.client("sqs", **aws)
        db_name = f"users_test_{uuid.uuid4().hex[:10]}"
        if ledger:
            ledger_bucket()
        layout = topology.apply_local(sns, sqs, settings(db_name, mongo_uri).events_prefix)
        configured = settings(
            db_name,
            mongo_uri,
            EVENTS_TOPIC_ARN=layout["topics"]["users"],
            EVENTS_QUEUE_URL=layout["queues"]["users"],
        )
        audit: list[AuditEvent] = []
        client: AsyncMongoClient[dict[str, Any]] = MongoClient(mongo_uri, tz_aware=True)
        runtime = Runtime(
            settings=configured,
            client=client,
            authorizer=POOLS.authorizer(audit=AuditLog(sinks=[audit.append])),
            verifier=ServiceTokenVerifier("users", SERVICE_KEYS),
            internal=InternalClient(
                ServiceTokenSigner("users", "u1", USERS_PRIVATE),
                transport=peers,
                resolver=_one_address,
            ),
            limits=RateLimits(None, prefix="users"),
            identity=identity,
            ledger=Ledger({REGION: LEDGER_BUCKET}) if ledger else None,
            mailer=mailer,
            sns=sns,
            sqs=sqs,
        )
        await runtime.prepare()  # as the lifespan does
        await runtime.prepare()  # safe to repeat
        main.configure(runtime)
        http = httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url="http://u")
        internal = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=main.internal_app), base_url="http://u"
        )
        try:
            yield Running(runtime, http, internal, layout, audit)
        finally:
            await http.aclose()
            await internal.aclose()
            await client.drop_database(db_name)
            await runtime.aclose()
            main.configure(None)


async def create_profile(
    r: Running, user_id: str = PARENT, location: str = LOCATION, **fields: Any
) -> None:
    """A profile, as the first-run step makes one (`PUT /api/v1/users/me/onboarding`)."""
    values = {"first_name": "Jane", "last_name": "Doe", **fields}
    await r.runtime.db[USERS].insert_one(new_profile(user_id, location, values, datetime.now(UTC)))
