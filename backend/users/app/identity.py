"""The users service's calls to Amazon Cognito (docs/cognito-auth-plan.md 4.2, 4.4, 4.7, 4.8, 4.10).

One user pool per location (`USER_POOL_IDS`: location → pool id); a pool id starts with its
region (`ap-south-1_AbC123`), so each call goes to the pool's own region.

Two kinds of call:

- **Admin calls**, with the task role's IAM permissions (`infra-live-backend/terraform/identity.tf`):
  inviting, locking and unlocking a user, setting `custom:onboarded` (4.8) and the user's
  email-code MFA (phase 3, 13.1). They name the user by their Cognito username, which users
  keeps on the account.
- **The user's own calls**, with their access token and no IAM permission: reading their
  attributes, changing and verifying their email, and signing out everywhere. The token
  carries the `aws.cognito.signin.user.admin` scope (6.1).

Every boto3 call is blocking, so each runs in a thread (backend/CLAUDE.md, async). Cognito's
errors become the exceptions below, so the routes and commands never see botocore.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

POOL_ID_RE = re.compile(r"(?P<region>[a-z]{2}(?:-[a-z]+)+-\d)_[0-9A-Za-z]+")
# What users.invite accepts: no quotes or spaces, so it's safe in a ListUsers filter.
EMAIL_RE = re.compile(r"[^@\s\"\\]{1,64}@[^@\s\"\\]{1,190}\.[^@\s\"\\]{2,63}")


# No endpoint given: AWS's own, whatever AWS_ENDPOINT_URL or AWS_ENDPOINT_URL_S3 says. The
# local stack's mode 2 (docker-compose.cognito.yml) sets those to Moto for every other client
# in the service, and botocore would otherwise follow them here too.
AWS_OWN = Config(ignore_configured_endpoint_urls=True)


class IdentityError(Exception):
    """Cognito refused or couldn't answer."""


class IdentityUnavailable(IdentityError):
    """Cognito couldn't be reached, or answered with an error the caller can't act on."""


class UserGone(IdentityError):
    """The user doesn't exist in the pool (deleted, or never created)."""


class NotAuthorized(IdentityError):
    """The access token was refused: revoked by a sign-out everywhere, or expired."""


class AlreadyExists(IdentityError):
    """Another user in the pool has this email."""


class InvalidCode(IdentityError):
    """The verification code is wrong."""


class CodeExpired(IdentityError):
    """The verification code has expired."""


class InvalidInput(IdentityError):
    """Cognito refused a value (a malformed email, for instance)."""


class TooManyRequests(IdentityError):
    """Cognito's rate limit, or too many failed attempts."""


class NoSecret(IdentityError):
    """A code for an authenticator app that was never started (no AssociateSoftwareToken)."""


_ERRORS: dict[str, type[IdentityError]] = {
    "UserNotFoundException": UserGone,
    "NotAuthorizedException": NotAuthorized,
    "AliasExistsException": AlreadyExists,
    "UsernameExistsException": AlreadyExists,
    "CodeMismatchException": InvalidCode,
    "EnableSoftwareTokenMFAException": InvalidCode,
    "SoftwareTokenMFANotFoundException": NoSecret,
    "ExpiredCodeException": CodeExpired,
    "InvalidParameterException": InvalidInput,
    "InvalidPasswordException": InvalidInput,
    "LimitExceededException": TooManyRequests,
    "TooManyRequestsException": TooManyRequests,
    "TooManyFailedAttemptsException": TooManyRequests,
}


def region_of(pool_id: str) -> str:
    match = POOL_ID_RE.fullmatch(pool_id)
    if match is None:
        raise ValueError(f"{pool_id!r} isn't a Cognito user pool id")
    return match["region"]


@dataclass(frozen=True)
class CognitoUser:
    """What GetUser says about the caller."""

    username: str
    email: str | None
    email_verified: bool


@dataclass(frozen=True)
class Mfa:
    """The user's MFA, as AdminGetUser gives it (phase 3): whether sign-in asks for a code
    sent by email, or from an authenticator app (TOTP), and the methods they have
    (EMAIL_OTP, SOFTWARE_TOKEN_MFA)."""

    email: bool
    totp: bool
    methods: tuple[str, ...]


@dataclass(frozen=True)
class PoolUser:
    """What ListUsers says about a user found by email."""

    username: str
    uid: str | None


