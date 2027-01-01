"""The deletion ledger (docs/cognito-auth-plan.md 4.9): one S3 object per account deletion,
outside MongoDB, so a restored Atlas backup can't bring an erased user back.

One bucket per region, made by `infra-live-identity` with Object Lock (governance mode):
each entry is kept at least as long as the oldest Atlas backup. A location's entries go to
the bucket in its pool's region, so they're found there whichever region serves it.

An entry is `deletions/<location>/<uid>` holding only the uid, the location and the time:
no email, no name. `users.replay_deletions` reads them back after a restore.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable, Mapping
from datetime import datetime
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

PREFIX = "deletions"


# No endpoint given: AWS's own, whatever AWS_ENDPOINT_URL or AWS_ENDPOINT_URL_S3 says. The
# local stack's mode 2 (docker-compose.cognito.yml) sets those to Moto for every other client
# in the service, and botocore would otherwise follow them here too.
AWS_OWN = Config(ignore_configured_endpoint_urls=True)


class LedgerUnavailable(Exception):
    """No bucket for the region, or S3 refused or couldn't answer."""


class Ledger:
    def __init__(
        self,
        buckets: Mapping[str, str],
        *,
        endpoint_url: str | None = None,
        client_factory: Callable[..., Any] = boto3.client,
    ) -> None:
        self.buckets = dict(buckets)
        self._endpoint_url = endpoint_url
        self._factory = client_factory
        self._clients: dict[str, Any] = {}

    def has(self, region: str) -> bool:
        return region in self.buckets

    def _bucket(self, region: str) -> tuple[Any, str]:
        bucket = self.buckets.get(region)
        if bucket is None:
            raise LedgerUnavailable(f"no deletion ledger bucket for {region}")
        if region not in self._clients:
            options: dict[str, Any] = {"region_name": region}
            if self._endpoint_url:
                options["endpoint_url"] = self._endpoint_url
            else:
                options["config"] = AWS_OWN
            self._clients[region] = self._factory("s3", **options)
        return self._clients[region], bucket

    async def _call(self, region: str, method: str, **kwargs: Any) -> Any:
        client, bucket = self._bucket(region)
        try:
            return await asyncio.to_thread(getattr(client, method), Bucket=bucket, **kwargs)
        except (ClientError, BotoCoreError) as exc:
            raise LedgerUnavailable(f"{method}: {exc}") from exc

    async def record(self, region: str, location: str, uid: str, at: datetime) -> None:
        """Write the entry; writing it again (a retried deletion) adds a version, harmlessly."""
        body = {"uid": uid, "location": location, "deleted_at": at.isoformat()}
        await self._call(
            region,
            "put_object",
            Key=f"{PREFIX}/{location}/{uid}",
            Body=json.dumps(body).encode(),
            ContentType="application/json",
            # Object Lock needs a checksum on every write.
            ChecksumAlgorithm="SHA256",
        )

    async def uids(self, region: str, location: str) -> list[str]:
        """Every uid the ledger holds for the location, oldest entries included."""
        found: list[str] = []
        token: str | None = None
        while True:
            options: dict[str, Any] = {"Prefix": f"{PREFIX}/{location}/"}
            if token:
                options["ContinuationToken"] = token
            page = await self._call(region, "list_objects_v2", **options)
            found += [item["Key"].rsplit("/", 1)[1] for item in page.get("Contents", [])]
            if not page.get("IsTruncated"):
                return found
            token = page["NextContinuationToken"]
