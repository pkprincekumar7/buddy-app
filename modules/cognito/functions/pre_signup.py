"""Cognito Pre sign-up trigger: one account per email in a pool (docs/cognito-auth-plan.md 4.11).

Cognito keeps a Google sign-in and a password account as two users, even with the same email.
This runs whenever Cognito is about to create a user and:

- allows an invitation (`PreSignUp_AdminCreateUser`, users.invite and users.recover_pool);
- links a first Google sign-in to the invited account with the same verified email
  (`AdminLinkProviderForUser`), so the person keeps one account, one `uid` and one set of data;
- refuses a Google sign-in with no invited account, an unverified account or an email Google
  hasn't verified, and a password sign-up for an email that signs in with Google.

Every pool is invite-only, so nothing else may create a user. A refusal is an exception, which
Cognito turns into a failed sign-in with the message. It logs the pool, the trigger source and
the outcome, never the email.

Its role may call only cognito-idp:ListUsers and cognito-idp:AdminLinkProviderForUser, on the
pools of its own region (infra-live-identity/terraform/triggers.tf).

Tests: modules/cognito/functions/test_pre_signup.py
"""

import logging

import boto3

log = logging.getLogger()
log.setLevel(logging.INFO)

# The identity provider names the pools use (modules/cognito, aws_cognito_identity_provider).
# A federated user's userName is "<provider>_<subject>", the provider in lower case.
PROVIDERS = {"google": "Google"}
# A federated user that Cognito created, rather than an invited (native) one.
EXTERNAL_STATUS = "EXTERNAL_PROVIDER"

MSG_NOT_VERIFIED_BY_PROVIDER = "Your Google account's email isn't verified."
MSG_NOT_INVITED = "Ask for an invitation first."
MSG_FINISH_SIGNUP = "Finish signing up with your email first."
MSG_SIGNS_IN_WITH_GOOGLE = "This email signs in with Google."
MSG_REFUSED = "This sign-up isn't allowed."

_client = None


class Refused(Exception):
    """A sign-up this pool doesn't allow; Cognito shows the message and creates no user."""


def cognito():
    """The Cognito client, made once per container."""
    global _client
    if _client is None:
        _client = boto3.client("cognito-idp")
    return _client


def _filter_value(value):
    """`value` quoted for a ListUsers filter: backslashes and quotes escaped."""
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _attribute(user, name):
    for attribute in user.get("Attributes", []):
        if attribute.get("Name") == name:
            return attribute.get("Value")
    return None


def users_with_email(pool_id, email):
    """The pool's users whose email is exactly `email` (at most a few; email is unique)."""
    response = cognito().list_users(
        UserPoolId=pool_id,
        Filter=f"email = {_filter_value(email)}",
        Limit=10,
    )
    return response.get("Users", [])


def _outcome(event, outcome):
    log.info(
        "pre sign-up: %s (pool=%s, source=%s)",
        outcome,
        event.get("userPoolId"),
        event.get("triggerSource"),
    )


def _refuse(event, outcome, message):
    _outcome(event, f"refused, {outcome}")
    raise Refused(message)


def external_provider(event):
    """A first sign-in through Google: link it to the invited account, or refuse it."""
    pool_id = event["userPoolId"]
    attributes = event["request"].get("userAttributes") or {}
    email = attributes.get("email")
    prefix, _, subject = (event.get("userName") or "").partition("_")
    provider = PROVIDERS.get(prefix.lower())
    if provider is None or not subject:
        _refuse(event, "unknown provider", MSG_REFUSED)
    if not email or attributes.get("email_verified") != "true":
        _refuse(event, "email not verified by the provider", MSG_NOT_VERIFIED_BY_PROVIDER)

    native = [u for u in users_with_email(pool_id, email) if u.get("UserStatus") != EXTERNAL_STATUS]
    if not native:
        _refuse(event, "no invited account", MSG_NOT_INVITED)
    if len(native) > 1:
        # Email is the username, so a pool holds one: anything else is left to the operator.
        _refuse(event, "several accounts with the email", MSG_REFUSED)
    user = native[0]
    if _attribute(user, "email_verified") != "true":
        # Linking to an unverified account would let whoever made it take the Google user's.
        _refuse(event, "invited account not verified", MSG_FINISH_SIGNUP)

    cognito().admin_link_provider_for_user(
        UserPoolId=pool_id,
        DestinationUser={"ProviderName": "Cognito", "ProviderAttributeValue": user["Username"]},
        SourceUser={
            "ProviderName": provider,
            "ProviderAttributeName": "Cognito_Subject",
            "ProviderAttributeValue": subject,
        },
    )
    _outcome(event, f"linked {provider} to the invited account")
    return event


def sign_up(event):
    """A self sign-up. The pools refuse SignUp first (invite-only); kept as a safeguard."""
    email = (event["request"].get("userAttributes") or {}).get("email")
    if email:
        users = users_with_email(event["userPoolId"], email)
        if any(u.get("UserStatus") == EXTERNAL_STATUS for u in users):
            _refuse(event, "email signs in with Google", MSG_SIGNS_IN_WITH_GOOGLE)
    _outcome(event, "allowed sign-up")
    return event


def lambda_handler(event, context):
    source = event.get("triggerSource")
    if source == "PreSignUp_AdminCreateUser":
        _outcome(event, "allowed invitation")
        return event
    if source == "PreSignUp_ExternalProvider":
        return external_provider(event)
    if source == "PreSignUp_SignUp":
        return sign_up(event)
    _refuse(event, "unexpected trigger source", MSG_REFUSED)
