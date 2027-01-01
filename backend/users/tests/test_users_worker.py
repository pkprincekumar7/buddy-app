"""users' worker and runtime: the deletion confirmations and the worker loop (4.9), the event
contract and replay tests (7.4, 7.8), the relay, and configuration from the environment."""

import asyncio
import json
import uuid
from collections.abc import Awaitable, Callable
from typing import Any

import pytest
from pymongo import AsyncMongoClient
from users_testkit import (
    EMAIL,
    GROW_PUBLIC,
    LOCATION,
    PARENT,
    REGION,
    USERS_PRIVATE,
    FakeIdentity,
    Running,
    auth_header,
    create_account,
    create_profile,
    running,
    settings,
)

from common.deletion import PARTICIPANTS
from common.events import Event, Relay, SnsPublisher
from common.events.testing import (
    assert_consumer_contract,
    assert_replay_safe,
    sns_envelope,
)
from common.mongo import MongoClient
from users import worker
from users.app import main
from users.app.runtime import Runtime, UsersSettings
from users.app.store import ACCOUNTS, USERS


def data_deleted(service: str, user_id: str = PARENT) -> Event:
    """What a participant publishes once it has deleted the user's data."""
    return Event.new(
        "user.data_deleted",
        producer=service,
        aggregate_id=user_id,
        location=LOCATION,
        version=2,
        region=REGION,
    )


async def start_deletion(r: Running) -> None:
    await create_account(r)
    await create_profile(r)
    response = await r.http.request(
        "DELETE", "/api/v1/users/me", json={"confirm_email": EMAIL}, headers=auth_header()
    )
    assert response.status_code == 202


def live(mongo_uri: str, test: Callable[[Running], Awaitable[None]]) -> None:
    async def go() -> None:
        async with running(mongo_uri, FakeIdentity()) as r:
            await test(r)

    asyncio.run(go())


@pytest.mark.live_service
def test_every_confirmation_is_handled_and_safe_to_handle_twice(mongo_uri):
    async def test(r: Running) -> None:
        await start_deletion(r)
        consumer = worker.build_consumer(r.runtime)
        # Every event users subscribes to has a handler (7.8).
        assert_consumer_contract(consumer)
        body = sns_envelope(data_deleted("grow"), r.layout["topics"]["grow"])

        async def handle() -> None:
            assert (await consumer.handle_body(body)).value == "handled"

        async def state() -> Any:
            return await r.runtime.db[ACCOUNTS].find_one({"_id": PARENT}, {"deletion": 1})

        await assert_replay_safe(handle, state)
        account = await state()
        assert account["deletion"]["confirmed"] == ["grow"]

    live(mongo_uri, test)


@pytest.mark.live_service
def test_a_confirmation_from_a_service_without_user_data_is_rejected(mongo_uri):
    # Only the participants' topics carry user.data_deleted: users' own is a forgery (7.2).
    async def test(r: Running) -> None:
        await start_deletion(r)
        consumer = worker.build_consumer(r.runtime)
        forged = sns_envelope(data_deleted("children"), r.layout["topics"]["users"])
        assert (await consumer.handle_body(forged)).value == "rejected"

    live(mongo_uri, test)


@pytest.mark.live_service
def test_the_worker_publishes_the_request_and_finishes_on_the_confirmations(mongo_uri):
    async def test(r: Running) -> None:
        await start_deletion(r)
        stop = asyncio.Event()
        task = asyncio.create_task(worker.run(r.runtime, stop, wait_seconds=0))
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 15
        while await r.runtime.db.outbox.find_one({"published_at": {"$ne": None}}) is None:
            assert loop.time() < deadline, "the worker didn't relay the request"
            await asyncio.sleep(0.1)
        # The request reached a participant's queue, from users' topic.
        messages = r.runtime.sqs.receive_message(
            QueueUrl=r.layout["queues"]["children"], WaitTimeSeconds=0
        ).get("Messages", [])
        envelopes = [json.loads(m["Body"]) for m in messages]
        assert [(e["TopicArn"], json.loads(e["Message"])["event_type"]) for e in envelopes] == [
            (r.layout["topics"]["users"], "user.deletion_requested")
        ]
        for service in PARTICIPANTS:
            await SnsPublisher(r.runtime.sns, r.layout["topics"][service]).publish(
                data_deleted(service)
            )
        while await r.runtime.db[ACCOUNTS].find_one({"_id": PARENT}) is not None:
            assert loop.time() < deadline, "the worker didn't finish the deletion"
            await asyncio.sleep(0.1)
        stop.set()
        await asyncio.wait_for(task, 10)
        assert await r.runtime.db[USERS].find_one({"_id": PARENT}) is None

    live(mongo_uri, test)


@pytest.mark.live_service
def test_the_relay_publishes_only_this_regions_rows(mongo_uri):
    async def test(r: Running) -> None:
        await start_deletion(r)
        topic = r.layout["topics"]["users"]
        other = Relay(r.runtime.db, SnsPublisher(r.runtime.sns, topic), region="eu-west-1")
        assert await other.publish_pending() == 0
        mine = Relay(r.runtime.db, SnsPublisher(r.runtime.sns, topic), region=REGION)
        assert await mine.publish_pending() == 1

    live(mongo_uri, test)


