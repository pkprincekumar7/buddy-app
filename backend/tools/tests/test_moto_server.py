"""tools/moto_server.py: Moto's access tokens carry the trigger's claims and pass the services'
check against Moto's own JWKS, as the local stack uses them (cognito-auth-plan.md 6.3)."""

from __future__ import annotations

import asyncio
import json
import socket
import uuid
from collections.abc import Iterator
from typing import Any

import boto3
import jwt
import pytest
from fastapi import HTTPException
from moto.cognitoidp.models import CognitoIdpUserPool
from moto.server import ThreadedMotoServer

from common.cognito import CognitoAuthorizer, CognitoConfig
from tools import moto_server

PASSWORD = "correct horse battery staple"
UID = str(uuid.uuid4())


@pytest.fixture(autouse=True)
def _no_profile(monkeypatch) -> None:
    # The clients below give their own keys; a named profile that isn't on this machine
    # (check.sh sets one) would still be looked up.
    monkeypatch.delenv("AWS_PROFILE", raising=False)


@pytest.fixture(scope="module")
def moto_url() -> Iterator[str]:
    original = CognitoIdpUserPool.create_jwt, CognitoIdpUserPool.sign_out
    moto_server.install()
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    server = ThreadedMotoServer(ip_address="127.0.0.1", port=port, verbose=False)
    server.start()
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.stop()
        CognitoIdpUserPool.create_jwt, CognitoIdpUserPool.sign_out = original  # type: ignore[method-assign]


def _cognito(url: str) -> Any:
    return boto3.client(
        "cognito-idp", endpoint_url=url, region_name="ap-south-1",
        aws_access_key_id="local", aws_secret_access_key="local",
    )  # fmt: skip