class Identity:
    def __init__(
        self,
        pool_ids: Mapping[str, str],
        *,
        endpoint_url: str | None = None,
        client_factory: Callable[..., Any] = boto3.client,
    ) -> None:
        for pool_id in pool_ids.values():
            region_of(pool_id)
        self.pool_ids = dict(pool_ids)
        self._endpoint_url = endpoint_url
        self._factory = client_factory
        self._clients: dict[str, Any] = {}

    def has(self, location: str) -> bool:
        return location in self.pool_ids

    def pool_id(self, location: str) -> str:
        try:
            return self.pool_ids[location]
        except KeyError:
            raise IdentityUnavailable(f"no user pool for location {location!r}") from None

    def _client(self, location: str) -> Any:
        region = region_of(self.pool_id(location))
        if region not in self._clients:
            options: dict[str, Any] = {"region_name": region}
            if self._endpoint_url:
                options["endpoint_url"] = self._endpoint_url
            else:
                options["config"] = AWS_OWN
            self._clients[region] = self._factory("cognito-idp", **options)
        return self._clients[region]

    async def _call(self, location: str, method: str, **kwargs: Any) -> Any:
        client = self._client(location)
        try:
            return await asyncio.to_thread(getattr(client, method), **kwargs)
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            raise _ERRORS.get(code, IdentityUnavailable)(code or str(exc)) from exc
        except BotoCoreError as exc:
            raise IdentityUnavailable(str(exc)) from exc

    # ── admin calls (IAM) ──────────────────────────────────────────────────────

    async def find_user(self, location: str, email: str) -> PoolUser | None:
        """The user in the location's pool with this email, if any (4.9: a re-invitation waits)."""
        if not EMAIL_RE.fullmatch(email):
            raise InvalidInput("not an email address")
        found = await self._call(
            location,
            "list_users",
            UserPoolId=self.pool_id(location),
            Filter=f'email = "{email}"',
            Limit=1,
        )
        users = found.get("Users") or []
        if not users:
            return None
        attributes = {a["Name"]: a["Value"] for a in users[0].get("Attributes", [])}
        return PoolUser(username=str(users[0]["Username"]), uid=attributes.get("custom:uid"))

    async def create_user(
        self, location: str, email: str, uid: str, *, suppress: bool, onboarded: bool = False
    ) -> str:
        """Invite the user (4.2): their email verified, their permanent `custom:uid`.

        Cognito emails the temporary password unless `suppress` (local and test seeding,
        6.3). `onboarded` for a user recovered into a new pool who had done the first-run
        step (6.6). Returns the user's Cognito username.
        """
        options: dict[str, Any] = {"DesiredDeliveryMediums": ["EMAIL"]}
        if suppress:
            options["MessageAction"] = "SUPPRESS"
        created = await self._call(
            location,
            "admin_create_user",
            UserPoolId=self.pool_id(location),
            Username=email,
            UserAttributes=[
                {"Name": "email", "Value": email},
                {"Name": "email_verified", "Value": "true"},
                {"Name": "custom:uid", "Value": uid},
                *([{"Name": "custom:onboarded", "Value": "true"}] if onboarded else []),
            ],
            **options,
        )
        return str(created["User"]["Username"])

    async def disable(self, location: str, username: str) -> None:
        await self._call(
            location, "admin_disable_user", UserPoolId=self.pool_id(location), Username=username
        )

    async def delete_user(self, location: str, username: str) -> None:
        """AdminDeleteUser: the last step of an account deletion (4.9)."""
        await self._call(
            location, "admin_delete_user", UserPoolId=self.pool_id(location), Username=username
        )

    async def export_user(self, location: str, username: str) -> dict[str, Any]:
        """AdminGetUser, for an account export (4.6): the user's attributes (the linked Google
        identity parsed), status, dates and MFA settings. Cognito never returns credentials."""
        found = await self._call(
            location, "admin_get_user", UserPoolId=self.pool_id(location), Username=username
        )
        attributes: dict[str, Any] = {
            a["Name"]: a["Value"] for a in found.get("UserAttributes", [])
        }
        if "identities" in attributes:
            with contextlib.suppress(ValueError):  # else kept as Cognito wrote it
                attributes["identities"] = json.loads(attributes["identities"])
        return {
            "username": found.get("Username"),
            "attributes": attributes,
            "enabled": found.get("Enabled"),
            "status": found.get("UserStatus"),
            "created_at": found.get("UserCreateDate"),
            "modified_at": found.get("UserLastModifiedDate"),
            "preferred_mfa": found.get("PreferredMfaSetting"),
            "mfa_methods": list(found.get("UserMFASettingList") or []),
        }

    async def get_mfa(self, location: str, username: str) -> Mfa:
        found = await self._call(
            location, "admin_get_user", UserPoolId=self.pool_id(location), Username=username
        )
        methods = tuple(str(m) for m in found.get("UserMFASettingList") or [])
        return Mfa(
            email="EMAIL_OTP" in methods, totp="SOFTWARE_TOKEN_MFA" in methods, methods=methods
        )

    async def set_mfa(self, location: str, username: str, *, email: bool, totp: bool) -> None:
        """AdminSetUserMFAPreference, both methods at once: whether sign-in asks for a code
        sent to the user's email, and for one from their authenticator app. With both on,
        the authenticator app is the preferred one (it needs no email to arrive); Cognito
        allows only one preferred method. TOTP can be turned on only once its first code was
        verified (verify_totp)."""
        await self._call(
            location,
            "admin_set_user_mfa_preference",
            UserPoolId=self.pool_id(location),
            Username=username,
            EmailMfaSettings={"Enabled": email, "PreferredMfa": email and not totp},
            SoftwareTokenMfaSettings={"Enabled": totp, "PreferredMfa": totp},
        )

    async def enable(self, location: str, username: str) -> None:
        await self._call(
            location, "admin_enable_user", UserPoolId=self.pool_id(location), Username=username
        )

    async def sign_out_user_everywhere(self, location: str, username: str) -> None:
        """AdminUserGlobalSignOut: every refresh token of the user revoked (4.10)."""
        await self._call(
            location,
            "admin_user_global_sign_out",
            UserPoolId=self.pool_id(location),
            Username=username,
        )

    async def set_password(self, location: str, username: str, password: str) -> None:
        """AdminSetUserPassword, permanent: for users.seed on the local stack only (6.3)."""
        await self._call(
            location,
            "admin_set_user_password",
            UserPoolId=self.pool_id(location),
            Username=username,
            Password=password,
            Permanent=True,
        )

    async def set_onboarded(self, location: str, username: str, onboarded: bool) -> None:
        """`custom:onboarded`, which the Pre token generation trigger copies (4.8)."""
        await self._call(
            location,
            "admin_update_user_attributes",
            UserPoolId=self.pool_id(location),
            Username=username,
            UserAttributes=[
                {"Name": "custom:onboarded", "Value": "true" if onboarded else "false"}
            ],
        )

    # ── the user's own calls (access token) ────────────────────────────────────

    async def get_user(self, location: str, access_token: str) -> CognitoUser:
        found = await self._call(location, "get_user", AccessToken=access_token)
        attributes = {a["Name"]: a["Value"] for a in found.get("UserAttributes", [])}
        return CognitoUser(
            username=str(found["Username"]),
            email=attributes.get("email"),
            email_verified=attributes.get("email_verified") == "true",
        )

    async def change_email(self, location: str, access_token: str, email: str) -> None:
        """Cognito sends a code to the new address; the old one stays in use until it's
        verified (`attributes_require_verification_before_update`, 4.7)."""
        await self._call(
            location,
            "update_user_attributes",
            AccessToken=access_token,
            UserAttributes=[{"Name": "email", "Value": email}],
        )

    async def verify_email(self, location: str, access_token: str, code: str) -> None:
        await self._call(
            location,
            "verify_user_attribute",
            AccessToken=access_token,
            AttributeName="email",
            Code=code,
        )

    async def start_totp(self, location: str, access_token: str) -> str:
        """AssociateSoftwareToken: a new secret for the user's authenticator app, replacing
        one not yet verified. It goes back to the user only: never log or store it."""
        found = await self._call(location, "associate_software_token", AccessToken=access_token)
        return str(found["SecretCode"])

    async def verify_totp(self, location: str, access_token: str, code: str) -> None:
        """VerifySoftwareToken: the app's first code proves it holds the secret; after this,
        set_mfa can turn TOTP on."""
        found = await self._call(
            location,
            "verify_software_token",
            AccessToken=access_token,
            UserCode=code,
            FriendlyDeviceName="Authenticator app",
        )
        if found.get("Status") != "SUCCESS":
            raise InvalidCode("VerifySoftwareToken")
