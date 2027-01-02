"""users' Cognito client (users.app.identity): the admin calls against Moto's user pools, the
user's own calls against a client that records what's sent, and the error mapping."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import Any

import boto3
import pytest
from botocore.exceptions import ClientError, EndpointConnectionError
from moto import mock_aws

from users.app import identity as idp
from users.app.identity import Identity, region_of

UID = "0f8fad5b-d9cb-469f-a165-70867728950e"


def _pool(client: Any, name: str) -> str:
    return str(
        client.create_user_pool(
            PoolName=name,
            UsernameAttributes=["email"],
            Schema=[
                {"Name": "uid", "AttributeDataType": "String", "Mutable": False},
                {"Name": "onboarded", "AttributeDataType": "String", "Mutable": True},
            ],
        )["UserPool"]["Id"]
    )


def _attributes(client: Any, pool_id: str, username: str) -> dict[str, str]:
    user = client.admin_get_user(UserPoolId=pool_id, Username=username)
    return {a["Name"]: a["Value"] for a in user["UserAttributes"]} | {
        "enabled": str(user["Enabled"])
    }


def test_the_admin_calls_against_moto(fake_aws_credentials):
    with mock_aws():
        cognito = boto3.client("cognito-idp", region_name="ap-south-1")
        pool_id = _pool(cognito, "in")
        identity = Identity({"in": pool_id})

        async def go() -> None:
            assert await identity.find_user("in", "jane@example.com") is None
            username = await identity.create_user("in", "jane@example.com", UID, suppress=True)
            found = await identity.find_user("in", "jane@example.com")
            assert found == idp.PoolUser(username, UID)
            stored = _attributes(cognito, pool_id, username)
            assert stored["email"] == "jane@example.com"
            assert stored["email_verified"] == "true" and stored["custom:uid"] == UID

            await identity.set_onboarded("in", username, True)
            assert _attributes(cognito, pool_id, username)["custom:onboarded"] == "true"
            await identity.set_onboarded("in", username, False)
            assert _attributes(cognito, pool_id, username)["custom:onboarded"] == "false"

            await identity.disable("in", username)
            assert _attributes(cognito, pool_id, username)["enabled"] == "False"
            await identity.sign_out_user_everywhere("in", username)
            # Moto takes the email MFA call but keeps no email MFA (the route says so).
            await identity.set_mfa("in", username, email=True, totp=False)
            assert (await identity.get_mfa("in", username)).methods == ()
            # TOTP only once its first code was verified, as in Cognito.
            with pytest.raises(idp.InvalidInput):
                await identity.set_mfa("in", username, email=False, totp=True)
            await identity.enable("in", username)
            assert _attributes(cognito, pool_id, username)["enabled"] == "True"

            exported = await identity.export_user("in", username)
            assert exported["username"] == username and exported["enabled"] is True
            assert exported["attributes"]["custom:uid"] == UID
            assert exported["status"] == "FORCE_CHANGE_PASSWORD"  # invited, not signed in yet
            assert not any("password" in name.lower() for name in exported["attributes"])

            await identity.delete_user("in", username)
            with pytest.raises(idp.UserGone):
                await identity.export_user("in", username)
            assert await identity.find_user("in", "jane@example.com") is None
            with pytest.raises(idp.UserGone):
                await identity.disable("in", "nobody")
            await identity.create_user("in", "jane@example.com", UID, suppress=True)
            with pytest.raises(idp.AlreadyExists):
                await identity.create_user("in", "jane@example.com", UID, suppress=True)

        asyncio.run(go())


class Recording:
    """A boto3 client stand-in: records each call, answers from `answers`, raises `error`."""

    def __init__(self, answers: dict[str, Any] | None = None) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.answers = answers or {}
        self.error: Exception | None = None

    def __getattr__(self, method: str) -> Any:
        def call(**kwargs: Any) -> Any:
            self.calls.append((method, kwargs))
            if self.error is not None:
                raise self.error
            return self.answers.get(method, {})

        return call


def _identity(client: Recording, **options: Any) -> tuple[Identity, list[dict[str, Any]]]:
    made: list[dict[str, Any]] = []

    def factory(service: str, **kwargs: Any) -> Recording:
        assert service == "cognito-idp"
        made.append(kwargs)
        return client

    pools = {"in": "ap-south-1_In", "apac": "ap-south-1_Apac", "eu": "eu-west-1_Eu"}
    return Identity(pools, client_factory=factory, **options), made


def test_the_users_own_calls_send_the_token():
    client = Recording(
        {
            "get_user": {
                "Username": "u-1",
                "UserAttributes": [
                    {"Name": "email", "Value": "jane@example.com"},
                    {"Name": "email_verified", "Value": "true"},
                ],
            }
        }
    )
    identity, _ = _identity(client)

    async def go() -> None:
        user = await identity.get_user("in", "tok")
        assert user == idp.CognitoUser("u-1", "jane@example.com", True)
        await identity.change_email("in", "tok", "new@example.com")
        await identity.verify_email("in", "tok", "123456")

    asyncio.run(go())
    assert client.calls == [
        ("get_user", {"AccessToken": "tok"}),
        (
            "update_user_attributes",
            {"AccessToken": "tok", "UserAttributes": [{"Name": "email", "Value": "new@example.com"}]},
        ),
        ("verify_user_attribute", {"AccessToken": "tok", "AttributeName": "email", "Code": "123456"}),
    ]  # fmt: skip


def test_the_email_mfa_admin_calls():
    client = Recording(
        {
            "admin_get_user": {
                "Username": "u-1",
                "UserMFASettingList": ["EMAIL_OTP", "SOFTWARE_TOKEN_MFA"],
            }
        }
    )
    identity, _ = _identity(client)

    async def go() -> None:
        assert await identity.get_mfa("in", "u-1") == idp.Mfa(
            email=True, totp=True, methods=("EMAIL_OTP", "SOFTWARE_TOKEN_MFA")
        )
        await identity.set_mfa("in", "u-1", email=True, totp=False)
        await identity.set_mfa("in", "u-1", email=True, totp=True)
        await identity.set_mfa("in", "u-1", email=False, totp=False)

    asyncio.run(go())
    pool = {"UserPoolId": "ap-south-1_In", "Username": "u-1"}

    def settings(email: tuple[bool, bool], totp: tuple[bool, bool]) -> dict[str, Any]:
        return {
            **pool,
            "EmailMfaSettings": {"Enabled": email[0], "PreferredMfa": email[1]},
            "SoftwareTokenMfaSettings": {"Enabled": totp[0], "PreferredMfa": totp[1]},
        }

    # With both on, the authenticator app is the preferred one.
    assert client.calls == [
        ("admin_get_user", pool),
        ("admin_set_user_mfa_preference", settings((True, True), (False, False))),
        ("admin_set_user_mfa_preference", settings((True, False), (True, True))),
        ("admin_set_user_mfa_preference", settings((False, False), (False, False))),
    ]


def test_the_totp_setup_calls_send_the_token():
    client = Recording(
        {
            "associate_software_token": {"SecretCode": "JBSWY3DPEHPK3PXP"},
            "verify_software_token": {"Status": "SUCCESS"},
        }
    )
    identity, _ = _identity(client)

    async def go() -> None:
        assert await identity.start_totp("in", "tok") == "JBSWY3DPEHPK3PXP"
        await identity.verify_totp("in", "tok", "123456")
        client.answers["verify_software_token"] = {"Status": "ERROR"}
        with pytest.raises(idp.InvalidCode):
            await identity.verify_totp("in", "tok", "654321")

    asyncio.run(go())
    verify = {"AccessToken": "tok", "FriendlyDeviceName": "Authenticator app"}
    assert client.calls == [
        ("associate_software_token", {"AccessToken": "tok"}),
        ("verify_software_token", {**verify, "UserCode": "123456"}),
        ("verify_software_token", {**verify, "UserCode": "654321"}),
    ]


def test_the_totp_setup_against_moto(fake_aws_credentials):
    with mock_aws():
        cognito = boto3.client("cognito-idp", region_name="ap-south-1")
        pool_id = _pool(cognito, "in")
        client_id = cognito.create_user_pool_client(
            UserPoolId=pool_id, ClientName="web", ExplicitAuthFlows=["ALLOW_USER_PASSWORD_AUTH"]
        )["UserPoolClient"]["ClientId"]
        identity = Identity({"in": pool_id})

        async def go() -> None:
            username = await identity.create_user("in", "jane@example.com", UID, suppress=True)
            password = "Passphrase-long-enough-1"  # Moto's default policy
            await identity.set_password("in", username, password)
            token = cognito.initiate_auth(
                ClientId=client_id,
                AuthFlow="USER_PASSWORD_AUTH",
                AuthParameters={"USERNAME": "jane@example.com", "PASSWORD": password},
            )["AuthenticationResult"]["AccessToken"]
            assert await identity.start_totp("in", token)
            await identity.verify_totp("in", token, "123456")  # Moto takes any code
            await identity.set_mfa("in", username, email=False, totp=True)
            assert await identity.get_mfa("in", username) == idp.Mfa(
                email=False, totp=True, methods=("SOFTWARE_TOKEN_MFA",)
            )
            await identity.set_mfa("in", username, email=False, totp=False)
            assert not (await identity.get_mfa("in", username)).totp

        asyncio.run(go())


def test_no_mfa_methods():
    client = Recording({"admin_get_user": {"Username": "u-1"}})
    identity, _ = _identity(client)
    assert asyncio.run(identity.get_mfa("in", "u-1")) == idp.Mfa(
        email=False, totp=False, methods=()
    )


def test_get_user_without_an_email():
    client = Recording({"get_user": {"Username": "u-1", "UserAttributes": []}})
    identity, _ = _identity(client)
    user = asyncio.run(identity.get_user("in", "tok"))
    assert user.email is None and not user.email_verified


def test_inviting_without_suppress_lets_cognito_send_the_email():
    client = Recording({"admin_create_user": {"User": {"Username": "u-1"}}})
    identity, _ = _identity(client)
    assert asyncio.run(identity.create_user("in", "a@example.com", UID, suppress=False)) == "u-1"
    sent = client.calls[0][1]
    assert sent["DesiredDeliveryMediums"] == ["EMAIL"] and "MessageAction" not in sent


def test_one_client_per_region_at_the_configured_endpoint():
    client = Recording()
    identity, made = _identity(client, endpoint_url="http://moto:5000")

    async def go() -> None:
        await identity.enable("in", "u")
        await identity.enable("apac", "u")
        await identity.enable("eu", "u")

    asyncio.run(go())
    assert made == [
        {"region_name": "ap-south-1", "endpoint_url": "http://moto:5000"},
        {"region_name": "eu-west-1", "endpoint_url": "http://moto:5000"},
    ]
    assert identity.has("in") and not identity.has("us")


@pytest.mark.parametrize(
    ("code", "error"),
    [
        ("UserNotFoundException", idp.UserGone),
        ("NotAuthorizedException", idp.NotAuthorized),
        ("AliasExistsException", idp.AlreadyExists),
        ("CodeMismatchException", idp.InvalidCode),
        ("EnableSoftwareTokenMFAException", idp.InvalidCode),
        ("SoftwareTokenMFANotFoundException", idp.NoSecret),
        ("ExpiredCodeException", idp.CodeExpired),
        ("InvalidParameterException", idp.InvalidInput),
        ("LimitExceededException", idp.TooManyRequests),
        ("InternalErrorException", idp.IdentityUnavailable),
    ],
)
def test_cognitos_errors_are_mapped(code, error):
    client = Recording()
    client.error = ClientError({"Error": {"Code": code, "Message": "m"}}, "GetUser")
    identity, _ = _identity(client)
    with pytest.raises(error, match=code):
        asyncio.run(identity.get_user("in", "t"))


def test_an_unreachable_cognito_is_unavailable():
    client = Recording()
    client.error = EndpointConnectionError(endpoint_url="https://cognito")
    identity, _ = _identity(client)
    with pytest.raises(idp.IdentityUnavailable):
        asyncio.run(identity.get_user("in", "t"))


def test_a_location_without_a_pool_is_unavailable():
    identity, _ = _identity(Recording())
    with pytest.raises(idp.IdentityUnavailable, match="no user pool"):
        asyncio.run(identity.get_user("us", "t"))


def test_find_user_refuses_what_isnt_an_email():
    identity, _ = _identity(Recording())
    with pytest.raises(idp.InvalidInput):
        asyncio.run(identity.find_user("in", 'a"@example.com'))


def test_find_user_without_attributes():
    client = Recording({"list_users": {"Users": [{"Username": "u-1"}]}})
    identity, _ = _identity(client)
    assert asyncio.run(identity.find_user("in", "a@example.com")) == idp.PoolUser("u-1", None)


def test_pool_ids_carry_their_region():
    assert region_of("eu-west-1_AbC123") == "eu-west-1"
    assert region_of("ap-south-1_x") == "ap-south-1"
    for bad in ("nope", "eu-west-1", "eu-west-1_", "eu-west-1_a b"):
        with pytest.raises(ValueError):
            region_of(bad)
    with pytest.raises(ValueError):
        Identity({"in": "nope"})


def test_an_export_reads_the_pool_record_and_parses_the_linked_identity():
    created = datetime(2026, 12, 1, tzinfo=UTC)
    client = Recording(
        {
            "admin_get_user": {
                "Username": "u-1",
                "UserAttributes": [
                    {"Name": "email", "Value": "jane@example.com"},
                    {"Name": "identities", "Value": '[{"providerName": "Google"}]'},
                ],
                "Enabled": True,
                "UserStatus": "CONFIRMED",
                "UserCreateDate": created,
                "UserLastModifiedDate": created,
                "PreferredMfaSetting": "SOFTWARE_TOKEN_MFA",
                "UserMFASettingList": ["SOFTWARE_TOKEN_MFA"],
            }
        }
    )
    identity, _ = _identity(client)
    exported = asyncio.run(identity.export_user("in", "u-1"))
    assert client.calls[0][0] == "admin_get_user"
    assert client.calls[0][1]["Username"] == "u-1"
    assert exported == {
        "username": "u-1",
        "attributes": {"email": "jane@example.com", "identities": [{"providerName": "Google"}]},
        "enabled": True,
        "status": "CONFIRMED",
        "created_at": created,
        "modified_at": created,
        "preferred_mfa": "SOFTWARE_TOKEN_MFA",
        "mfa_methods": ["SOFTWARE_TOKEN_MFA"],
    }


def test_an_export_keeps_an_identities_value_it_cant_parse():
    client = Recording(
        {
            "admin_get_user": {
                "Username": "u-1",
                "UserAttributes": [{"Name": "identities", "Value": "{"}],
            }
        }
    )
    identity, _ = _identity(client)
    exported = asyncio.run(identity.export_user("in", "u-1"))
    assert exported["attributes"] == {"identities": "{"}
    assert exported["mfa_methods"] == [] and exported["enabled"] is None
