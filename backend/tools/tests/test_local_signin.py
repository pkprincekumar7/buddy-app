"""tools/local_signin.py: the local stack's dev-only sign-in, against Moto's pools with the
trigger's claims (tools/moto_server.py)."""

from __future__ import annotations

import asyncio
import json
import uuid
from collections.abc import Awaitable, Callable, Iterator
from typing import Any

import boto3
import httpx
import jwt
import pytest
from botocore.exceptions import ClientError, EndpointConnectionError
from moto import mock_aws
from moto.cognitoidp.models import CognitoIdpUserPool

from tools import local_signin, moto_server
from tools.local_signin import Settings, create_app

PASSWORD = "correct horse battery staple"
EMAIL = "jane@example.com"
UID = str(uuid.uuid4())
APP = "http://localhost:5173/"


@pytest.fixture
def pool(monkeypatch) -> Iterator[tuple[Any, str, str]]:
    """The `in` pool as scripts/local-aws-setup.py makes it, with a seeded user."""
    for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"):
        monkeypatch.setenv(name, "local")
    monkeypatch.delenv("AWS_PROFILE", raising=False)  # check.sh names one this machine lacks
    monkeypatch.setattr(CognitoIdpUserPool, "create_jwt", CognitoIdpUserPool.create_jwt)
    moto_server.install()
    with mock_aws():
        client = boto3.client("cognito-idp", region_name="ap-south-1")
        pool_id = client.create_user_pool(
            PoolName="superpower-local-in",
            UsernameAttributes=["email"],
            Policies={"PasswordPolicy": {"MinimumLength": 15, "RequireUppercase": False,
                      "RequireLowercase": False, "RequireNumbers": False,
                      "RequireSymbols": False}},
            Schema=[{"Name": "uid", "AttributeDataType": "String", "Mutable": False}],
        )["UserPool"]["Id"]  # fmt: skip
        app_client = client.create_user_pool_client(
            UserPoolId=pool_id,
            ClientName="local",
            ExplicitAuthFlows=["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
        )["UserPoolClient"]["ClientId"]
        client.admin_create_user(
            UserPoolId=pool_id, Username=EMAIL, MessageAction="SUPPRESS",
            UserAttributes=[{"Name": "email", "Value": EMAIL},
                            {"Name": "custom:uid", "Value": UID}],
        )  # fmt: skip
        client.admin_set_user_password(
            UserPoolId=pool_id, Username=EMAIL, Password=PASSWORD, Permanent=True
        )
        yield client, pool_id, app_client


def _settings(pool_id: str, app_client: str) -> Settings:
    return Settings(
        pool_ids={"in": pool_id},
        clients={"in": app_client},
        endpoint_url="http://moto:5000",
        redirect_url=APP,
    )


def _in_process(name: str, **options: Any) -> Any:
    # mock_aws answers AWS's own hosts: drop Moto's container address.
    options.pop("endpoint_url")
    return boto3.client(name, **options)


def run(
    settings: Settings,
    test: Callable[[httpx.AsyncClient], Awaitable[None]],
    factory: Callable[..., Any] = _in_process,
) -> None:
    async def go() -> None:
        app = create_app(settings, client_factory=factory)
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as http:
            await test(http)

    asyncio.run(go())


def _cookies(response: httpx.Response) -> dict[str, str]:
    """Each Set-Cookie header by cookie name."""
    return {h.split("=", 1)[0]: h for h in response.headers.get_list("set-cookie")}


def test_signing_in_answers_moto_tokens_with_the_uid_and_sets_the_cookies(pool):
    _, pool_id, app_client = pool

    async def test(http: httpx.AsyncClient) -> None:
        body = {"location": "in", "email": EMAIL, "password": PASSWORD}
        response = await http.post("/auth/signin", json=body)
        assert response.status_code == 200
        tokens = response.json()
        assert tokens["location"] == "in" and tokens["expires_in"] > 0
        claims = jwt.decode(tokens["access_token"], options={"verify_signature": False})
        assert claims["uid"] == UID and claims["client_id"] == app_client
        cookies = _cookies(response)
        access = cookies[local_signin.ACCESS_COOKIE]
        assert "Path=/;" in access and "HttpOnly" in access and "SameSite=strict" in access
        assert "Secure" not in access  # plain HTTP locally
        refresh = cookies[local_signin.REFRESH_COOKIE]
        assert "Path=/auth/" in refresh and "HttpOnly" in refresh and "SameSite=strict" in refresh
        # The location, as the edge's __Host-loc (5.1): on every path, readable by the app.
        loc = cookies[local_signin.LOCATION_COOKIE]
        assert loc.startswith("loc=in;") and "Path=/;" in loc and "SameSite=lax" in loc
        assert "HttpOnly" not in loc and "Max-Age=31536000" in loc
        assert (local_signin.ACCESS_COOKIE, local_signin.REFRESH_COOKIE) == ("access", "refresh")

    run(_settings(pool_id, app_client), test)


def test_a_user_with_an_authenticator_app_still_signs_in(pool):
    client, pool_id, app_client = pool

    def tokens() -> dict[str, Any]:
        return dict(
            client.initiate_auth(
                ClientId=app_client,
                AuthFlow="USER_PASSWORD_AUTH",
                AuthParameters={"USERNAME": EMAIL, "PASSWORD": PASSWORD},
            )
        )

    access = tokens()["AuthenticationResult"]["AccessToken"]
    client.associate_software_token(AccessToken=access)
    client.verify_software_token(AccessToken=access, UserCode="123456")
    client.admin_set_user_mfa_preference(
        UserPoolId=pool_id,
        Username=EMAIL,
        SoftwareTokenMfaSettings={"Enabled": True, "PreferredMfa": True},
    )
    assert tokens()["ChallengeName"] == "SOFTWARE_TOKEN_MFA"

    async def test(http: httpx.AsyncClient) -> None:
        good = {"location": "in", "email": EMAIL, "password": PASSWORD}
        response = await http.post("/auth/signin", json=good)
        assert response.status_code == 200, response.text
        claims = jwt.decode(response.json()["access_token"], options={"verify_signature": False})
        assert claims["uid"] == UID

    run(_settings(pool_id, app_client), test)


def test_signing_in_is_refused_with_a_code(pool):
    client, pool_id, app_client = pool
    client.admin_create_user(
        UserPoolId=pool_id, Username="invited@example.com", MessageAction="SUPPRESS",
        TemporaryPassword=PASSWORD, UserAttributes=[{"Name": "email", "Value": "invited@example.com"}],
    )  # fmt: skip

    async def test(http: httpx.AsyncClient) -> None:
        async def code(body: Any, status: int, **options: Any) -> str:
            response = await http.post("/auth/signin", json=body, **options)
            assert response.status_code == status, response.text
            return str(response.json()["detail"]["code"])

        good = {"location": "in", "email": EMAIL, "password": PASSWORD}
        assert await code({**good, "password": PASSWORD + "x"}, 401) == "invalid_credentials"
        assert await code({**good, "email": "nobody@example.com"}, 401) == "invalid_credentials"
        assert await code({**good, "location": "eu"}, 422) == "unknown_location"
        assert await code({"location": "in", "email": EMAIL}, 422) == "invalid_body"
        # Invited (still on its temporary password) but never seeded.
        assert await code({**good, "email": "invited@example.com"}, 409) == (
            "password_change_required"
        )
        assert await code([good], 422) == "invalid_body"
        response = await http.post(
            "/auth/signin", content=b"{", headers={"content-type": "application/json"}
        )
        assert response.json()["detail"]["code"] == "invalid_body"
        many = "&".join(f"f{n}=x" for n in range(9))
        response = await http.post(
            "/auth/signin",
            content=many.encode(),
            headers={"content-type": "application/x-www-form-urlencoded"},
        )
        # A form: back to the form with the code, as for any refusal there.
        assert response.status_code == 303
        assert response.headers["location"] == "/auth/signin?error=invalid_body&location="
        big = {"location": "in", "email": EMAIL, "password": "x" * 5000}
        assert await code(big, 413) == "too_large"
        # A locked account (AdminDisableUser) can't sign in.
        client.admin_disable_user(UserPoolId=pool_id, Username=EMAIL)
        assert await code(good, 401) == "invalid_credentials"

    run(_settings(pool_id, app_client), test)


def test_the_form_signs_in_and_goes_back_to_the_app(pool):
    _, pool_id, app_client = pool

    async def test(http: httpx.AsyncClient) -> None:
        page = await http.get("/auth/signin", params={"error": "<b>invalid_credentials</b>"})
        assert page.status_code == 200
        assert '<option value="in">in</option>' in page.text
        assert "&lt;b&gt;invalid_credentials" in page.text and "<b>invalid" not in page.text
        # The location the web app chose comes preselected; an unknown one selects nothing.
        chosen = await http.get("/auth/signin", params={"location": "in"})
        assert '<option value="in" selected>in</option>' in chosen.text
        unknown = await http.get("/auth/signin", params={"location": "<x>"})
        assert " selected" not in unknown.text and "<x>" not in unknown.text

        form = {"location": "in", "email": EMAIL, "password": PASSWORD}
        response = await http.post("/auth/signin", data=form)
        assert response.status_code == 303 and response.headers["location"] == APP
        assert local_signin.ACCESS_COOKIE in _cookies(response)

        response = await http.post("/auth/signin", data={**form, "password": "wrong"})
        assert response.status_code == 303
        # Back to the form with the code, the chosen location still selected.
        assert response.headers["location"] == "/auth/signin?error=invalid_credentials&location=in"
        assert not _cookies(response)

        # Back to the app that sent it there: a loopback origin on any port or name...
        for origin, back in (
            ("http://127.0.0.1:5199", "http://127.0.0.1:5199/"),
            ("http://localhost:4173", "http://localhost:4173/"),
            # ...but not the gateway itself (it serves no app), nor anywhere else.
            ("http://localhost:8088", APP),
            ("https://localhost:5199", APP),
            ("http://evil.example:5199", APP),
            ("http://localhost", APP),
            ("http://localhost:99999", APP),
            ("null", APP),
        ):
            response = await http.post("/auth/signin", data=form, headers={"origin": origin})
            assert response.headers["location"] == back, origin

    run(_settings(pool_id, app_client), test)


def test_refreshing_with_the_cookie_or_the_body(pool):
    client, pool_id, app_client = pool

    async def test(http: httpx.AsyncClient) -> None:
        body = {"location": "in", "email": EMAIL, "password": PASSWORD}
        signed_in = (await http.post("/auth/signin", json=body)).json()
        assert http.cookies.get(local_signin.REFRESH_COOKIE) == signed_in["refresh_token"]
        by_cookie = await http.post("/auth/refresh")
        assert by_cookie.status_code == 200 and by_cookie.json()["access_token"]
        assert local_signin.ACCESS_COOKIE in _cookies(by_cookie)

        http.cookies.clear()
        none = await http.post("/auth/refresh", json={})
        assert none.status_code == 401 and none.json()["detail"]["code"] == "not_signed_in"
        # A refresh token without the location cookie is signed out too, as at the edge.
        no_location = await http.post(
            "/auth/refresh", json={"refresh_token": signed_in["refresh_token"]}
        )
        assert no_location.status_code == 401
        assert no_location.json()["detail"]["code"] == "not_signed_in"
        by_body = await http.post(
            "/auth/refresh",
            json={"location": "in", "refresh_token": signed_in["refresh_token"]},
        )
        assert by_body.status_code == 200
        # Signed out everywhere (AdminUserGlobalSignOut): the refresh token is revoked.
        client.admin_user_global_sign_out(UserPoolId=pool_id, Username=EMAIL)
        revoked = await http.post(
            "/auth/refresh",
            json={"location": "in", "refresh_token": signed_in["refresh_token"]},
        )
        assert revoked.status_code == 401

    run(_settings(pool_id, app_client), test)


def test_signing_out_clears_the_cookies(pool):
    _, pool_id, app_client = pool

    async def test(http: httpx.AsyncClient) -> None:
        response = await http.post("/auth/signout")
        assert response.status_code == 204
        cookies = _cookies(response)
        # The remembered location stays, as at the edge.
        assert set(cookies) == {local_signin.ACCESS_COOKIE, local_signin.REFRESH_COOKIE}
        assert all("Max-Age=0" in header for header in cookies.values())
        # The web app's sign-out is a form: back to the app, as the edge's redirect is.
        # (an empty form, as the browser sends it)
        form = await http.post(
            "/auth/signout",
            content=b"",
            headers={"content-type": "application/x-www-form-urlencoded"},
        )
        assert form.status_code == 303 and form.headers["location"] == APP
        from_app = await http.post(
            "/auth/signout",
            content=b"",
            headers={
                "content-type": "application/x-www-form-urlencoded",
                "origin": "http://127.0.0.1:5199",
            },
        )
        assert from_app.headers["location"] == "http://127.0.0.1:5199/"
        assert set(_cookies(form)) == {local_signin.ACCESS_COOKIE, local_signin.REFRESH_COOKIE}
        assert (await http.get("/health")).json() == {"status": "ok"}

    run(_settings(pool_id, app_client), test)


def test_the_passkey_page_says_the_local_stack_has_none(pool):
    _, pool_id, app_client = pool

    async def test(http: httpx.AsyncClient) -> None:
        response = await http.get("/auth/passkey")
        assert response.status_code == 200
        assert "managed login" in response.text
        assert f'href="{APP}AccountSettings"' in response.text

    run(_settings(pool_id, app_client), test)


class _Broken:
    def __init__(self, error: Exception) -> None:
        self.error = error

    def initiate_auth(self, **_: Any) -> Any:
        raise self.error


@pytest.mark.parametrize(
    "error",
    [
        ClientError({"Error": {"Code": "InternalErrorException"}}, "InitiateAuth"),
        EndpointConnectionError(endpoint_url="http://moto:5000"),
    ],
)
def test_moto_not_answering_is_a_503(error):
    made: list[dict[str, Any]] = []

    def factory(name: str, **options: Any) -> _Broken:
        made.append({"name": name, **options})
        return _Broken(error)

    async def test(http: httpx.AsyncClient) -> None:
        body = {"location": "in", "email": EMAIL, "password": PASSWORD}
        for _ in range(2):
            response = await http.post("/auth/signin", json=body)
            assert response.status_code == 503
            assert response.json()["detail"]["code"] == "identity_unavailable"

    run(_settings("ap-south-1_abc", "client"), test, factory)
    # One client per region, at Moto's address.
    assert made == [
        {"name": "cognito-idp", "region_name": "ap-south-1", "endpoint_url": "http://moto:5000"}
    ]


def test_settings_only_for_the_local_stack():
    good = {
        "APP_ENV": "local",
        "AWS_ENDPOINT_URL": "http://moto:5000",
        "USER_POOL_IDS": json.dumps({"in": "ap-south-1_abc"}),
        "LOCAL_SIGNIN_CLIENTS": json.dumps({"in": "client"}),
    }
    settings = Settings.from_env(good)
    assert settings.clients == {"in": "client"} and settings.redirect_url == APP
    assert settings.gateway_port == 8088
    assert Settings.from_env({**good, "LOCAL_SIGNIN_GATEWAY_PORT": "9000"}).gateway_port == 9000
    for wrong, message in (
        ({"APP_ENV": "dev"}, "local stack only"),
        ({"AWS_ENDPOINT_URL": ""}, "needs Moto"),
        ({"LOCAL_SIGNIN_CLIENTS": json.dumps({"eu": "client"})}, "same locations"),
        ({"USER_POOL_IDS": ""}, "same locations"),
    ):
        with pytest.raises(SystemExit, match=message):
            Settings.from_env({**good, **wrong})
