"""Email from users itself (docs/cognito-auth-plan.md decision 11, GDPR 5(1)(e)): the inactive-account
warning. Cognito sends everything else (invitations, codes, resets).

Sent through Amazon SES in the pool's own region (2.1 rule 4), from the identity the identity
stack verifies there (`infra-live-identity/terraform/ses.tf`), as `MAIL_FROM`. In local, dev and
sbx SES stays in the sandbox, so mail reaches only verified addresses.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

import boto3
from botocore.exceptions import BotoCoreError, ClientError


class MailUnavailable(Exception):
    """SES refused the message or couldn't be reached."""


class Mailer:
    def __init__(
        self,
        sender: str,
        *,
        configuration_set: str | None = None,
        endpoint_url: str | None = None,
        client_factory: Callable[..., Any] = boto3.client,
    ) -> None:
        if not sender:
            raise ValueError("a mailer needs a sender (MAIL_FROM)")
        self.sender = sender
        self.configuration_set = configuration_set or None
        self._endpoint_url = endpoint_url
        self._factory = client_factory
        self._clients: dict[str, Any] = {}

    def _client(self, region: str) -> Any:
        if region not in self._clients:
            options: dict[str, Any] = {"region_name": region}
            if self._endpoint_url:
                options["endpoint_url"] = self._endpoint_url
            self._clients[region] = self._factory("sesv2", **options)
        return self._clients[region]

    async def send(self, region: str, to: str, subject: str, text: str) -> None:
        """One plain-text message to one address, from `region`'s SES."""
        message: dict[str, Any] = {
            "FromEmailAddress": self.sender,
            "Destination": {"ToAddresses": [to]},
            "Content": {
                "Simple": {
                    "Subject": {"Data": subject, "Charset": "UTF-8"},
                    "Body": {"Text": {"Data": text, "Charset": "UTF-8"}},
                }
            },
        }
        if self.configuration_set:
            message["ConfigurationSetName"] = self.configuration_set
        try:
            await asyncio.to_thread(self._client(region).send_email, **message)
        except (ClientError, BotoCoreError) as exc:
            raise MailUnavailable(type(exc).__name__) from exc
