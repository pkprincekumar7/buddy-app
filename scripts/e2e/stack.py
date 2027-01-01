"""What the e2e scripts share: the local stack's addresses, HTTP checks, the compose
containers, and the scan for anything left of an account or a child.

The stack is the test mode, `docker compose --env-file .env --env-file .env.test up -d`, with
Moto on the host (docs/getting-started.md): the runs write and delete accounts, stop and
start workers and read Mongo and Moto directly, so importing this refuses any other stack
(require_test_mode).
"""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import time
import uuid
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

import boto3
import httpx
import pymongo
import redis

ROOT = Path(__file__).resolve().parents[2]
GATEWAY = os.environ.get("LOCAL_GATEWAY_URL", "http://localhost:8088")
API = f"{GATEWAY}/api/v1"
# The dev-only sign-in on Moto's pools, where deployed the edge's token handler is
# (docs/cognito-auth-plan.md 5.1, 6.3 mode 1; backend/tools/local_signin.py).
SIGNIN = f"{GATEWAY}/auth"
MOTO_URL = os.environ.get("LOCAL_MOTO_URL", "http://localhost:5050")
MONGO_URI = os.environ.get("LOCAL_MONGO_URI", "mongodb://localhost:27017/?directConnection=true")
VALKEY_URL = os.environ.get("LOCAL_VALKEY_URL", "redis://localhost:6379")
UPLOADS_BUCKET = os.environ.get("UPLOADS_BUCKET_NAME", "person-local-uploads-bucket-ap-south-1")
REGION = "ap-south-1"
# Every service with a database.
DATABASES = (
    "users",
    "children",
    "onboarding",
    "discover",
    "grow",
    "transform",
    "release",
)
# The account deletion's participants (DELETION_PARTICIPANTS); users runs it.
PARTICIPANT_WORKERS = tuple(
    f"{name}-worker" for name in DATABASES if name != "users"
)  # children … release
# The pools moto-setup makes (scripts/local-aws-setup.py), and where each location's is.
POOL_PREFIX = "superpower-local"
POOL_REGIONS = {
    "in": "ap-south-1", "apac": "ap-south-1", "me": "ap-south-1",
    "eu": "eu-west-1", "us": "us-east-1", "br": "us-east-1",
}  # fmt: skip


class WalkFailed(Exception):
    pass


def step(name: str) -> None:
    print(f"\n== {name}", flush=True)


def _redacted(response: httpx.Response) -> str:
    """The body for an error message, without what was sent: a 422 echoes each refused
    field's `input`, which for a sign-in is the password."""
    try:
        body = response.json()
    except ValueError:
        return response.text[:1500]
    detail = body.get("detail") if isinstance(body, dict) else None
    if isinstance(detail, list):
        for item in detail:
            if isinstance(item, dict) and "input" in item:
                item["input"] = "(redacted)"
    return json.dumps(body)[:1500]


def check(response: httpx.Response, *ok: int) -> Any:
    line = f"{response.request.method} {response.request.url.path} -> {response.status_code}"
    if response.status_code not in ok:
        raise WalkFailed(f"{line}\n{_redacted(response)}")
    print(f"   {line}")
    return response.json() if response.content else {}


def new_password() -> str:
    """A throwaway password that meets the pools' rule (15+ characters, decision 9)."""
    return f"{secrets.token_urlsafe(18)}a7"


def sign_in(email: str, password: str, location: str = "in") -> dict[str, Any]:
    """POST /auth/signin (the dev-only sign-in): Moto's tokens, with the uid claim."""
    body = {"location": location, "email": email, "password": password}
    return check(httpx.post(f"{SIGNIN}/signin", json=body), 200)  # type: ignore[no-any-return]


def refresh(tokens: dict[str, Any], *, expect: int = 200) -> dict[str, Any]:
    """POST /auth/refresh with the refresh token: a new access token, with the claims the
    user has now (`onboarded` after the first-run step)."""
    body = {"location": tokens["location"], "refresh_token": tokens["refresh_token"]}
    return check(httpx.post(f"{SIGNIN}/refresh", json=body), expect)  # type: ignore[no-any-return]


