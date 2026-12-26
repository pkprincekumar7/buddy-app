"""common.cache_control: every response is `no-store` unless its route says otherwise."""

import asyncio
from typing import Any

import httpx
from fastapi import FastAPI, Response
from starlette.types import Message

from common.body_limit import BodyLimitMiddleware
from common.cache_control import NoStoreMiddleware

api = FastAPI()


@api.get("/data")
async def data() -> dict[str, str]:
    return {"name": "a child's name"}


@api.get("/own")
async def own(response: Response) -> dict[str, bool]:
    response.headers["Cache-Control"] = "private, max-age=60"
    return {"ok": True}


@api.get("/boom")
async def boom() -> None:
    raise RuntimeError("unhandled")


def _get(app: Any, path: str, method: str = "GET", content: bytes = b"") -> httpx.Response:
    async def go() -> httpx.Response:
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://t") as http:
            return await http.request(method, path, content=content)

    return asyncio.run(go())


def test_a_response_is_no_store():
    response = _get(NoStoreMiddleware(api), "/data")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"


def test_a_routes_own_cache_control_is_kept():
    response = _get(NoStoreMiddleware(api), "/own")
    assert response.headers.get_list("cache-control") == ["private, max-age=60"]


def test_an_error_is_no_store():
    assert _get(NoStoreMiddleware(api), "/missing").headers["cache-control"] == "no-store"
    unhandled = _get(NoStoreMiddleware(api), "/boom")
    assert unhandled.status_code == 500
    assert unhandled.headers["cache-control"] == "no-store"


def test_the_body_caps_413_is_no_store():
    capped = NoStoreMiddleware(BodyLimitMiddleware(api, 10))
    response = _get(capped, "/data", method="POST", content=b"x" * 100)
    assert response.status_code == 413
    assert response.headers["cache-control"] == "no-store"


def test_a_non_http_scope_passes_through():
    seen: list[str] = []

    async def lifespan_app(scope, receive, send):
        seen.append(scope["type"])

    async def receive() -> Message:  # pragma: no cover - never called
        return {}

    async def send(message: Message) -> None:  # pragma: no cover - never called
        pass

    asyncio.run(NoStoreMiddleware(lifespan_app)({"type": "lifespan"}, receive, send))
    assert seen == ["lifespan"]