def _pool(client: Any, uid: str) -> tuple[str, str, str]:
    """A pool shaped like the local stack's, with one user: (pool id, client id, email)."""
    pool_id = client.create_user_pool(
        PoolName=f"t-{uuid.uuid4().hex[:8]}",
        UsernameAttributes=["email"],
        Policies={"PasswordPolicy": {"MinimumLength": 15, "RequireUppercase": False,
                  "RequireLowercase": False, "RequireNumbers": False, "RequireSymbols": False}},
        Schema=[
            {"Name": "uid", "AttributeDataType": "String", "Mutable": False},
            {"Name": "onboarded", "AttributeDataType": "String", "Mutable": True},
        ],
    )["UserPool"]["Id"]  # fmt: skip
    app = client.create_user_pool_client(
        UserPoolId=pool_id,
        ClientName="local",
        ExplicitAuthFlows=["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
    )["UserPoolClient"]["ClientId"]
    email = f"{uuid.uuid4().hex[:8]}@example.com"
    client.admin_create_user(
        UserPoolId=pool_id, Username=email, MessageAction="SUPPRESS",
        UserAttributes=[{"Name": "email", "Value": email}, {"Name": "custom:uid", "Value": uid}],
    )  # fmt: skip
    client.admin_set_user_password(
        UserPoolId=pool_id, Username=email, Password=PASSWORD, Permanent=True
    )
    return pool_id, app, email


def _sign_in(client: Any, app: str, email: str) -> dict[str, str]:
    return client.initiate_auth(  # type: ignore[no-any-return]
        ClientId=app,
        AuthFlow="USER_PASSWORD_AUTH",
        AuthParameters={"USERNAME": email, "PASSWORD": PASSWORD},
    )["AuthenticationResult"]


def _claims(token: str) -> dict[str, Any]:
    return jwt.decode(token, options={"verify_signature": False})  # type: ignore[no-any-return]


def _authorizer(url: str, pool_id: str, app: str) -> CognitoAuthorizer:
    """The services' check as the local stack configures it (docker-compose.yml)."""
    issuer = f"https://cognito-idp.ap-south-1.amazonaws.com/{pool_id}"
    return CognitoAuthorizer(
        CognitoConfig.from_env(
            {
                "APP_ENV": "local",
                "COGNITO_POOLS": json.dumps({"in": issuer}),
                "COGNITO_CLIENT_IDS": json.dumps([app]),
                "COGNITO_JWKS_URLS": json.dumps({"in": f"{url}/{pool_id}/.well-known/jwks.json"}),
            }
        )
    )


def test_access_tokens_get_the_uid_and_onboarded_claims(moto_url):
    client = _cognito(moto_url)
    pool_id, app, email = _pool(client, UID)
    tokens = _sign_in(client, app, email)
    access = _claims(tokens["AccessToken"])
    assert access["uid"] == UID and "onboarded" not in access
    assert "uid" not in _claims(tokens["IdToken"])  # access tokens only, as the trigger
    # Still Moto's own token: the calls users makes with it work.
    assert client.get_user(AccessToken=tokens["AccessToken"])["Username"]

    client.admin_update_user_attributes(
        UserPoolId=pool_id, Username=email,
        UserAttributes=[{"Name": "custom:onboarded", "Value": "true"}],
    )  # fmt: skip
    refreshed = client.initiate_auth(
        ClientId=app,
        AuthFlow="REFRESH_TOKEN_AUTH",
        AuthParameters={"REFRESH_TOKEN": tokens["RefreshToken"]},
    )["AuthenticationResult"]
    claims = _claims(refreshed["AccessToken"])
    assert (claims["uid"], claims["onboarded"]) == (UID, "true")


def test_the_services_accept_moto_tokens_against_motos_jwks(moto_url):
    client = _cognito(moto_url)
    pool_id, app, email = _pool(client, UID)
    token = _sign_in(client, app, email)["AccessToken"]
    pool, claims = asyncio.run(_authorizer(moto_url, pool_id, app).verify(token))
    assert pool.location == "in" and claims["uid"] == UID
    # Another environment's client is refused, as in Cognito.
    with pytest.raises(HTTPException) as refused:
        asyncio.run(_authorizer(moto_url, pool_id, "another-client").verify(token))
    assert refused.value.status_code == 401


def test_signing_out_everywhere_by_username_ends_the_sessions_signed_in_by_email(moto_url):
    client = _cognito(moto_url)
    pool_id, app, email = _pool(client, UID)
    other_email = f"{uuid.uuid4().hex[:8]}@example.com"
    client.admin_create_user(
        UserPoolId=pool_id, Username=other_email, MessageAction="SUPPRESS",
        UserAttributes=[{"Name": "email", "Value": other_email}],
    )  # fmt: skip
    client.admin_set_user_password(
        UserPoolId=pool_id, Username=other_email, Password=PASSWORD, Permanent=True
    )
    mine, theirs = _sign_in(client, app, email), _sign_in(client, app, other_email)
    # What users stores and calls with: Cognito's username, not the email.
    username = client.admin_get_user(UserPoolId=pool_id, Username=email)["Username"]
    assert username != email
    client.admin_user_global_sign_out(UserPoolId=pool_id, Username=username)

    def refreshes(app_client: str, tokens: dict[str, str]) -> bool:
        try:
            client.initiate_auth(
                ClientId=app_client,
                AuthFlow="REFRESH_TOKEN_AUTH",
                AuthParameters={"REFRESH_TOKEN": tokens["RefreshToken"]},
            )
        except client.exceptions.NotAuthorizedException:
            return False
        return True

    assert not refreshes(app, mine)
    with pytest.raises(client.exceptions.NotAuthorizedException):
        client.get_user(AccessToken=mine["AccessToken"])
    # Only that user's: another user's session in the pool goes on.
    assert refreshes(app, theirs)
    assert client.get_user(AccessToken=theirs["AccessToken"])["Username"]
    # And again, with nothing left to end.
    client.admin_user_global_sign_out(UserPoolId=pool_id, Username=username)


def test_no_uid_claim_without_a_well_formed_custom_uid(moto_url):
    client = _cognito(moto_url)
    _, app, email = _pool(client, "not-a-uuid")
    assert "uid" not in _claims(_sign_in(client, app, email)["AccessToken"])


@pytest.mark.parametrize(
    ("attributes", "claims"),
    [
        ([], {}),
        ([{"Name": "custom:uid", "Value": UID}], {"uid": UID}),
        (
            [{"Name": "custom:uid", "Value": UID}, {"Name": "custom:onboarded", "Value": "true"}],
            {"uid": UID, "onboarded": "true"},
        ),
        (
            [{"Name": "custom:uid", "Value": UID}, {"Name": "custom:onboarded", "Value": "false"}],
            {"uid": UID},
        ),
        ([{"Name": "custom:onboarded", "Value": "true"}], {}),
    ],
)
def test_trigger_claims_follow_pre_token(attributes, claims):
    assert moto_server.trigger_claims(attributes) == claims