def poll(
    read: Callable[[], Any],
    done: Callable[[Any], bool],
    what: str,
    timeout: float = 240,
) -> Any:
    deadline = time.monotonic() + timeout
    while True:
        body = read()
        if done(body):
            print(f"   {what}: done")
            return body
        if time.monotonic() > deadline:
            raise WalkFailed(f"{what}: timed out; last: {str(body)[:1500]}")
        time.sleep(2)


# ── the compose stack ──────────────────────────────────────────────────────────


# The test mode's env files, so a compose call here can't recreate a container in manual mode.
ENV_FILES = [
    arg for name in (".env", ".env.test") if (ROOT / name).exists() for arg in ("--env-file", name)
]


def compose(*args: str, stdin: str | None = None) -> str:
    result = subprocess.run(
        ["docker", "compose", *ENV_FILES, *args],
        cwd=ROOT, capture_output=True, text=True, check=False, input=stdin,
    )  # fmt: skip
    if result.returncode != 0:
        raise WalkFailed(f"docker compose {' '.join(args)}: {result.stderr.strip()[-500:]}")
    return result.stdout


def require_test_mode() -> None:
    """Refuse a stack that isn't on the local stand-ins: every running service's MONGODB_URI
    must be the `mongo` container, its S3 endpoint Moto and its Cognito Moto's, not mode 2's
    (docker-compose.yml's test values, without docker-compose.cognito.yml).
    Run against Atlas or a real bucket, the e2e scripts would write, delete and scan there."""
    ids = compose("ps", "-q").split()
    if not ids:
        raise WalkFailed("the compose stack isn't running")
    inspected = subprocess.run(
        ["docker", "inspect", "--format", "{{.Name}} {{json .Config.Env}}", *ids],
        capture_output=True, text=True, check=True,
    )  # fmt: skip
    wrong = []
    for line in inspected.stdout.splitlines():
        name, env_json = line.split(" ", 1)
        env = dict(item.split("=", 1) for item in json.loads(env_json) if "=" in item)
        uri = env.get("MONGODB_URI")
        if uri is not None and not uri.startswith("mongodb://mongo:"):
            wrong.append(f"{name.lstrip('/')}: MONGODB_URI isn't the mongo container")
        if "AWS_ENDPOINT_URL_S3" in env and not env["AWS_ENDPOINT_URL_S3"]:
            wrong.append(f"{name.lstrip('/')}: S3 is AWS, not Moto")
        # Mode 2 (docker-compose.cognito.yml): the `local` identity environment's real pools.
        if "IDENTITY_ENDPOINT_URL" in env or "TOKEN_HANDLER_TEMPLATE" in env:
            wrong.append(f"{name.lstrip('/')}: Cognito is AWS's (mode 2), not Moto")
    if wrong:
        raise WalkFailed(
            "the stack isn't in test mode ("
            + "; ".join(sorted(set(wrong))[:4])
            + "). Start it with: docker compose --env-file .env --env-file .env.test up -d"
        )


require_test_mode()


def users_command(command: str, *args: str, stdin: str | None = None) -> str:
    """`python -m users.<command>` in the users container, with the Moto pools' settings
    (moto-setup's /cognito/cognito.env, which `exec` doesn't source by itself)."""
    return compose(
        "exec", "-T", "users", "sh", "-c",
        f'. /cognito/cognito.env; exec python -m users.{command} "$@"', "-", *args,
        stdin=stdin,
    )  # fmt: skip


def seed_user(location: str = "in") -> tuple[str, str, str]:
    """A new test user (users.seed): (email, password, uid). The password goes on stdin."""
    email = f"e2e-{uuid.uuid4().hex[:12]}@example.com"
    password = new_password()
    out = users_command("seed", location, email, stdin=password)
    return email, password, out.split("uid=")[1].split()[0]


def _cognito(location: str) -> Any:
    return boto3.client(
        "cognito-idp", endpoint_url=MOTO_URL, region_name=POOL_REGIONS[location],
        aws_access_key_id="local", aws_secret_access_key="local",
    )  # fmt: skip


def pool_id(location: str) -> str:
    name = f"{POOL_PREFIX}-{location}"
    pools = _cognito(location).list_user_pools(MaxResults=60)["UserPools"]
    return next(p["Id"] for p in pools if p["Name"] == name)


