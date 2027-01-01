"""Cognito Pre token generation trigger (v2): puts `uid` and `onboarded` in the access token.

The user's permanent ID is the immutable `custom:uid` attribute, set only when users.invite or
users.recover_pool creates the user (docs/cognito-auth-plan.md 5.3). Every service keys its data
on `{uid, location}` and reads the `uid` claim from the access token, so this copies the
attribute into that claim on every token Cognito issues: sign-in, refresh and admin flows alike.

It also copies `custom:onboarded`, which users sets to "true" once the first-run step is done
(4.8), as the `onboarded` claim: every service but users refuses a token without it
(`403 onboarding_required`), with no lookup. Any other value, or none, adds no claim.

A user without a well-formed `uid` (one created by hand in the console) gets a token without
the claim, and the services refuse it with `403 account_not_linked`. The function never fails
a sign-in itself: it runs on every token, and a failure here would stop every sign-in and
refresh in the region (section 10). It needs no AWS permissions: the event carries the
attribute.

Tests: modules/cognito/functions/test_pre_token.py
"""

import logging
import re

log = logging.getLogger()
log.setLevel(logging.INFO)

UID_ATTRIBUTE = "custom:uid"
UID_CLAIM = "uid"
ONBOARDED_ATTRIBUTE = "custom:onboarded"
ONBOARDED_CLAIM = "onboarded"
# users.invite makes a random UUID (5.3); anything else is ignored, not trusted.
UID_PATTERN = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def lambda_handler(event, context):
    """Add the `uid` claim (and `onboarded`, once set) when the user has a valid `custom:uid`."""
    request = event.get("request") or {}
    attributes = request.get("userAttributes") or {}
    uid = attributes.get(UID_ATTRIBUTE)
    if not isinstance(uid, str) or not UID_PATTERN.match(uid):
        # Logged without the user's details: the pool and the trigger source are enough to
        # find a user created outside users.invite.
        log.warning(
            "no uid claim: user has no valid custom:uid (pool=%s, source=%s)",
            event.get("userPoolId"),
            event.get("triggerSource"),
        )
        return event

    # Cognito sends `"response": {}`, but a null there (or none) mustn't fail the sign-in.
    response = event.get("response")
    if not isinstance(response, dict):
        response = event["response"] = {}
    details = response.get("claimsAndScopeOverrideDetails") or {}
    access = details.get("accessTokenGeneration") or {}
    claims = dict(access.get("claimsToAddOrOverride") or {})
    claims[UID_CLAIM] = uid
    if attributes.get(ONBOARDED_ATTRIBUTE) == "true":
        claims[ONBOARDED_CLAIM] = "true"
    else:
        # Never kept from anywhere else: only users' attribute says the step is done.
        claims.pop(ONBOARDED_CLAIM, None)
    access["claimsToAddOrOverride"] = claims
    details["accessTokenGeneration"] = access
    response["claimsAndScopeOverrideDetails"] = details
    return event
