"""Tests for pre_signup.py, one per row of docs/cognito-auth-plan.md 4.11, with no AWS access.

    python3 modules/cognito/functions/test_pre_signup.py
"""

import sys
import types
import unittest
from pathlib import Path

# boto3 isn't needed: every test gives the function a fake Cognito client.
_boto3 = types.ModuleType("boto3")
_boto3.client = lambda name: None  # type: ignore[attr-defined]
sys.modules.setdefault("boto3", _boto3)
sys.path.insert(0, str(Path(__file__).resolve().parent))

import pre_signup  # noqa: E402

POOL = "ap-south-1_Example"
EMAIL = "priya@example.com"


class FakeCognito:
    """ListUsers answers from `users`; every call is recorded."""

    def __init__(self, users=()):
        self.users = list(users)
        self.calls = []

    def list_users(self, **kwargs):
        self.calls.append(("list_users", kwargs))
        return {"Users": self.users}

    def admin_link_provider_for_user(self, **kwargs):
        self.calls.append(("admin_link_provider_for_user", kwargs))
        return {}


def user(username="8a7b-native", status="CONFIRMED", verified="true"):
    return {
        "Username": username,
        "UserStatus": status,
        "Attributes": [{"Name": "email", "Value": EMAIL}, {"Name": "email_verified", "Value": verified}],
    }


def event(source, user_name="google_1234567890", **attributes):
    return {
        "version": "1",
        "triggerSource": source,
        "userPoolId": POOL,
        "userName": user_name,
        "request": {"userAttributes": attributes},
        "response": {"autoConfirmUser": False, "autoVerifyEmail": False, "autoVerifyPhone": False},
    }


def google(**attributes):
    attributes.setdefault("email", EMAIL)
    attributes.setdefault("email_verified", "true")
    return event("PreSignUp_ExternalProvider", **attributes)


class PreSignUpTest(unittest.TestCase):
    def use(self, fake):
        pre_signup._client = fake
        self.addCleanup(setattr, pre_signup, "_client", None)
        return fake

    def assertRefused(self, e, message):
        with self.assertRaises(pre_signup.Refused) as ctx:
            pre_signup.lambda_handler(e, None)
        self.assertEqual(str(ctx.exception), message)

    # PreSignUp_ExternalProvider, an invited and verified account: linked.
    def test_google_links_to_the_invited_verified_account(self):
        fake = self.use(FakeCognito([user()]))
        e = google()
        self.assertIs(pre_signup.lambda_handler(e, None), e)
        self.assertEqual(
            fake.calls[-1],
            (
                "admin_link_provider_for_user",
                {
                    "UserPoolId": POOL,
                    "DestinationUser": {"ProviderName": "Cognito", "ProviderAttributeValue": "8a7b-native"},
                    "SourceUser": {
                        "ProviderName": "Google",
                        "ProviderAttributeName": "Cognito_Subject",
                        "ProviderAttributeValue": "1234567890",
                    },
                },
            ),
        )

    def test_an_invited_user_still_on_the_temporary_password_is_linked(self):
        fake = self.use(FakeCognito([user(status="FORCE_CHANGE_PASSWORD")]))
        pre_signup.lambda_handler(google(), None)
        self.assertEqual(fake.calls[-1][0], "admin_link_provider_for_user")

    def test_looks_the_email_up_in_the_same_pool_only(self):
        fake = self.use(FakeCognito([user()]))
        pre_signup.lambda_handler(google(), None)
        self.assertEqual(fake.calls[0], ("list_users", {"UserPoolId": POOL, "Filter": f'email = "{EMAIL}"', "Limit": 10}))

    def test_the_filter_escapes_quotes_and_backslashes(self):
        fake = self.use(FakeCognito([]))
        with self.assertRaises(pre_signup.Refused):
            pre_signup.lambda_handler(google(email='a"b\\c@example.com'), None)
        self.assertEqual(fake.calls[0][1]["Filter"], 'email = "a\\"b\\\\c@example.com"')

    # PreSignUp_ExternalProvider, the account exists but isn't verified: refused.
    def test_google_refused_for_an_unverified_account(self):
        fake = self.use(FakeCognito([user(verified="false")]))
        self.assertRefused(google(), pre_signup.MSG_FINISH_SIGNUP)
        self.assertNotIn("admin_link_provider_for_user", [c[0] for c in fake.calls])

    # PreSignUp_ExternalProvider, no account: refused (invite-only).
    def test_google_refused_without_an_invitation(self):
        self.use(FakeCognito([]))
        self.assertRefused(google(), pre_signup.MSG_NOT_INVITED)

    def test_an_existing_google_user_is_not_an_invitation(self):
        self.use(FakeCognito([user(username="google_999", status="EXTERNAL_PROVIDER")]))
        self.assertRefused(google(), pre_signup.MSG_NOT_INVITED)

    # PreSignUp_ExternalProvider, Google hasn't verified the email: refused, no lookup.
    def test_google_refused_when_google_has_not_verified_the_email(self):
        for verified in ("false", None):
            with self.subTest(verified=verified):
                fake = self.use(FakeCognito([user()]))
                attributes = {"email": EMAIL}
                if verified is not None:
                    attributes["email_verified"] = verified
                self.assertRefused(event("PreSignUp_ExternalProvider", **attributes), pre_signup.MSG_NOT_VERIFIED_BY_PROVIDER)
                self.assertEqual(fake.calls, [])

    def test_an_unknown_provider_is_refused(self):
        for name in ("facebook_123", "google_", "nounderscore"):
            with self.subTest(name=name):
                self.use(FakeCognito([user()]))
                self.assertRefused(event("PreSignUp_ExternalProvider", user_name=name, email=EMAIL, email_verified="true"), pre_signup.MSG_REFUSED)

    def test_several_accounts_with_one_email_are_refused(self):
        fake = self.use(FakeCognito([user("a"), user("b")]))
        self.assertRefused(google(), pre_signup.MSG_REFUSED)
        self.assertNotIn("admin_link_provider_for_user", [c[0] for c in fake.calls])

    # PreSignUp_SignUp, the email signs in with Google: refused.
    def test_sign_up_refused_for_an_email_that_signs_in_with_google(self):
        self.use(FakeCognito([user(username="google_1", status="EXTERNAL_PROVIDER")]))
        self.assertRefused(event("PreSignUp_SignUp", user_name="x", email=EMAIL), pre_signup.MSG_SIGNS_IN_WITH_GOOGLE)

    def test_sign_up_otherwise_allowed(self):
        self.use(FakeCognito([]))
        e = event("PreSignUp_SignUp", user_name="x", email=EMAIL)
        self.assertIs(pre_signup.lambda_handler(e, None), e)

    # PreSignUp_AdminCreateUser, an invitation: allowed with no lookup.
    def test_an_invitation_is_allowed(self):
        fake = self.use(FakeCognito([user()]))
        e = event("PreSignUp_AdminCreateUser", user_name="x", email=EMAIL)
        self.assertIs(pre_signup.lambda_handler(e, None), e)
        self.assertEqual(fake.calls, [])

    def test_an_unexpected_trigger_source_is_refused(self):
        self.use(FakeCognito([]))
        self.assertRefused(event("PreSignUp_Other", user_name="x"), pre_signup.MSG_REFUSED)

    def test_logs_never_hold_the_email(self):
        self.use(FakeCognito([user()]))
        with self.assertLogs(level="INFO") as logs:
            pre_signup.lambda_handler(google(), None)
        self.assertNotIn(EMAIL, "\n".join(logs.output))
        self.assertIn(POOL, "\n".join(logs.output))


if __name__ == "__main__":
    unittest.main()