def cognito_has(location: str, email: str) -> bool:
    """Whether the location's Moto pool still has a user with this email."""
    found = _cognito(location).list_users(
        UserPoolId=pool_id(location), Filter=f'email = "{email}"', Limit=1
    )
    return bool(found.get("Users"))


def mongo() -> pymongo.MongoClient[dict[str, Any]]:
    return pymongo.MongoClient(MONGO_URI, tz_aware=True)


def tombstoned_everywhere(key: str, databases: Iterable[str]) -> list[str]:
    """The databases in `databases` with no `key` tombstone (empty when every one has it)."""
    with mongo() as client:
        return [name for name in databases if not client[name]["tombstones"].find_one({"_id": key})]


def account_gone(location: str, user_id: str, email: str) -> bool:
    """users finished the deletion (4.9): its last steps delete the Cognito user, then the
    account record."""
    with mongo() as client:
        record = client["users"]["accounts"].find_one({"_id": user_id, "location": location})
    return record is None and not cognito_has(location, email)


# ── what's left ────────────────────────────────────────────────────────────────

# Ids-only rows that outlive a deletion by design: the confirmations and requests (gone 7
# days after publishing), the purge's announcement, and a consent withdrawal's.
ID_ONLY_EVENTS = {
    "user.data_deleted",
    "user.deletion_requested",
    "child.deleted",
    "user.child_data_withdrawn",
}


def _allowed(db: str, collection: str, doc: dict[str, Any]) -> bool:
    if collection in (
        "tombstones",
        "guards",
    ):  # deletion markers and their write guards
        return True
    if collection == "jobs":  # ids only, gone 7 days after they end: ended ones only
        return doc.get("status") in ("completed", "failed")
    if collection == "outbox":
        return doc.get("event_type") in ID_ONLY_EVENTS
    if collection == "pending_uploads":
        # A deleted child's presigned keys (ids only), kept until its forms expire so the
        # sweep deletes a late upload too (common.upload_tracking).
        return "sweep_after" in doc
    return False


def scan(ids: Iterable[str], needles: Iterable[str] = ()) -> tuple[list[str], list[str]]:
    """Every row, Valkey key and upload that mentions one of `ids` (or `needles`, such as
    an email): (left behind, allowed by design)."""
    ids, needles = list(ids), [*ids, *needles]
    left, allowed = [], []
    with mongo() as client:
        for name in DATABASES:
            db = client[name]
            for collection in db.list_collection_names():
                for doc in db[collection].find({}):
                    text = json.dumps(doc, default=str)
                    if any(needle in text for needle in needles):
                        where = f"{name}.{collection} {doc['_id']}"
                        (allowed if _allowed(name, collection, doc) else left).append(where)
    cache = redis.Redis.from_url(VALKEY_URL)
    for key in cache.scan_iter(count=1000):
        text = key.decode(errors="replace")
        if not any(i in text for i in ids):
            continue
        # Rate-limit and LLM-hour counters: ids only, and they expire within the hour.
        ttl = cache.ttl(key)
        counter = text.startswith(("LIMITS:", "llm:hourly:")) and 0 < ttl <= 3600
        (allowed if counter else left).append(f"valkey {text}")
    for key in uploads():
        if any(i in key for i in ids):
            left.append(f"s3 {key}")
    return left, allowed


def uploads() -> list[str]:
    s3 = boto3.client(
        "s3", endpoint_url=MOTO_URL, region_name=REGION,
        aws_access_key_id="local", aws_secret_access_key="local",
    )  # fmt: skip
    keys = []
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=UPLOADS_BUCKET):
        keys.extend(item["Key"] for item in page.get("Contents", []))
    return keys


def report(left: list[str], allowed: list[str]) -> bool:
    kinds: dict[str, int] = {}
    for item in allowed:
        kind = "valkey counters" if item.startswith("valkey") else item.split(" ")[0]
        kinds[kind] = kinds.get(kind, 0) + 1
    print(f"   allowed by design: {kinds}")
    for item in left:
        print(f"!! left behind: {item}")
    return not left
