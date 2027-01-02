"""The local stack's dev-only sign-in (docs/cognito-auth-plan.md 6.3, mode 1).

    python /tools/local_signin.py      (docker-compose.yml's `local-signin`, in users' image)

Deployed, the web app signs in at the edge token handler's `/auth/*` paths (5.1), through
managed login. Moto has no managed login, so locally the gateway sends `/auth/*` here instead
(scripts/sync-gateway.mjs; never in shared/service-routes.json, so never on an ALB):

| Path | What it does |
|---|---|
| `GET /auth/signin` | A plain sign-in form: location, email, password |
| `POST /auth/signin` | InitiateAuth (USER_PASSWORD_AUTH) on the location's Moto pool with its `local` client, answering an authenticator app's challenge itself (Moto checks no TOTP code); sets the access and refresh cookies, then redirects to the app (a form) or answers the tokens (JSON, for the e2e scripts) |
| `POST /auth/refresh` | REFRESH_TOKEN_AUTH with the refresh cookie (or the JSON body's token); sets the new access cookie |
| `POST /auth/signout` | Clears the cookies |
| `GET /auth/passkey` | A page saying passkeys need managed login, which the local stack hasn't (the edge redirects to managed login's add-a-passkey page) |

The tokens are Moto's own, with the `uid` and `onboarded` claims backend/tools/moto_server.py
adds as the Pre token generation trigger would, so every service checks them as it checks
Cognito's (against Moto's JWKS, trusted only with APP_ENV=local). Users come from
`python -m users.seed`. It refuses to start unless APP_ENV=local and AWS_ENDPOINT_URL is set
(Moto): it signs in with a password, which no deployed pool's client allows.

Cookies are the local names from common/cookies.py, with the deployed token handler's
attributes (docs/cognito-auth-plan.md 5.1) but without `Secure` (plain HTTP): the access
token on `Path=/` and the refresh token on `Path=/auth/`, both `HttpOnly; SameSite=Strict`;
the location on `Path=/`, readable by the app, `SameSite=Lax`. Emails and passwords are never logged.
"""

from __future__ import annotations

import asyncio
import html
import json
import logging
import os
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qs, quote, urlsplit

import boto3
from botocore.exceptions import BotoCoreError, ClientError
from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response

from common.cookies import location_cookie_name, session_cookie_names

ACCESS_COOKIE, REFRESH_COOKIE = session_cookie_names("local")
LOCATION_COOKIE = location_cookie_name("local")
LOCATION_MAX_AGE = 365 * 24 * 3600  # 5.1
REFRESH_PATH = "/auth/"
REFRESH_MAX_AGE = 30 * 24 * 3600  # the app clients' refresh token lifetime (6.1)
MAX_BODY = 4096

_logger = logging.getLogger("local_signin")


@dataclass(frozen=True)
class Settings:
    pool_ids: dict[str, str]  # location → pool id (USER_POOL_IDS)
    clients: dict[str, str]  # location → the `local` app client (LOCAL_SIGNIN_CLIENTS)
    endpoint_url: str
    redirect_url: str
    gateway_port: int = 8088  # the form opened on the gateway itself goes to redirect_url

    @classmethod
    def from_env(cls, environ: Mapping[str, str]) -> Settings:
        if environ.get("APP_ENV") != "local":
            raise SystemExit("local_signin: for the local stack only (APP_ENV=local)")
        endpoint = environ.get("AWS_ENDPOINT_URL", "")
        if not endpoint:
            raise SystemExit("local_signin: needs Moto (AWS_ENDPOINT_URL)")
        pool_ids = json.loads(environ.get("USER_POOL_IDS") or "{}")
        clients = json.loads(environ.get("LOCAL_SIGNIN_CLIENTS") or "{}")
        if not pool_ids or set(pool_ids) != set(clients):
            raise SystemExit(
                "local_signin: USER_POOL_IDS and LOCAL_SIGNIN_CLIENTS must name the same "
                "locations (scripts/local-aws-setup.py writes both)"
            )
        return cls(
            pool_ids=pool_ids,
            clients=clients,
            endpoint_url=endpoint,
            redirect_url=environ.get("LOCAL_SIGNIN_REDIRECT_URL", "http://localhost:5173/"),
            gateway_port=int(environ.get("LOCAL_SIGNIN_GATEWAY_PORT") or 8088),
        )


class SignInRefused(Exception):
    def __init__(self, status: int, code: str, msg: str) -> None:
        super().__init__(code)
        self.status, self.code, self.msg = status, code, msg


def _region(pool_id: str) -> str:
    return pool_id.split("_", 1)[0]