@pytest.mark.live_service
def test_the_sweep_keeps_going_after_a_failure(mongo_uri, monkeypatch):
    async def test(r: Running) -> None:
        calls: list[Any] = []

        async def failing(deleter: Any, locations: Any) -> int:
            calls.append(locations)
            if len(calls) == 1:
                raise RuntimeError("boom")
            stop.set()
            return 0

        monkeypatch.setattr(worker.deletion, "sweep", failing)
        stop = asyncio.Event()
        await asyncio.wait_for(worker.sweep(r.runtime, stop, interval=0.01), 5)
        assert calls == [None, None]  # every location locally

    live(mongo_uri, test)


def test_a_deployed_worker_sweeps_its_regions_locations():
    runtime = Runtime(
        settings=settings("x", "mongodb://x", APP_ENV="dev", AWS_REGION="eu-west-1"),
        client=None,  # type: ignore[arg-type]
        authorizer=None,  # type: ignore[arg-type]
        verifier=None,  # type: ignore[arg-type]
        internal=None,  # type: ignore[arg-type]
        limits=None,  # type: ignore[arg-type]
    )
    assert worker.region_locations(runtime) == ["eu"]


def test_the_worker_needs_its_topic_and_queue():
    runtime = Runtime(
        settings=settings("x", "mongodb://x"),
        client=None,  # type: ignore[arg-type]
        authorizer=None,  # type: ignore[arg-type]
        verifier=None,  # type: ignore[arg-type]
        internal=None,  # type: ignore[arg-type]
        limits=None,  # type: ignore[arg-type]
    )
    with pytest.raises(RuntimeError, match="EVENTS_TOPIC_ARN"):
        asyncio.run(worker.run(runtime, asyncio.Event()))


# ── configuration from the environment ────────────────────────────────────────


def _env(mongo_uri: str) -> dict[str, str]:
    return {
        "APP_ENV": "local",  # pinned: the token check refuses a missing one
        "MONGODB_URI": mongo_uri,
        "MONGODB_DB_NAME": f"users_env_{uuid.uuid4().hex[:8]}",
        "COGNITO_POOLS": json.dumps(
            {"in": "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_Test"}
        ),
        "COGNITO_CLIENT_IDS": json.dumps(["test-client"]),
        "USER_POOL_IDS": json.dumps({"in": "ap-south-1_Test", "eu": "eu-west-1_Test"}),
        "INTERNAL_SIGNING_KID": "u1",
        "INTERNAL_SIGNING_KEY": USERS_PRIVATE,
        "INTERNAL_PUBLIC_KEYS": json.dumps({"grow": {"g1": GROW_PUBLIC}}),
        "REDIS_URL": "redis://localhost:6379",
        "AWS_ENDPOINT_URL": "http://localhost:5050",
        "AWS_ACCESS_KEY_ID": "t",
        "AWS_SECRET_ACCESS_KEY": "t",
    }


def test_from_env_builds_every_part(fake_aws_credentials, monkeypatch):
    # Settings also read the process environment (CI sets REDIS_URL): clear what's tested.
    for name in ("REDIS_URL", "AWS_ENDPOINT_URL"):
        monkeypatch.delenv(name, raising=False)
    runtime = Runtime.from_env(_env("mongodb://localhost:27017/?directConnection=true"))
    assert runtime.settings.service_name == "users" and runtime.cache is not None
    assert runtime.sns.meta.endpoint_url == "http://localhost:5050"
    assert runtime.limits.prefix == "users"
    assert runtime.identity is not None and runtime.identity.has("eu")
    asyncio.run(runtime.aclose())
    plain = Runtime.from_env(
        {k: v for k, v in _env("mongodb://x").items() if k not in ("REDIS_URL", "AWS_ENDPOINT_URL")}
    )
    assert plain.cache is None
    asyncio.run(plain.aclose())


def test_deletion_participants_are_checked():
    env = _env("mongodb://x")
    assert UsersSettings.model_validate(env).participants == list(PARTICIPANTS)
    some = UsersSettings.model_validate({**env, "DELETION_PARTICIPANTS": "grow, children"})
    assert some.participants == ["children", "grow"]  # in the canonical order
    for bad in ("", "nope", "grow,nope"):
        with pytest.raises(ValueError, match="DELETION_PARTICIPANTS must be"):
            UsersSettings.model_validate({**env, "DELETION_PARTICIPANTS": bad})


def test_unsafe_settings_name_a_missing_participant_or_ledger():
    env = _env("mongodb://x")
    complete = UsersSettings.model_validate(
        {**env, "DELETION_LEDGER_BUCKETS": json.dumps({"ap-south-1": "a", "eu-west-1": "b"})}
    )
    assert not [p for p in complete.unsafe_settings() if "DELETION" in p]
    partial = UsersSettings.model_validate(
        {
            **env,
            "DELETION_PARTICIPANTS": "children",
            "DELETION_LEDGER_BUCKETS": json.dumps({"ap-south-1": "a"}),
        }
    )
    problems = [p for p in partial.unsafe_settings() if "DELETION" in p]
    assert "leaves out onboarding" in problems[0]
    assert "no bucket for eu-west-1" in problems[1]


