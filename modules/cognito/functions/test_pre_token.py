"""Tests for pre_token.py, with no AWS access (standard library only).

    python3 modules/cognito/functions/test_pre_token.py
"""

import copy
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import pre_token  # noqa: E402

UID = "0f8fad5b-d9cb-469f-a165-70867728950e"


def event(attributes, response=None, source="TokenGeneration_Authentication"):
    """A v2 Pre token generation event, as Cognito sends it."""
    return {
        "version": "2",
        "triggerSource": source,
        "userPoolId": "ap-south-1_Example",
        "userName": "8a7b",
        "request": {"userAttributes": attributes, "scopes": ["openid", "email"]},
        "response": response if response is not None else {"claimsAndScopeOverrideDetails": None},
    }


def access_claims(result):
    return result["response"]["claimsAndScopeOverrideDetails"]["accessTokenGeneration"]["claimsToAddOrOverride"]


class PreTokenTest(unittest.TestCase):
    def test_adds_the_uid_claim_to_the_access_token(self):
        result = pre_token.lambda_handler(event({"custom:uid": UID, "email": "a@example.com"}), None)
        self.assertEqual(access_claims(result), {"uid": UID})

    def test_adds_it_on_refresh_too(self):
        result = pre_token.lambda_handler(event({"custom:uid": UID}, source="TokenGeneration_RefreshTokens"), None)
        self.assertEqual(access_claims(result), {"uid": UID})

    def test_only_the_access_token_gets_it(self):
        result = pre_token.lambda_handler(event({"custom:uid": UID}), None)
        details = result["response"]["claimsAndScopeOverrideDetails"]
        self.assertNotIn("idTokenGeneration", details)

    def test_keeps_other_claims_already_in_the_response(self):
        response = {
            "claimsAndScopeOverrideDetails": {
                "accessTokenGeneration": {"claimsToAddOrOverride": {"other": "x"}, "scopesToAdd": ["s"]},
                "idTokenGeneration": {"claimsToAddOrOverride": {"y": "z"}},
            }
        }
        result = pre_token.lambda_handler(event({"custom:uid": UID}, response), None)
        details = result["response"]["claimsAndScopeOverrideDetails"]
        self.assertEqual(details["accessTokenGeneration"]["claimsToAddOrOverride"], {"other": "x", "uid": UID})
        self.assertEqual(details["accessTokenGeneration"]["scopesToAdd"], ["s"])
        self.assertEqual(details["idTokenGeneration"], {"claimsToAddOrOverride": {"y": "z"}})

    def test_overrides_a_uid_claim_from_anywhere_else(self):
        response = {"claimsAndScopeOverrideDetails": {"accessTokenGeneration": {"claimsToAddOrOverride": {"uid": "x"}}}}
        result = pre_token.lambda_handler(event({"custom:uid": UID}, response), None)
        self.assertEqual(access_claims(result), {"uid": UID})

    def test_no_uid_leaves_the_token_alone(self):
        original = event({"email": "a@example.com"})
        result = pre_token.lambda_handler(copy.deepcopy(original), None)
        self.assertEqual(result, original)

    def test_a_malformed_uid_is_ignored(self):
        for bad in ("", "not-a-uid", UID.upper(), UID + "0", 42, None):
            with self.subTest(uid=bad):
                original = event({"custom:uid": bad})
                self.assertEqual(pre_token.lambda_handler(copy.deepcopy(original), None), original)

    def test_logs_no_user_details(self):
        with self.assertLogs(level="WARNING") as logs:
            pre_token.lambda_handler(event({"email": "a@example.com", "custom:uid": "bad"}), None)
        self.assertNotIn("a@example.com", "\n".join(logs.output))
        self.assertNotIn("bad", "\n".join(logs.output))

    def test_adds_onboarded_once_users_set_it(self):
        result = pre_token.lambda_handler(event({"custom:uid": UID, "custom:onboarded": "true"}), None)
        self.assertEqual(access_claims(result), {"uid": UID, "onboarded": "true"})

    def test_any_other_onboarded_value_adds_no_claim(self):
        for value in ("false", "True", "", "1", True, None):
            with self.subTest(value=value):
                result = pre_token.lambda_handler(event({"custom:uid": UID, "custom:onboarded": value}), None)
                self.assertEqual(access_claims(result), {"uid": UID})

    def test_drops_an_onboarded_claim_from_anywhere_else(self):
        response = {"claimsAndScopeOverrideDetails": {"accessTokenGeneration": {"claimsToAddOrOverride": {"onboarded": "true"}}}}
        result = pre_token.lambda_handler(event({"custom:uid": UID}, response), None)
        self.assertEqual(access_claims(result), {"uid": UID})

    def test_no_uid_means_no_onboarded_either(self):
        original = event({"custom:onboarded": "true"})
        self.assertEqual(pre_token.lambda_handler(copy.deepcopy(original), None), original)

    def test_an_event_without_a_response_gets_one(self):
        e = event({"custom:uid": UID})
        del e["response"]
        self.assertEqual(access_claims(pre_token.lambda_handler(e, None)), {"uid": UID})

    def test_a_null_response_gets_one(self):
        e = event({"custom:uid": UID})
        e["response"] = None
        self.assertEqual(access_claims(pre_token.lambda_handler(e, None)), {"uid": UID})


if __name__ == "__main__":
    unittest.main()
