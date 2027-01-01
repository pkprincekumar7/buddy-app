"""What the children service runs on: settings, MongoDB, authorization, internal calls,
AWS, and S3 for photos.

Built once per process from the environment when MONGODB_URI is set (`Runtime.from_env`).
Without it the service serves `/health` only and every other route answers 503, so the
image still starts with no configuration. Photos need UPLOADS_BUCKET_NAME too; without it
the photo routes answer 503 `uploads_not_configured`.
"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

import boto3
from pydantic import Field
from pymongo import AsyncMongoClient

from children.app.intros import ensure_child_intros
from children.app.kids import ensure_kid_activity
from children.app.reports import ensure_ai_reports
from children.app.store import ensure_children
from children.app.withdrawals import ensure_consent_withdrawals
from common import upload_tracking
from common.cognito import CognitoAuthorizer, CognitoConfig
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
from common.uploads import Uploads, UploadsConfig

SERVICE = "children"


class ChildrenSettings(ServiceSettings):
    service_name: str = Field(default=SERVICE, validation_alias="SERVICE_NAME")
    # The service's own topic and queue (7.2), from Terraform; the worker needs both.
    events_topic_arn: str | None = Field(default=None, validation_alias="EVENTS_TOPIC_ARN")
    events_queue_url: str | None = Field(default=None, validation_alias="EVENTS_QUEUE_URL")
    # Moto locally (0.3); unset in AWS.
    aws_endpoint_url: str | None = Field(default=None, validation_alias="AWS_ENDPOINT_URL")


@dataclass
class Runtime:
    settings: ChildrenSettings
    client: AsyncMongoClient[dict[str, Any]]
    authorizer: CognitoAuthorizer
    verifier: ServiceTokenVerifier
    internal: InternalClient
    limits: RateLimits
    sns: Any = None
    sqs: Any = None
    # The relay's OldestUnpublishedOutboxAgeSeconds (15.5); None in tests.
    cloudwatch: Any = None
    cache: Any = None
    uploads: Uploads | None = None
    # Children whose purge just failed, and when to try again (lifecycle.purge).
    purge_retry_at: dict[str, datetime] = field(default_factory=dict)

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
        settings = ChildrenSettings.model_validate(dict(environ))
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
            # write only LIMITS:LIMITER/children/*.
            limits=RateLimits(
                settings.redis_url,
                prefix=SERVICE,
                behind_proxy=settings.behind_proxy,
                redis_options=settings.valkey_options(),
            ),
            sns=boto3.client("sns", **aws),
            sqs=boto3.client("sqs", **aws),
            cloudwatch=boto3.client("cloudwatch", **aws),
            cache=cache,
            uploads=Uploads(UploadsConfig.from_env(environ))
            if environ.get("UPLOADS_BUCKET_NAME")
            else None,
        )

    async def prepare(self) -> None:
        """Create the collections before serving, and their indexes in the background once
        per release (common.index_builds, DB-03). Creating a collection inside a transaction
        (an implicit create on first insert) conflicts with any concurrent create of it."""

        async def ensure(db: Db) -> None:
            await ensure_children(db)
            await ensure_kid_activity(db)
            await ensure_child_intros(db)
            await ensure_ai_reports(db)
            await ensure_consent_withdrawals(db)
            await upload_tracking.ensure_pending_uploads(db)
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