def test_identity_endpoint_url_sends_only_cognito_and_the_ledger_elsewhere(
    fake_aws_credentials, monkeypatch
):
    env = _env("mongodb://x")
    # As compose sets them for every service: botocore follows these unless told not to.
    monkeypatch.setenv("AWS_ENDPOINT_URL", "http://localhost:5050")
    monkeypatch.setenv("AWS_ENDPOINT_URL_S3", "http://localhost:5050")
    # Unset: Cognito and the ledger follow AWS_ENDPOINT_URL (Moto), as everything else does.
    moto = Runtime.from_env(env)
    assert moto.identity is not None and moto.ledger is not None
    assert moto.identity._endpoint_url == moto.ledger._endpoint_url == "http://localhost:5050"
    assert not [p for p in moto.settings.unsafe_settings() if "IDENTITY_ENDPOINT_URL" in p]
    asyncio.run(moto.aclose())
    # Set but empty (mode 2): AWS's own Cognito and S3 for them; events and mail stay on Moto.
    aws = Runtime.from_env(
        {
            **env,
            "IDENTITY_ENDPOINT_URL": "",
            "MAIL_FROM": "S <a@x.com>",
            "DELETION_LEDGER_BUCKETS": json.dumps({"ap-south-1": "b"}),
        }
    )
    assert aws.identity is not None and aws.ledger is not None
    assert aws.identity._endpoint_url is None and aws.ledger._endpoint_url is None
    # The clients themselves: AWS's own endpoints, not the environment's Moto.
    cognito = aws.identity._client("in").meta.endpoint_url
    assert cognito == "https://cognito-idp.ap-south-1.amazonaws.com"
    s3, _ = aws.ledger._bucket("ap-south-1")
    assert s3.meta.endpoint_url == "https://s3.ap-south-1.amazonaws.com"
    assert aws.sns.meta.endpoint_url == "http://localhost:5050"
    assert aws.mailer is not None and aws.mailer._endpoint_url == "http://localhost:5050"
    assert not [p for p in aws.settings.unsafe_settings() if "IDENTITY_ENDPOINT_URL" in p]
    asyncio.run(aws.aclose())
    # Anywhere else: an emulator, which stg and prod refuse.
    elsewhere = UsersSettings.model_validate({**env, "IDENTITY_ENDPOINT_URL": "http://moto:5000"})
    assert elsewhere.identity_endpoint == "http://moto:5000"
    assert any("IDENTITY_ENDPOINT_URL is set" in p for p in elsewhere.unsafe_settings())


def test_a_malformed_user_pool_id_stops_the_service():
    with pytest.raises(ValueError, match="isn't a Cognito user pool id"):
        Runtime.from_env({**_env("mongodb://x"), "USER_POOL_IDS": json.dumps({"in": "nope"})})


@pytest.mark.live_service
def test_the_lifespan_shares_one_runtime_and_closes_it(
    monkeypatch, fake_aws_credentials, mongo_uri
):
    env = _env(mongo_uri)
    for key, value in env.items():
        monkeypatch.setenv(key, value)

    async def run() -> None:
        async with main.app.router.lifespan_context(main.app):
            async with main.internal_app.router.lifespan_context(main.internal_app):
                runtime = main.app.state.runtime
                assert runtime is not None and main.internal_app.state.runtime is runtime
            assert main.app.state.runtime is runtime  # still open for the public app
        assert main.app.state.runtime is None
        # The lifespan prepared the collections before serving; drop the test database.
        client: AsyncMongoClient[dict[str, Any]] = MongoClient(mongo_uri)
        assert {"outbox", "tombstones", USERS} <= set(
            await client[env["MONGODB_DB_NAME"]].list_collection_names()
        )
        await client.drop_database(env["MONGODB_DB_NAME"])
        await client.close()

    asyncio.run(run())
    monkeypatch.delenv("MONGODB_URI")

    async def unconfigured() -> None:
        async with main.app.router.lifespan_context(main.app):
            assert main.app.state.runtime is None

    asyncio.run(unconfigured())


def test_the_mailer_comes_from_mail_from_and_its_absence_is_unsafe(fake_aws_credentials):
    env = _env("mongodb://x")
    without = UsersSettings.model_validate(env)
    assert any("MAIL_FROM is unset" in p for p in without.unsafe_settings())
    with_mail = UsersSettings.model_validate({**env, "MAIL_FROM": "Superpower <no-reply@x.com>"})
    assert not any("MAIL_FROM" in p for p in with_mail.unsafe_settings())
    runtime = Runtime.from_env(
        {**env, "MAIL_FROM": "Superpower <no-reply@x.com>", "MAIL_CONFIGURATION_SET": "set"}
    )
    assert runtime.mailer is not None and runtime.mailer.configuration_set == "set"
    asyncio.run(runtime.aclose())
    plain = Runtime.from_env(env)
    assert plain.mailer is None
    asyncio.run(plain.aclose())
