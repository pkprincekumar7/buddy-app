"""The operator's account commands (users.invite, lock, unlock, delete, replay_deletions,
recover_pool) against Moto's user pools and S3, and a throwaway database."""

from __future__ import annotations

import asyncio
import io
import json
import uuid
from collections.abc import Awaitable, Callable, Iterator
from datetime import UTC, datetime
from typing import Any

import boto3
import pytest
from moto import mock_aws
from pymongo import AsyncMongoClient
from users_testkit import LEDGER_BUCKET, REGION, ledger_bucket

from common.deletion import PARTICIPANTS
from common.events.store import ensure_outbox, ensure_tombstones
from common.mongo import MongoClient
from users import delete, invite, lock, recover_pool, replay_deletions, seed, unlock
from users.app import commands, deletion
from users.app.commands import CommandError, Context
from users.app.deletion import Deleter
from users.app.identity import AlreadyExists, Identity, IdentityUnavailable, PoolUser
from users.app.ledger import Ledger
from users.app.store import ACCOUNTS, ensure_accounts, ensure_users, new_account

pytestmark = pytest.mark.live_service

EMAIL = "jane@example.com"


@pytest.fixture
def cognito(fake_aws_credentials) -> Iterator[tuple[Any, str]]:
    with mock_aws():
        client = boto3.client("cognito-idp", region_name="ap-south-1")
        pool_id = client.create_user_pool(
            PoolName="in",
            UsernameAttributes=["email"],
            Schema=[
                {"Name": "uid", "AttributeDataType": "String", "Mutable": False},
                {"Name": "onboarded", "AttributeDataType": "String", "Mutable": True},
            ],
        )["UserPool"]["Id"]
        ledger_bucket()
        yield client, pool_id


def with_context(
    mongo_uri: str,
    pool_id: str,
    test: Callable[[Context], Awaitable[None]],
    *,
    served: list[str] | None = None,
    identity: Identity | None = None,
    app_env: str = "local",
    ledger: Ledger | None = None,
) -> None:
    async def go() -> None:
        client: AsyncMongoClient[dict[str, Any]] = MongoClient(mongo_uri)
        name = f"users_cmd_{uuid.uuid4().hex[:10]}"
        try:
            db = client[name]
            for ensure in (ensure_users, ensure_accounts, ensure_outbox, ensure_tombstones):
                await ensure(db)
            pools = identity or Identity({"in": pool_id})
            deleter = Deleter(
                client=client,
                db=db,
                identity=pools,
                ledger=ledger or Ledger({REGION: LEDGER_BUCKET}),
                participants=PARTICIPANTS,
                region=REGION,
            )
            await test(Context(db, pools, served, deleter, app_env))
        finally:
            await client.drop_database(name)
            await client.close()

    asyncio.run(go())


def _user(client: Any, pool_id: str, username: str) -> dict[str, Any]:
    user = client.admin_get_user(UserPoolId=pool_id, Username=username)
    return {a["Name"]: a["Value"] for a in user["UserAttributes"]} | {"Enabled": user["Enabled"]}


