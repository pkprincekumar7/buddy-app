"""discover's part of an account export (common/export.py, cognito-auth-plan.md 4.6)."""

import asyncio

import pytest
from discover_testkit import LOCATION, Running, running, service_header

from common.export_testing import assert_exports_only_the_users_own
from discover.app.store import PERSONALITIES


@pytest.mark.live_service
def test_users_gets_the_users_documents(mongo_uri):
    """Only the user's own discover documents, from their zone."""

    async def test(r: Running) -> None:
        await assert_exports_only_the_users_own(
            r.internal, r.runtime.db, service="discover", collections=(PERSONALITIES,), location=LOCATION,
            users_header=service_header("users"), other_header=service_header("grow"),

        )  # fmt: skip

    async def go() -> None:
        async with running(mongo_uri) as r:
            await test(r)

    asyncio.run(go())
