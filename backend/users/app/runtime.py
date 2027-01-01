"""What the users service runs on: settings, MongoDB, Cognito token checks and admin calls,
internal calls, AWS.

Built once per process from the environment when MONGODB_URI is set (`Runtime.from_env`).
Without it the service serves `/health` only and every other route answers 503, so the
image still starts with no configuration.
"""

from __future__ import annotations

import asyncio
import json
import os
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

import boto3
from pydantic import Field, field_validator
from pymongo import AsyncMongoClient

from common.cognito import CognitoAuthorizer, CognitoConfig
from common.deletion import PARTICIPANTS
from common.dependencies import start_dependency_probe, stop_dependency_probe
from common.events.store import Db, ensure_outbox, ensure_tombstones
from common.index_builds import Outcome, prepare_database, stop_index_build
from common.internal_client import (
    InternalClient,
    ServiceTokenVerifier,
    public_keys_from_env,
)
from common.limiter import RateLimits
from common.settings_base import ServiceSettings
from users.app.identity import Identity, region_of
from users.app.ledger import Ledger
from users.app.mailer import Mailer
from users.app.store import ensure_accounts, ensure_users

SERVICE = "users"


class UsersSettings(ServiceSettings):
    service_name: str = Field(default=SERVICE, validation_alias="SERVICE_NAME")
    # The service's own topic and queue (7.2), from Terraform; the worker needs both.
    events_topic_arn: str | None = Field(default=None, validation_alias="EVENTS_TOPIC_ARN")
    events_queue_url: str | None = Field(default=None, validation_alias="EVENTS_QUEUE_URL")
    # Moto locally (0.3); unset in AWS.
    aws_endpoint_url: str | None = Field(default=None, validation_alias="AWS_ENDPOINT_URL")
    # Where the Cognito and deletion ledger calls go instead (`identity_endpoint`): set but
    # empty, AWS's own, for the local stack's mode 2 against the `local` identity
    # environment's pools while events stay on Moto (docs/cognito-auth-plan.md 6.3,
    # docker-compose.cognito.yml). Never set in AWS.
    identity_endpoint_url: str | None = Field(
        default=None, validation_alias="IDENTITY_ENDPOINT_URL"
    )
    # Each location's user pool, for the admin calls and the user's own (users.app.identity):
    # a JSON object of location → pool id, from the identity stack's SSM parameters (6.5).
    user_pool_ids: dict[str, str] = Field(default_factory=dict, validation_alias="USER_POOL_IDS")
    # Each region's deletion ledger bucket (users.app.ledger, 4.9): a JSON object of region →
    # bucket, from the identity stack's SSM parameters.
    deletion_ledger_buckets: dict[str, str] = Field(
        default_factory=dict, validation_alias="DELETION_LEDGER_BUCKETS"
    )
    # Who must confirm an account deletion (4.9): common.deletion.PARTICIPANTS, or only those
    # deployed so far while services are still being built (comma-separated).
    deletion_participants: str = Field(
        default=",".join(PARTICIPANTS), validation_alias="DELETION_PARTICIPANTS"
    )

    # The inactive-account warning's sender (users.app.mailer): an address at the domain the
    # identity stack verifies in SES, e.g. "Superpower <no-reply@example.com>". Unset: no
    # warnings, and so no inactive account is deleted.
    mail_from: str = Field(default="", max_length=200, validation_alias="MAIL_FROM")
    mail_configuration_set: str = Field(
        default="", max_length=64, validation_alias="MAIL_CONFIGURATION_SET"
    )

    @field_validator("user_pool_ids", "deletion_ledger_buckets", mode="before")
    @classmethod
    def _decode_json(cls, value: Any) -> Any:
        return json.loads(value) if isinstance(value, str) else value

    @field_validator("deletion_participants")
    @classmethod
    def _known_participants(cls, value: str) -> str:
        names = [name.strip() for name in value.split(",") if name.strip()]
        unknown = set(names) - set(PARTICIPANTS)
        if not names or unknown:
            raise ValueError(
                f"DELETION_PARTICIPANTS must be some of {', '.join(PARTICIPANTS)}"
                + (f"; unknown: {', '.join(sorted(unknown))}" if unknown else "")
            )
        return ",".join(name for name in PARTICIPANTS if name in names)

    @property
    def participants(self) -> list[str]:
        return self.deletion_participants.split(",")

    @property
    def identity_endpoint(self) -> str | None:
        """The endpoint for Cognito and the ledger: IDENTITY_ENDPOINT_URL when it's set (empty:
        AWS's own), else AWS_ENDPOINT_URL's."""
        if self.identity_endpoint_url is None:
            return self.aws_endpoint_url
        return self.identity_endpoint_url or None

    def unsafe_settings(self) -> list[str]:
        problems = super().unsafe_settings()
        if missing := [name for name in PARTICIPANTS if name not in self.participants]:
            problems.append(
                f"DELETION_PARTICIPANTS leaves out {', '.join(missing)}: "
                "an account deletion would leave their data behind"
            )
        if self.identity_endpoint_url:
            problems.append(
                "IDENTITY_ENDPOINT_URL is set: Cognito and ledger calls would go to a local emulator"
            )
        regions = sorted({region_of(pool_id) for pool_id in self.user_pool_ids.values()})
        if unledgered := [r for r in regions if r not in self.deletion_ledger_buckets]:
            problems.append(
                f"DELETION_LEDGER_BUCKETS has no bucket for {', '.join(unledgered)}: "
                "account deletion would be refused there"
            )
        if not self.mail_from:
            problems.append(
                "MAIL_FROM is unset: inactive accounts would never be warned or deleted "
                "(plan decision 11, storage limitation)"
            )
        return problems

    @field_validator("user_pool_ids")
    @classmethod
    def _pool_ids(cls, value: dict[str, str]) -> dict[str, str]:
        for pool_id in value.values():
            region_of(pool_id)
        return value