def test_invite_makes_the_record_then_the_cognito_user(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        uid = await commands.invite(context, "in", " Jane@Example.com ", suppress=True)
        account = await context.db[ACCOUNTS].find_one({"_id": uid, "location": "in"})
        assert account is not None and account["email"] == EMAIL and account["version"] == 2
        assert account["onboarded_at"] is None and account["locked"] is False
        user = _user(client, pool_id, account["username"])
        assert user["custom:uid"] == uid and user["email"] == EMAIL

    with_context(mongo_uri, pool_id, test)


def test_invite_refuses_an_email_already_in_the_location(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        await commands.invite(context, "in", EMAIL, suppress=True)
        with pytest.raises(CommandError, match="account in this location"):
            await commands.invite(context, "in", EMAIL, suppress=True)
        # In the pool only (a deleted record, a user made by hand): refused too (4.9).
        client.admin_create_user(
            UserPoolId=pool_id, Username="b@example.com",
            UserAttributes=[{"Name": "email", "Value": "b@example.com"}], MessageAction="SUPPRESS",
        )  # fmt: skip
        with pytest.raises(CommandError, match="pool already has"):
            await commands.invite(context, "in", "b@example.com", suppress=True)

    with_context(mongo_uri, pool_id, test)


def test_invite_refuses_a_bad_email_or_location(mongo_uri, cognito):
    _, pool_id = cognito

    async def test(context: Context) -> None:
        with pytest.raises(CommandError, match="not an email"):
            await commands.invite(context, "in", "not an email", suppress=True)
        with pytest.raises(CommandError, match="no user pool"):
            await commands.invite(context, "eu", EMAIL, suppress=True)

    with_context(mongo_uri, pool_id, test)


def test_invite_only_for_a_location_this_region_serves(mongo_uri, cognito):
    _, pool_id = cognito

    async def test(context: Context) -> None:
        with pytest.raises(CommandError, match="isn't served from this region"):
            await commands.invite(context, "in", EMAIL, suppress=True)

    with_context(mongo_uri, pool_id, test, served=["eu"])


class Refusing(Identity):
    """Cognito failing to create the user (`error`), or another invitation winning the race."""

    def __init__(self, pool_id: str, *, error: Exception | None = None, race: bool = False):
        super().__init__({"in": pool_id})
        self.error = error
        self.race = race
        self.db: Any = None

    async def find_user(self, location: str, email: str) -> PoolUser | None:
        if self.race:
            await self.db[ACCOUNTS].insert_one(
                new_account(str(uuid.uuid4()), location, email, datetime.now(UTC))
            )
        return await super().find_user(location, email)

    async def create_user(
        self, location: str, email: str, uid: str, *, suppress: bool, onboarded: bool = False
    ) -> str:
        if self.error is not None:
            raise self.error
        return await super().create_user(location, email, uid, suppress=suppress)


def test_invite_removes_the_record_when_cognito_refuses_the_user(mongo_uri, cognito):
    _, pool_id = cognito
    refusing = Refusing(pool_id, error=AlreadyExists("UsernameExistsException"))

    async def test(context: Context) -> None:
        with pytest.raises(AlreadyExists):
            await commands.invite(context, "in", EMAIL, suppress=True)
        assert await context.db[ACCOUNTS].count_documents({}) == 0

    with_context(mongo_uri, pool_id, test, identity=refusing)


def test_an_invitation_cognito_didnt_answer_is_finished_by_a_rerun(mongo_uri, cognito):
    client, pool_id = cognito
    flaky = Refusing(pool_id, error=IdentityUnavailable("InternalErrorException"))

    async def test(context: Context) -> None:
        with pytest.raises(CommandError, match="run the same users.invite again"):
            await commands.invite(context, "in", EMAIL, suppress=True)
        kept = await context.db[ACCOUNTS].find_one({"email": EMAIL})
        assert kept is not None and kept["username"] is None
        flaky.error = None
        uid = await commands.invite(context, "in", EMAIL, suppress=True)
        assert uid == kept["_id"]
        done = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert done is not None and done["username"]
        assert _user(client, pool_id, done["username"])["custom:uid"] == uid

    with_context(mongo_uri, pool_id, test, identity=flaky)


def test_a_rerun_adopts_the_user_cognito_made_without_answering(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        uid = str(uuid.uuid4())
        await context.db[ACCOUNTS].insert_one(new_account(uid, "in", EMAIL, datetime.now(UTC)))
        username = await context.identity.create_user("in", EMAIL, uid, suppress=True)
        assert await commands.invite(context, "in", EMAIL, suppress=True) == uid
        done = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert done is not None and done["username"] == username

    with_context(mongo_uri, pool_id, test)


def test_a_rerun_refuses_a_pool_user_with_another_uid(mongo_uri, cognito):
    _, pool_id = cognito

    async def test(context: Context) -> None:
        uid = str(uuid.uuid4())
        await context.db[ACCOUNTS].insert_one(new_account(uid, "in", EMAIL, datetime.now(UTC)))
        await context.identity.create_user("in", EMAIL, str(uuid.uuid4()), suppress=True)
        with pytest.raises(CommandError, match="another uid"):
            await commands.invite(context, "in", EMAIL, suppress=True)

    with_context(mongo_uri, pool_id, test)


def test_invite_loses_a_race_to_another_invitation(mongo_uri, cognito):
    _, pool_id = cognito
    racing = Refusing(pool_id, race=True)

    async def test(context: Context) -> None:
        racing.db = context.db
        with pytest.raises(CommandError, match="account in this location"):
            await commands.invite(context, "in", EMAIL, suppress=True)
        assert await context.db[ACCOUNTS].count_documents({}) == 1

    with_context(mongo_uri, pool_id, test, identity=racing)


def test_lock_finds_a_username_that_wasnt_saved(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        uid = str(uuid.uuid4())
        await context.db[ACCOUNTS].insert_one(new_account(uid, "in", EMAIL, datetime.now(UTC)))
        username = await context.identity.create_user("in", EMAIL, uid, suppress=True)
        await commands.lock(context, "in", uid)
        locked = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert locked is not None and locked["username"] == username and locked["locked"]
        assert _user(client, pool_id, username)["Enabled"] is False

    with_context(mongo_uri, pool_id, test)


def test_lock_and_unlock(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        uid = await commands.invite(context, "in", EMAIL, suppress=True)
        account = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert account is not None
        await commands.lock(context, "in", uid)
        await commands.lock(context, "in", uid)  # safe to repeat
        locked = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert locked is not None and locked["locked"] is True and locked["version"] == 3
        assert _user(client, pool_id, account["username"])["Enabled"] is False
        await commands.unlock(context, "in", uid)
        unlocked = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert unlocked is not None and unlocked["locked"] is False
        assert _user(client, pool_id, account["username"])["Enabled"] is True

    with_context(mongo_uri, pool_id, test)


def test_lock_needs_an_account_with_a_cognito_user(mongo_uri, cognito):
    _, pool_id = cognito

    async def test(context: Context) -> None:
        uid = str(uuid.uuid4())
        with pytest.raises(CommandError, match="no account"):
            await commands.lock(context, "in", uid)
        await context.db[ACCOUNTS].insert_one(new_account(uid, "in", EMAIL, datetime.now(UTC)))
        with pytest.raises(CommandError, match="no Cognito user"):
            await commands.unlock(context, "in", uid)

    with_context(mongo_uri, pool_id, test)


def test_no_invite_lock_or_unlock_for_an_account_being_deleted(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        account = await _invited(context)
        await commands.delete(context, "in", account["_id"])
        for command in (commands.lock, commands.unlock):
            with pytest.raises(CommandError, match="is being deleted"):
                await command(context, "in", account["_id"])
        assert _user(client, pool_id, account["username"])["Enabled"] is False
        # An invitation the deletion caught before its Cognito user was made isn't finished.
        unfinished = await _invited(context, "b@example.com")
        await context.db[ACCOUNTS].update_one(
            {"_id": unfinished["_id"]}, {"$set": {"username": None}}
        )
        await commands.delete(context, "in", unfinished["_id"])
        with pytest.raises(CommandError, match="is being deleted"):
            await commands.invite(context, "in", "b@example.com", suppress=True)

    with_context(mongo_uri, pool_id, test)


# ── deletion and recovery ──────────────────────────────────────────────────────


async def _invited(context: Context, email: str = EMAIL, **fields: Any) -> dict[str, Any]:
    uid = await commands.invite(context, "in", email, suppress=True)
    if fields:
        await context.db[ACCOUNTS].update_one({"_id": uid}, {"$set": fields})
    account = await context.db[ACCOUNTS].find_one({"_id": uid})
    assert account is not None
    return account


def _ledger_uids() -> list[str]:
    s3 = boto3.client("s3", region_name=REGION)
    return [o["Key"] for o in s3.list_objects_v2(Bucket=LEDGER_BUCKET).get("Contents", [])]


def test_delete_starts_the_deletion_and_disables_the_user(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        account = await _invited(context)
        uid = account["_id"]
        assert (
            await commands.delete(context, "in", uid) == f"deletion started uid={uid} location=in"
        )
        stored = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert stored is not None and stored["deletion"]["cognito_disabled"] is True
        assert _user(client, pool_id, account["username"])["Enabled"] is False
        assert await context.db.outbox.count_documents({"event_type": "user.deletion_requested"})
        assert _ledger_uids() == [f"deletions/in/{uid}"]
        again = await commands.delete(context, "in", uid)
        assert again.startswith("already being deleted")
        with pytest.raises(CommandError, match="no account"):
            await commands.delete(context, "in", str(uuid.uuid4()))

    with_context(mongo_uri, pool_id, test)


def test_delete_when_the_ledger_cant_be_written(mongo_uri, cognito):
    _, pool_id = cognito

    async def test(context: Context) -> None:
        account = await _invited(context)
        with pytest.raises(CommandError, match="couldn't be written"):
            await commands.delete(context, "in", account["_id"])

    with_context(mongo_uri, pool_id, test, ledger=Ledger({REGION: "no-such-bucket"}))


def test_the_deletion_commands_need_a_deleter(mongo_uri, cognito):
    _, pool_id = cognito

    async def test(context: Context) -> None:
        account = await _invited(context)
        bare = Context(context.db, context.identity, None)
        with pytest.raises(CommandError, match="isn't configured"):
            await commands.delete(bare, "in", account["_id"])

    with_context(mongo_uri, pool_id, test)


def test_replay_deletes_again_what_a_restore_brought_back(mongo_uri, cognito):
    _, pool_id = cognito

    async def test(context: Context) -> None:
        restored = await _invited(context)
        deleting = await _invited(context, "b@example.com")
        assert context.deleter is not None and context.deleter.ledger is not None
        ledger = context.deleter.ledger
        now = datetime.now(UTC)
        # Entries for an account the restore brought back, one it brought back part-way
        # deleted (a confirmation from before the backup), and one it didn't bring back.
        await ledger.record(REGION, "in", restored["_id"], now)
        await commands.delete(context, "in", deleting["_id"])
        await context.db[ACCOUNTS].update_one(
            {"_id": deleting["_id"]}, {"$set": {"deletion.confirmed": ["children"]}}
        )
        before = await context.db[ACCOUNTS].find_one({"_id": deleting["_id"]})
        assert before is not None
        await ledger.record(REGION, "in", str(uuid.uuid4()), now)
        await context.db.outbox.delete_many({})
        summary = await commands.replay_deletions(context, "in")
        assert summary == "replayed=1 restarted=1 already_gone=1 location=in"
        stored = await context.db[ACCOUNTS].find_one({"_id": restored["_id"]})
        assert stored is not None and "deletion" in stored
        # The part-way one: every service asked again, at a new version, none confirmed yet.
        again = await context.db[ACCOUNTS].find_one({"_id": deleting["_id"]})
        assert again is not None
        assert again["deletion"]["confirmed"] == []
        assert again["deletion"]["cognito_disabled"] is True
        assert again["version"] == before["version"] + 1
        sent = await context.db.outbox.find(
            {"event_type": "user.deletion_requested", "aggregate_id": deleting["_id"]}
        ).to_list(None)
        assert [e["version"] for e in sent] == [again["version"]]

    with_context(mongo_uri, pool_id, test)


def test_restarting_a_deletion_that_isnt_open_changes_nothing(mongo_uri, cognito):
    _, pool_id = cognito

    async def test(context: Context) -> None:
        assert context.deleter is not None
        account = await _invited(context)
        assert await deletion.restart(context.deleter, account) == account
        # Finished between the read and the restart: nothing is sent.
        gone = {**account, "deletion": {"confirmed": []}, "_id": str(uuid.uuid4())}
        assert await deletion.restart(context.deleter, gone) == gone
        assert await context.db.outbox.count_documents({}) == 0

    with_context(mongo_uri, pool_id, test)


def test_replay_needs_a_readable_ledger(mongo_uri, cognito):
    _, pool_id = cognito

    async def unreadable(context: Context) -> None:
        with pytest.raises(CommandError, match="couldn't be read"):
            await commands.replay_deletions(context, "in")

    with_context(mongo_uri, pool_id, unreadable, ledger=Ledger({REGION: "no-such-bucket"}))

    async def missing(context: Context) -> None:
        with pytest.raises(CommandError, match="no deletion ledger bucket"):
            await commands.replay_deletions(context, "in")

    with_context(mongo_uri, pool_id, missing, ledger=Ledger({}))


def test_recover_pool_gives_every_account_its_cognito_user_back(mongo_uri, cognito):
    client, pool_id = cognito
    new_pool = client.create_user_pool(
        PoolName="in-again",
        UsernameAttributes=["email"],
        Schema=[
            {"Name": "uid", "AttributeDataType": "String", "Mutable": False},
            {"Name": "onboarded", "AttributeDataType": "String", "Mutable": True},
        ],
    )["UserPool"]["Id"]

    async def test(context: Context) -> None:
        joined = await _invited(context, onboarded_at=datetime.now(UTC))
        locked = await _invited(context, "b@example.com", locked=True)
        invited = await _invited(context, "c@example.com")
        deleting = await _invited(context, "d@example.com")
        await commands.delete(context, "in", deleting["_id"])
        # The pool is lost and recreated: new pool id, no users.
        context.identity = Identity({"in": new_pool})
        assert await commands.recover_pool(context, "in", per_second=1000) == (
            "created=3 kept=0 location=in"
        )
        by_uid = {}
        for account in (joined, locked, invited):
            stored = await context.db[ACCOUNTS].find_one({"_id": account["_id"]})
            assert stored is not None
            by_uid[account["_id"]] = _user(client, new_pool, stored["username"])
        assert by_uid[joined["_id"]]["custom:uid"] == joined["_id"]
        assert by_uid[joined["_id"]]["custom:onboarded"] == "true"
        assert "custom:onboarded" not in by_uid[invited["_id"]]
        assert by_uid[locked["_id"]]["Enabled"] is False
        assert by_uid[invited["_id"]]["Enabled"] is True
        # Safe to re-run; a pool user with the email and another uid is reported.
        client.admin_create_user(
            UserPoolId=new_pool, Username="e@example.com", MessageAction="SUPPRESS",
            UserAttributes=[
                {"Name": "email", "Value": "e@example.com"},
                {"Name": "custom:uid", "Value": str(uuid.uuid4())},
            ],
        )  # fmt: skip
        other = str(uuid.uuid4())
        await context.db[ACCOUNTS].insert_one(
            {**new_account(other, "in", "e@example.com", datetime.now(UTC)), "username": "old"}
        )
        summary = await commands.recover_pool(context, "in", per_second=1000)
        assert summary.startswith("created=0 kept=3 location=in conflicts=" + other)

    with_context(mongo_uri, pool_id, test, app_env="dev")


def test_recover_pool_emails_the_users_in_stg_and_prod(mongo_uri, cognito):
    _, pool_id = cognito
    sent: list[bool] = []

    class Recording(Identity):
        async def create_user(
            self, location: str, email: str, uid: str, *, suppress: bool, onboarded: bool = False
        ) -> str:
            sent.append(suppress)
            return "u"

    async def test(context: Context) -> None:
        await context.db[ACCOUNTS].insert_one(
            new_account(str(uuid.uuid4()), "in", EMAIL, datetime.now(UTC))
        )
        await commands.recover_pool(context, "in", per_second=1000)
        assert sent == [False]

    with_context(mongo_uri, pool_id, test, app_env="prod", identity=Recording({"in": pool_id}))


# ── users.seed (the local stack's test users, 6.3) ─────────────────────────────

PASSWORD = "Correct-Horse-Battery-9"


def _signs_in(client: Any, pool_id: str, password: str) -> bool:
    app = client.create_user_pool_client(
        UserPoolId=pool_id, ClientName="local", ExplicitAuthFlows=["ALLOW_USER_PASSWORD_AUTH"]
    )["UserPoolClient"]["ClientId"]
    try:
        answer = client.initiate_auth(
            ClientId=app,
            AuthFlow="USER_PASSWORD_AUTH",
            AuthParameters={"USERNAME": EMAIL, "PASSWORD": password},
        )
    except client.exceptions.NotAuthorizedException:
        return False
    return "AuthenticationResult" in answer


def test_seed_invites_and_sets_a_permanent_password(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        uid = await commands.seed(context, "in", EMAIL, PASSWORD)
        account = await context.db[ACCOUNTS].find_one({"_id": uid, "location": "in"})
        assert account is not None and account["username"]
        assert _signs_in(client, pool_id, PASSWORD)
        # Again: the same account, the new password.
        assert await commands.seed(context, "in", " Jane@Example.com ", PASSWORD + "x") == uid
        assert await context.db[ACCOUNTS].count_documents({}) == 1
        assert _signs_in(client, pool_id, PASSWORD + "x")
        assert not _signs_in(client, pool_id, PASSWORD)

    with_context(mongo_uri, pool_id, test)


def test_seed_again_after_moto_lost_the_user(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        uid = await commands.seed(context, "in", EMAIL, PASSWORD)
        await context.db[ACCOUNTS].update_one(
            {"_id": uid}, {"$set": {"onboarded_at": datetime.now(UTC)}}
        )
        before = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert before is not None
        old = before["username"]
        client.admin_delete_user(UserPoolId=pool_id, Username=old)  # a Moto restart
        assert await commands.seed(context, "in", EMAIL, PASSWORD) == uid
        account = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert account is not None
        user = _user(client, pool_id, account["username"])
        assert user["custom:uid"] == uid and user["custom:onboarded"] == "true"
        assert _signs_in(client, pool_id, PASSWORD)

    with_context(mongo_uri, pool_id, test)


def test_seed_keeps_a_locked_account_locked_when_it_makes_the_user_again(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        uid = await commands.seed(context, "in", EMAIL, PASSWORD)
        await commands.lock(context, "in", uid)
        account = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert account is not None
        client.admin_delete_user(UserPoolId=pool_id, Username=account["username"])
        assert await commands.seed(context, "in", EMAIL, PASSWORD) == uid
        account = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert account is not None and account["locked"] is True
        user = client.admin_get_user(UserPoolId=pool_id, Username=account["username"])
        assert user["Enabled"] is False
        assert not _signs_in(client, pool_id, PASSWORD)

    with_context(mongo_uri, pool_id, test)


def test_seed_refuses_a_pool_user_with_another_uid(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        uid = await commands.seed(context, "in", EMAIL, PASSWORD)
        account = await context.db[ACCOUNTS].find_one({"_id": uid})
        assert account is not None
        client.admin_update_user_attributes(
            UserPoolId=pool_id,
            Username=account["username"],
            UserAttributes=[{"Name": "custom:uid", "Value": str(uuid.uuid4())}],
        )
        with pytest.raises(CommandError, match="another uid"):
            await commands.seed(context, "in", EMAIL, PASSWORD + "x")
        assert _signs_in(client, pool_id, PASSWORD)  # its password wasn't touched

    with_context(mongo_uri, pool_id, test)


def test_seed_refuses_an_account_being_deleted(mongo_uri, cognito):
    _, pool_id = cognito

    async def test(context: Context) -> None:
        uid = await commands.seed(context, "in", EMAIL, PASSWORD)
        await context.db[ACCOUNTS].update_one(
            {"_id": uid},
            {
                "$set": {
                    "deletion": {
                        "requested_at": datetime.now(UTC),
                        "expected": [],
                        "confirmed": [],
                        "cognito_disabled": False,
                    }
                }
            },
        )
        with pytest.raises(CommandError, match="being deleted"):
            await commands.seed(context, "in", EMAIL, PASSWORD)

    with_context(mongo_uri, pool_id, test)


def test_seed_finishes_an_invitation_that_stopped(mongo_uri, cognito):
    client, pool_id = cognito

    async def test(context: Context) -> None:
        uid = await commands.invite(context, "in", EMAIL, suppress=True)
        await context.db[ACCOUNTS].update_one({"_id": uid}, {"$set": {"username": None}})
        assert await commands.seed(context, "in", EMAIL, PASSWORD) == uid
        assert _signs_in(client, pool_id, PASSWORD)

    with_context(mongo_uri, pool_id, test)


def test_seed_is_for_the_local_stack_only(mongo_uri, cognito):
    _, pool_id = cognito

    async def test(context: Context) -> None:
        with pytest.raises(CommandError, match="local stack only"):
            await commands.seed(context, "in", EMAIL, PASSWORD)
        assert await context.db[ACCOUNTS].count_documents({}) == 0

    with_context(mongo_uri, pool_id, test, app_env="dev")


# ── the command lines ──────────────────────────────────────────────────────────


def _env(mongo_uri: str, pool_id: str, **extra: str) -> dict[str, str]:
    return {
        "MONGODB_URI": mongo_uri,
        "MONGODB_DB_NAME": f"users_cli_{uuid.uuid4().hex[:10]}",
        "USER_POOL_IDS": json.dumps({"in": pool_id}),
        "DELETION_LEDGER_BUCKETS": json.dumps({REGION: LEDGER_BUCKET}),
        "APP_ENV": "local",
        "AWS_REGION": "ap-south-1",
        **extra,
    }


def _drop(mongo_uri: str, name: str) -> None:
    async def go() -> None:
        client: AsyncMongoClient[dict[str, Any]] = MongoClient(mongo_uri)
        await client.drop_database(name)
        await client.close()

    asyncio.run(go())


def test_the_command_lines(mongo_uri, cognito, capsys, monkeypatch):
    monkeypatch.delenv("AWS_ENDPOINT_URL", raising=False)
    _, pool_id = cognito
    env = _env(mongo_uri, pool_id)
    try:
        assert invite.main(["in", EMAIL, "--suppress"], env) == 0
        out = capsys.readouterr().out
        assert out.startswith("users.invite: invited uid=") and EMAIL not in out
        uid = out.split("uid=")[1].split()[0]
        assert lock.main(["in", uid], env) == 0
        assert capsys.readouterr().out == f"users.lock: locked uid={uid} location=in\n"
        assert unlock.main(["in", uid], env) == 0
        assert capsys.readouterr().out == f"users.unlock: unlocked uid={uid} location=in\n"

        assert invite.main(["in", EMAIL, "--suppress"], env) == 1
        assert "already has this email" in capsys.readouterr().out
        assert lock.main(["in", str(uuid.uuid4())], env) == 1
        assert "no account" in capsys.readouterr().out
    finally:
        _drop(mongo_uri, env["MONGODB_DB_NAME"])


def test_the_seed_command_line_reads_the_password_from_stdin(
    mongo_uri, cognito, capsys, monkeypatch
):
    monkeypatch.delenv("AWS_ENDPOINT_URL", raising=False)
    client, pool_id = cognito
    env = _env(mongo_uri, pool_id)
    try:
        assert seed.main(["in", EMAIL], env, io.StringIO(PASSWORD + "\n")) == 0
        out = capsys.readouterr().out
        assert out.startswith("users.seed: seeded uid=") and PASSWORD not in out
        assert _signs_in(client, pool_id, PASSWORD)
        assert seed.main(["in", EMAIL], env, io.StringIO("")) == 1
        assert "password on stdin" in capsys.readouterr().out
        # Moto's default policy wants a digit and a symbol, so this is refused.
        assert seed.main(["in", EMAIL], env, io.StringIO("short")) == 1
        assert "Cognito refused (InvalidInput" in capsys.readouterr().out
    finally:
        _drop(mongo_uri, env["MONGODB_DB_NAME"])


def test_the_command_lines_report_cognito_refusing(mongo_uri, cognito, capsys, monkeypatch):
    monkeypatch.delenv("AWS_ENDPOINT_URL", raising=False)
    _, pool_id = cognito
    # A pool that doesn't exist: Cognito answers ResourceNotFoundException.
    env = _env(mongo_uri, "ap-south-1_Missing")
    try:
        assert invite.main(["in", EMAIL], env) == 1
        assert "Cognito refused (IdentityUnavailable" in capsys.readouterr().out
    finally:
        _drop(mongo_uri, env["MONGODB_DB_NAME"])


def test_a_deployed_region_serves_only_its_locations(mongo_uri, cognito, capsys, monkeypatch):
    monkeypatch.delenv("AWS_ENDPOINT_URL", raising=False)
    _, pool_id = cognito
    env = _env(mongo_uri, pool_id, APP_ENV="dev", AWS_REGION="eu-west-1")
    try:
        assert invite.main(["in", EMAIL], env) == 1
        assert "isn't served from this region" in capsys.readouterr().out
    finally:
        _drop(mongo_uri, env["MONGODB_DB_NAME"])


def test_the_command_lines_need_the_database(capsys):
    assert invite.main(["in", EMAIL], {}) == 1
    assert "set MONGODB_URI" in capsys.readouterr().out


def test_the_deletion_command_lines(mongo_uri, cognito, capsys, monkeypatch):
    monkeypatch.delenv("AWS_ENDPOINT_URL", raising=False)
    _, pool_id = cognito
    env = _env(mongo_uri, pool_id)
    try:
        assert invite.main(["in", EMAIL, "--suppress"], env) == 0
        uid = capsys.readouterr().out.split("uid=")[1].split()[0]
        assert delete.main(["in", uid], env) == 0
        assert capsys.readouterr().out == f"users.delete: deletion started uid={uid} location=in\n"
        assert replay_deletions.main(["in"], env) == 0
        assert "restarted=1" in capsys.readouterr().out
        assert recover_pool.main(["in", "--per-second", "1000"], env) == 0
        assert capsys.readouterr().out == "users.recover_pool: created=0 kept=0 location=in\n"
    finally:
        _drop(mongo_uri, env["MONGODB_DB_NAME"])


def test_recover_pool_refuses_a_rate_of_zero(capsys):
    with pytest.raises(SystemExit):
        recover_pool.main(["in", "--per-second", "0"], {})
    assert "--per-second must be above 0" in capsys.readouterr().err
