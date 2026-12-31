"""children's part of an account export (common/export.py, cognito-auth-plan.md 4.6)."""

import asyncio

import pytest
from children_testkit import LOCATION, Running, running, service_header

from children.app.intros import CHILD_INTROS
from children.app.kids import KID_ACTIVITY
from children.app.reports import AI_REPORTS
from children.app.store import CHILDREN
from children.app.withdrawals import CONSENT_WITHDRAWALS
from common.export_testing import assert_exports_only_the_users_own


@pytest.mark.live_service
def test_users_gets_the_users_documents(mongo_uri):
    """Only the user's own children documents, from their zone; a child's avatar comes back as a link."""

    async def test(r: Running) -> None:
        await assert_exports_only_the_users_own(
            r.internal, r.runtime.db, service="children", collections=(CHILDREN, KID_ACTIVITY, CHILD_INTROS, AI_REPORTS, CONSENT_WITHDRAWALS), location=LOCATION,
            users_header=service_header("users"), other_header=service_header("onboarding"),
            photos={CHILDREN: {"avatar_key": "avatars/one.jpg"}}, photo_keys=["avatars/one.jpg"],
        )  # fmt: skip

    async def go() -> None:
        async with running(mongo_uri) as r:
            await test(r)

    asyncio.run(go())