def create_app(settings: Settings, *, client_factory: Callable[..., Any] = boto3.client) -> FastAPI:
    app = FastAPI(title="local sign-in", docs_url=None, redoc_url=None, openapi_url=None)
    clients: dict[str, Any] = {}

    def cognito(location: str) -> Any:
        region = _region(settings.pool_ids[location])
        if region not in clients:
            clients[region] = client_factory(
                "cognito-idp", region_name=region, endpoint_url=settings.endpoint_url
            )
        return clients[region]

    async def initiate(location: str, flow: str, parameters: dict[str, str]) -> dict[str, Any]:
        if location not in settings.clients:
            raise SignInRefused(422, "unknown_location", "No user pool for that location")
        client = cognito(location)
        try:
            answer = await asyncio.to_thread(
                client.initiate_auth,
                ClientId=settings.clients[location],
                AuthFlow=flow,
                AuthParameters=parameters,
            )
            if answer.get("ChallengeName") == "SOFTWARE_TOKEN_MFA":
                # A user who added an authenticator app in Account settings: this form has
                # no field for its code, and Moto takes any code, so answer it here.
                answer = await asyncio.to_thread(
                    client.respond_to_auth_challenge,
                    ClientId=settings.clients[location],
                    ChallengeName="SOFTWARE_TOKEN_MFA",
                    Session=answer["Session"],
                    ChallengeResponses={
                        "USERNAME": parameters["USERNAME"],
                        "SOFTWARE_TOKEN_MFA_CODE": "000000",
                    },
                )
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            if code in ("NotAuthorizedException", "UserNotFoundException"):
                raise SignInRefused(401, "invalid_credentials", "Wrong email or password") from None
            _logger.warning("moto refused a sign-in", extra={"error_type": code})
            raise SignInRefused(503, "identity_unavailable", "Moto didn't answer") from None
        except BotoCoreError:
            raise SignInRefused(503, "identity_unavailable", "Moto didn't answer") from None
        if "AuthenticationResult" not in answer:
            # NEW_PASSWORD_REQUIRED: invited with users.invite, not seeded with users.seed.
            raise SignInRefused(
                409, "password_change_required", "Seed this user with python -m users.seed"
            )
        return dict(answer["AuthenticationResult"])

    async def body(request: Request) -> tuple[dict[str, str], bool]:
        """The fields, and whether they came as a form (a browser) rather than JSON."""
        raw = await request.body()
        if len(raw) > MAX_BODY:
            raise SignInRefused(413, "too_large", "Request too large")
        if request.headers.get("content-type", "").startswith("application/json"):
            try:
                data = json.loads(raw or b"{}")
            except ValueError:
                raise SignInRefused(422, "invalid_body", "Not JSON") from None
            if not isinstance(data, dict):
                raise SignInRefused(422, "invalid_body", "Not a JSON object")
            return {k: v for k, v in data.items() if isinstance(v, str)}, False
        try:
            fields = parse_qs(raw.decode(errors="replace"), max_num_fields=8)
        except ValueError:  # more fields than a sign-in form has
            raise SignInRefused(422, "invalid_body", "Too many fields") from None
        return {k: v[0] for k, v in fields.items()}, True

    def refused(exc: SignInRefused) -> JSONResponse:
        return JSONResponse({"detail": {"code": exc.code, "msg": exc.msg}}, exc.status)

    def back_to_app(request: Request) -> str:
        """Where a browser goes after signing in or out: the app that sent it here (its
        `Origin`, the Vite server or the Compose frontend on whatever port or loopback name),
        when that is a local one; otherwise, as when the form was opened on the gateway
        itself, LOCAL_SIGNIN_REDIRECT_URL. Only a loopback http origin is followed, so this
        never redirects off the machine."""
        origin = request.headers.get("origin", "")
        try:
            parts = urlsplit(origin)
            port = parts.port
        except ValueError:
            return settings.redirect_url
        if (
            parts.scheme == "http"
            and parts.hostname in ("localhost", "127.0.0.1")
            and port is not None
            and port != settings.gateway_port
            and not parts.path
        ):
            return f"http://{parts.hostname}:{port}/"
        return settings.redirect_url

    def set_access(response: Response, tokens: dict[str, Any]) -> None:
        response.set_cookie(
            ACCESS_COOKIE, tokens["AccessToken"], max_age=int(tokens["ExpiresIn"]),
            path="/", httponly=True, samesite="strict",
        )  # fmt: skip

    @app.get("/auth/signin", response_class=HTMLResponse)
    async def form(error: str = "", location: str = "") -> HTMLResponse:
        # `location` is the one the web app's country picker chose (frontend/src/lib/signIn.ts),
        # as the edge's /auth/signin takes it: it comes preselected.
        options = "".join(
            f'<option value="{html.escape(loc)}"{" selected" if loc == location else ""}>'
            f"{html.escape(loc)}</option>"
            for loc in sorted(settings.clients)
        )
        notice = f"<p><strong>{html.escape(error[:100])}</strong></p>" if error else ""
        return HTMLResponse(
            "<!doctype html><html lang=en><head><meta charset=utf-8>"
            "<title>Superpower local sign-in</title></head><body>"
            "<h1>Local sign-in</h1><p>Local stack only: users from "
            "<code>python -m users.seed</code>.</p>"
            f'{notice}<form method="post" action="/auth/signin">'
            f'<label>Location <select name="location">{options}</select></label><br>'
            '<label>Email <input name="email" type="email" autocomplete="username" '
            "required></label><br>"
            '<label>Password <input name="password" type="password" '
            'autocomplete="current-password" required></label><br>'
            "<button>Sign in</button></form></body></html>"
        )

    @app.post("/auth/signin", response_model=None)
    async def signin(request: Request) -> Response:
        browser = request.headers.get("content-type", "").startswith(
            "application/x-www-form-urlencoded"
        )
        location = ""
        try:
            fields, _ = await body(request)
            location = fields.get("location", "")
            email, password = fields.get("email", ""), fields.get("password", "")
            if not email or not password:
                raise SignInRefused(422, "invalid_body", "Give an email and a password")
            tokens = await initiate(
                location, "USER_PASSWORD_AUTH", {"USERNAME": email, "PASSWORD": password}
            )
        except SignInRefused as exc:
            if browser:
                back = f"/auth/signin?error={exc.code}&location={quote(location, safe='')}"
                return RedirectResponse(back, status_code=303)
            return refused(exc)
        response: Response = (
            RedirectResponse(back_to_app(request), status_code=303)
            if browser
            else JSONResponse(
                {
                    "access_token": tokens["AccessToken"],
                    "refresh_token": tokens["RefreshToken"],
                    "expires_in": tokens["ExpiresIn"],
                    "location": location,
                }
            )
        )
        set_access(response, tokens)
        response.set_cookie(
            REFRESH_COOKIE, tokens["RefreshToken"], max_age=REFRESH_MAX_AGE, path=REFRESH_PATH,
            httponly=True, samesite="strict",
        )  # fmt: skip
        response.set_cookie(
            LOCATION_COOKIE, location, max_age=LOCATION_MAX_AGE, path="/", samesite="lax"
        )
        return response

    @app.post("/auth/refresh", response_model=None)
    async def refresh(request: Request) -> Response:
        try:
            fields, _ = await body(request)
            token = fields.get("refresh_token") or request.cookies.get(REFRESH_COOKIE, "")
            location = fields.get("location") or request.cookies.get(LOCATION_COOKIE, "")
            # No cookie for either is the edge's 401 not_signed_in (5.1), which the web app
            # treats as signed out (frontend/src/api/client.ts).
            if not token or not location:
                raise SignInRefused(401, "not_signed_in", "No refresh token or location")
            tokens = await initiate(location, "REFRESH_TOKEN_AUTH", {"REFRESH_TOKEN": token})
        except SignInRefused as exc:
            return refused(exc)
        response = JSONResponse(
            {"access_token": tokens["AccessToken"], "expires_in": tokens["ExpiresIn"]}
        )
        set_access(response, tokens)
        return response

    @app.post("/auth/signout", status_code=204, response_model=None)
    async def signout(request: Request) -> Response:
        # A browser's form (the web app's sign-out, frontend/src/lib/signIn.ts) goes back to
        # the app, as the edge's 303 to managed login's logout does; a script gets a 204.
        browser = request.headers.get("content-type", "").startswith(
            "application/x-www-form-urlencoded"
        )
        response: Response = (
            RedirectResponse(back_to_app(request), status_code=303)
            if browser
            else Response(status_code=204)
        )
        response.delete_cookie(ACCESS_COOKIE, path="/")
        response.delete_cookie(REFRESH_COOKIE, path=REFRESH_PATH)
        return response

    @app.get("/auth/passkey", response_class=HTMLResponse)
    async def passkey(request: Request) -> HTMLResponse:
        # The settings' "Add a passkey" link: deployed, the edge sends the browser to managed
        # login's own page; Moto has none, so this says so and links back.
        back = html.escape(back_to_app(request) + "AccountSettings", quote=True)
        return HTMLResponse(
            "<!doctype html><html lang=en><head><meta charset=utf-8>"
            "<title>Superpower local sign-in</title></head><body>"
            "<h1>Passkeys</h1><p>Local stack only: passkeys are added on managed login, "
            "which the local stack doesn't have. Try it in dev.</p>"
            f'<p><a href="{back}">Back to account settings</a></p></body></html>'
        )

    @app.get("/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    return app


def main() -> None:  # pragma: no cover - the container's entrypoint
    import uvicorn

    logging.basicConfig(level=logging.INFO)
    # Inside its container, reached only through the compose network's gateway.
    uvicorn.run(
        create_app(Settings.from_env(os.environ)),
        host="0.0.0.0",  # noqa: S104  # nosec B104
        port=8000,
    )


if __name__ == "__main__":  # pragma: no cover
    main()