@dataclass
class Runtime:
    settings: UsersSettings
    client: AsyncMongoClient[dict[str, Any]]
    authorizer: CognitoAuthorizer
    verifier: ServiceTokenVerifier
    internal: InternalClient
    limits: RateLimits
    # Cognito (users.app.identity) and the deletion ledger (users.app.ledger); None in
    # tests that don't reach them.
    identity: Identity | None = None
    ledger: Ledger | None = None
    # SES for the inactive-account warning (users.app.mailer); None without MAIL_FROM.
    mailer: Mailer | None = None
    sns: Any = None
    sqs: Any = None
    # The relay's OldestUnpublishedOutboxAgeSeconds (15.5); None in tests.
    cloudwatch: Any = None
    cache: Any = None

    # The background index build this task started, if any (prepare).
    index_build: asyncio.Task[Outcome] | None = None
    # The background Mongo and Valkey probe this task started (common.dependencies,
    # OBS-01): logs each one it can't reach, apart from /health.
    dependency_probe: asyncio.Task[None] | None = None

    @property
    def db(self) -> Db:
        return self.client[self.settings.mongodb_db_name]

    @classmethod
    def from_env(cls, environ: Mapping[str, str] = os.environ) -> Runtime:
        # `environ` overrides the process environment, which settings also read.
        settings = UsersSettings.model_validate(dict(environ))
        internal = InternalClient.from_env({"SERVICE_NAME": SERVICE, **environ})
        # Its own RBAC user with an IAM token in AWS (common.valkey); the URL alone locally.
        cache = settings.valkey_client()
        aws: dict[str, Any] = {"region_name": settings.aws_region}
        if settings.aws_endpoint_url:
            aws["endpoint_url"] = settings.aws_endpoint_url
        return cls(
            settings=settings,
            client=settings.mongo_client(),
            authorizer=CognitoAuthorizer(CognitoConfig.from_env(environ)),
            verifier=ServiceTokenVerifier(
                SERVICE, public_keys_from_env(environ.get("INTERNAL_PUBLIC_KEYS", ""))
            ),
            internal=internal,
            # The limiter's keys are prefixed with the service name: its Valkey user may
            # write only LIMITS:LIMITER/users/*.
            limits=RateLimits(
                settings.redis_url,
                prefix=SERVICE,
                behind_proxy=settings.behind_proxy,
                redis_options=settings.valkey_options(),
            ),
            identity=Identity(settings.user_pool_ids, endpoint_url=settings.identity_endpoint),
            ledger=Ledger(
                settings.deletion_ledger_buckets, endpoint_url=settings.identity_endpoint
            ),
            mailer=Mailer(
                settings.mail_from,
                configuration_set=settings.mail_configuration_set,
                endpoint_url=settings.aws_endpoint_url,
            )
            if settings.mail_from
            else None,
            sns=boto3.client("sns", **aws),
            sqs=boto3.client("sqs", **aws),
            cloudwatch=boto3.client("cloudwatch", **aws),
            cache=cache,
        )

    async def prepare(self) -> None:
        """Create the collections before serving, and their indexes in the background once
        per release (common.index_builds, DB-03). Creating a collection inside a transaction
        (an implicit create on first insert) conflicts with any concurrent create of it."""

        async def ensure(db: Db) -> None:
            await ensure_users(db)
            await ensure_accounts(db)
            await ensure_outbox(db)
            await ensure_tombstones(db)

        self.index_build = await prepare_database(
            self.db, ensure, service=SERVICE, release=self.settings.release
        )
        self.dependency_probe = start_dependency_probe(
            service=SERVICE, mongo=self.client, valkey=self.cache
        )

    async def aclose(self) -> None:
        stop_dependency_probe(self.dependency_probe)
        stop_index_build(self.index_build)
        await self.internal.aclose()
        await self.client.close()
        if self.cache is not None:
            await self.cache.aclose()
