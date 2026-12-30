#!/usr/bin/env python3
"""Create the local S3 buckets, event topology and Cognito user pools in Moto.

docker compose runs it on every `up`, as the one-shot `moto-setup` (in users' image), once the
`moto` service is healthy and before any other service starts. By hand, against the moto
service's published port:

    backend/.venv/bin/python scripts/local-aws-setup.py

Creates the uploads and assets buckets with a CORS rule for the local frontend origins, so
the browser can PUT to a presigned URL and GET the result. Safe to re-run: existing buckets
are kept and their CORS rule is reset. Moto keeps everything in memory, so run this again
after restarting it.

Also creates the event topics, queues (each with a DLQ) and filtered subscriptions, from the
same catalogue modules/events uses (backend/common/events/catalogue.json), named
`{EVENTS_PREFIX}-{service}-events`; EVENTS_PREFIX defaults to `superpower-local`.

And what infra-live-identity makes in each region (docs/cognito-auth-plan.md 6.1, 6.3 mode 1):
a user pool per location (`superpower-local-<location>`: email as the username, the plan's
password policy, `custom:uid` and `custom:onboarded`) with one public `local` app client that
allows USER_PASSWORD_AUTH, the dev-only sign-in form's flow; the region's deletion ledger
bucket, with Object Lock; and a verified SES identity for MAIL_FROM's domain, so users' mail
is accepted. Moto (local/moto/Dockerfile) gives a pool and client the same id each time it
is created alike, so a re-run after a Moto restart gives the ids the services started with.

With COGNITO_ENV_FILE set (compose: /cognito/cognito.env), it writes the settings that follow
from those ids, as `export NAME='<json>'` lines each service's command sources: COGNITO_POOLS,
COGNITO_CLIENT_IDS and COGNITO_JWKS_URLS (Moto's JWKS, trusted only with APP_ENV=local),
users' USER_POOL_IDS and DELETION_LEDGER_BUCKETS, and LOCAL_SIGNIN_CLIENTS (each location's
`local` client) for the dev-only sign-in, backend/tools/local_signin.py.
"""

import json
import os
import sys
from pathlib import Path
from typing import Any

import boto3
from botocore.exceptions import ClientError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from common.events import topology  # noqa: E402 - needs backend/ on the path
from common.regions import REGION_TO_LOCATIONS  # noqa: E402

POOL_PREFIX = os.environ.get("COGNITO_POOL_PREFIX", "superpower-local")
LEDGER_PREFIX = os.environ.get("LEDGER_BUCKET_PREFIX", "superpower-local-deletion-ledger")
COGNITO_ENV_FILE = os.environ.get("COGNITO_ENV_FILE", "")
MAIL_DOMAIN = os.environ.get("MAIL_DOMAIN", "superpower.localhost")

MOTO_URL = os.environ.get("LOCAL_MOTO_URL", "http://localhost:5050")
# Where the services fetch Moto's JWKS: the moto container, as they reach it.
JWKS_BASE_URL = os.environ.get("COGNITO_JWKS_BASE_URL", MOTO_URL)
REGION = os.environ.get("AWS_REGION", "ap-south-1")
EVENTS_PREFIX = os.environ.get("EVENTS_PREFIX", "superpower-local")
BUCKETS = (
    os.environ.get("UPLOADS_BUCKET_NAME", "person-local-uploads-bucket-ap-south-1"),
    os.environ.get("ASSETS_BUCKET_NAME", "person-local-assets-bucket"),
)
ORIGINS = [
    o
    for o in os.environ.get(
        "CORS_ORIGINS",
        "http://localhost:5173,http://127.0.0.1:5173,http://localhost:8080,http://127.0.0.1:8080",
    ).split(",")
    if o
]


def _client(name: str, region: str = REGION):
    return boto3.client(
        name,
        endpoint_url=MOTO_URL,
        region_name=region,
        aws_access_key_id="local",
        aws_secret_access_key="local",
    )


def _bucket(s3: Any, bucket: str, region: str, **options: Any) -> bool:
    """Create `bucket` unless it's there; True when it was created."""
    where = (
        {}
        if region == "us-east-1"
        else {"CreateBucketConfiguration": {"LocationConstraint": region}}
    )
    try:
        s3.create_bucket(Bucket=bucket, **where, **options)
    except ClientError as exc:
        if exc.response["Error"]["Code"] not in ("BucketAlreadyOwnedByYou", "BucketAlreadyExists"):
            raise
        return False
    return True


