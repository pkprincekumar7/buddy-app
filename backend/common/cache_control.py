"""`Cache-Control: no-store` on every response a service sends.

API responses carry personal data: a child's profile, a parent's account, a generated
plan. CloudFront doesn't cache `/api/*` (its cache policy is disabled there), but without a
header nothing tells a browser, or a proxy between it and CloudFront, not to keep a copy.
So every response gets `no-store` unless the route set its own `Cache-Control`.

common.serve puts this outside everything else on both of a service's apps, so it also
covers the responses the app itself doesn't build: Starlette's generic 500 for an
unhandled error, and the 413 from common.body_limit.
"""

from __future__ import annotations

from starlette.types import ASGIApp, Message, Receive, Scope, Send

NO_STORE = b"no-store"


class NoStoreMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_no_store(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                if not any(name.lower() == b"cache-control" for name, _ in headers):
                    headers.append((b"cache-control", NO_STORE))
                    message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_no_store)
