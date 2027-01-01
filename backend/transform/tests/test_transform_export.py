"""transform's part of an account export (common/export.py, cognito-auth-plan.md 4.6)."""

import asyncio

import pytest
from transform_testkit import LOCATION, Running, running, service_header

from common.export_testing import assert_exports_only_the_users_own
from transform.app.quests import KID_QUESTS
from transform.app.store import PLANS


@pytest.mark.live_service
def test_users_gets_the_users_documents(mongo_uri):
    """Only the user's own transform documents, from their zone; a plan's photos come back as links."""

    async def test(r: Running) -> None:
        await assert_exports_only_the_users_own(
            r.internal, r.runtime.db, service="transform", collections=(PLANS, KID_QUESTS), location=LOCATION,
            users_header=service_header("users"), other_header=service_header("release"),
            photos={PLANS: {"photos": {"before": ["p/1.jpg", "p/2.jpg"], "after": []}}},
            photo_keys=["p/1.jpg", "p/2.jpg"],
        )  # fmt: skip

    async def go() -> None:
        async with running(mongo_uri) as r:
            await test(r)

    asyncio.run(go())