def _pool(cognito: Any, location: str) -> tuple[str, str]:
    """The location's pool and its `local` app client, made unless there: (pool id, client id)."""
    name = f"{POOL_PREFIX}-{location}"
    found = [p for p in cognito.list_user_pools(MaxResults=60)["UserPools"] if p["Name"] == name]
    if found:
        pool_id = found[0]["Id"]
    else:
        pool_id = cognito.create_user_pool(
            PoolName=name,
            UsernameAttributes=["email"],
            AutoVerifiedAttributes=["email"],
            # 15+ characters, no character-class rules (decision 9).
            Policies={
                "PasswordPolicy": {
                    "MinimumLength": 15,
                    "RequireUppercase": False,
                    "RequireLowercase": False,
                    "RequireNumbers": False,
                    "RequireSymbols": False,
                }
            },
            Schema=[
                {"Name": "uid", "AttributeDataType": "String", "Mutable": False},
                {"Name": "onboarded", "AttributeDataType": "String", "Mutable": True},
            ],
        )["UserPool"]["Id"]
    clients = cognito.list_user_pool_clients(UserPoolId=pool_id, MaxResults=60)
    local = [c for c in clients["UserPoolClients"] if c["ClientName"] == "local"]
    if local:
        return pool_id, local[0]["ClientId"]
    client_id = cognito.create_user_pool_client(
        UserPoolId=pool_id,
        ClientName="local",
        GenerateSecret=False,
        ExplicitAuthFlows=["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
        ReadAttributes=["email", "email_verified", "custom:uid"],
        WriteAttributes=["email"],
    )["UserPoolClient"]["ClientId"]
    return pool_id, client_id


def identity() -> dict[str, Any]:
    """Every location's pool, every region's ledger and SES identity; the services' settings."""
    pools: dict[str, str] = {}
    issuers: dict[str, str] = {}
    jwks: dict[str, str] = {}
    clients: dict[str, str] = {}
    ledgers: dict[str, str] = {}
    for region, locations in sorted(REGION_TO_LOCATIONS.items()):
        cognito = _client("cognito-idp", region)
        for location in locations:
            pool_id, client_id = _pool(cognito, location)
            pools[location] = pool_id
            issuers[location] = f"https://cognito-idp.{region}.amazonaws.com/{pool_id}"
            jwks[location] = f"{JWKS_BASE_URL}/{pool_id}/.well-known/jwks.json"
            clients[location] = client_id
            print(f"Pool     {location}: {pool_id} (client {client_id})")
        s3 = _client("s3", region)
        bucket = f"{LEDGER_PREFIX}-{region}"
        if _bucket(s3, bucket, region, ObjectLockEnabledForBucket=True):
            s3.put_object_lock_configuration(
                Bucket=bucket,
                ObjectLockConfiguration={
                    "ObjectLockEnabled": "Enabled",
                    "Rule": {"DefaultRetention": {"Mode": "GOVERNANCE", "Days": 1}},
                },
            )
        ledgers[region] = bucket
        print(f"Ledger   {bucket} (Object Lock)")
        _client("ses", region).verify_domain_identity(Domain=MAIL_DOMAIN)
        print(f"SES      {MAIL_DOMAIN} verified in {region}")
    return {
        "COGNITO_POOLS": issuers,
        "COGNITO_CLIENT_IDS": sorted(clients.values()),
        "COGNITO_JWKS_URLS": jwks,
        "USER_POOL_IDS": pools,
        "DELETION_LEDGER_BUCKETS": ledgers,
        # Each location's `local` client, for the dev-only sign-in (backend/tools/local_signin.py).
        "LOCAL_SIGNIN_CLIENTS": clients,
    }


def write_env(path: str, settings: dict[str, Any]) -> None:
    """`export NAME='<json>'` lines: JSON with no single quote in it (ids, URLs, names)."""
    lines = []
    for name, value in settings.items():
        text = json.dumps(value, separators=(",", ":"), sort_keys=True)
        if "'" in text:
            raise ValueError(f"{name} has a quote in it")
        lines.append(f"export {name}='{text}'")
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_suffix(".tmp")
    temporary.write_text("\n".join(lines) + "\n")
    temporary.chmod(0o644)  # ids and URLs, no secrets: every service's user reads it
    temporary.replace(target)
    print(f"Settings {path}")


def main() -> int:
    s3 = _client("s3")
    for bucket in BUCKETS:
        print(f"{'Created ' if _bucket(s3, bucket, REGION) else 'Exists  '} {bucket}")
        s3.put_bucket_cors(
            Bucket=bucket,
            CORSConfiguration={
                "CORSRules": [
                    {
                        "AllowedOrigins": ORIGINS,
                        # Photos go up as presigned form POSTs (APP-07).
                        "AllowedMethods": ["GET", "POST", "HEAD"],
                        "AllowedHeaders": ["*"],
                        "ExposeHeaders": ["ETag"],
                        "MaxAgeSeconds": 3600,
                    }
                ]
            },
        )
        print(f"CORS set {bucket} ({', '.join(ORIGINS)})")

    layout = topology.apply_local(_client("sns"), _client("sqs"), EVENTS_PREFIX)
    print(
        f"Events   {len(layout['topics'])} topics, {len(layout['queues'])} queues ({EVENTS_PREFIX})"
    )

    settings = identity()
    if COGNITO_ENV_FILE:
        write_env(COGNITO_ENV_FILE, settings)
    return 0


if __name__ == "__main__":
    sys.exit(main())
