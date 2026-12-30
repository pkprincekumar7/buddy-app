#!/usr/bin/env python3
"""The local stack's keys, made once into a Docker volume (docker-compose.yml, `local-keys`).

In AWS, Terraform makes each service's service-token key and publishes the public keys
(infra-live-backend/terraform/service_tokens.tf); locally this does the same, so internal
calls (users → each service for deletion and export, onboarding and the circles → children)
are signed and verified as deployed. Into KEYS_DIR (the `local_keys` volume, never the repository or `.env`):

- `<service>.pem`: each service's Ed25519 private key, made on the first run only, so a
  restart keeps them;
- `internal_public_keys.json`: `{service: {kid: PEM}}`, every service's INTERNAL_PUBLIC_KEYS.

Sign-in tokens need no local key: they're Moto's, checked against Moto's JWKS
(docs/cognito-auth-plan.md 6.3).

Each service reads its own files at start-up (its compose `command`). Runs as root, then
gives the files to `appuser`, the user the services run as. Needs only `cryptography`,
which every service image has.
"""

from __future__ import annotations

import json
import os
import pwd
import sys
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
from cryptography.hazmat.primitives.serialization import load_pem_private_key

SERVICES = (
    "users", "children", "onboarding", "discover", "grow", "transform", "release", "shared",
)  # fmt: skip


def kid(service: str) -> str:
    return f"{service}-local"


def _public_pem(private: object) -> str:
    public = private.public_key()  # type: ignore[attr-defined]
    return str(
        public.public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
        ).decode()
    )


def make(keys_dir: Path, services: tuple[str, ...] = SERVICES) -> None:
    keys_dir.mkdir(parents=True, exist_ok=True)
    public: dict[str, dict[str, str]] = {}
    for service in services:
        path = keys_dir / f"{service}.pem"
        if not path.exists():
            key = ed25519.Ed25519PrivateKey.generate()
            path.write_bytes(
                key.private_bytes(
                    serialization.Encoding.PEM,
                    serialization.PrivateFormat.PKCS8,
                    serialization.NoEncryption(),
                )
            )
        private = load_pem_private_key(path.read_bytes(), password=None)
        public[service] = {kid(service): _public_pem(private)}
    (keys_dir / "internal_public_keys.json").write_text(json.dumps(public))
    # Left by an earlier stack, when auth signed the tokens: nothing reads it now.
    (keys_dir / "jwt_public_keys.json").unlink(missing_ok=True)


def hand_over(keys_dir: Path, user: str = "appuser") -> None:
    """The services run as `appuser`: give it the files, readable by it alone."""
    entry = pwd.getpwnam(user)
    os.chown(keys_dir, entry.pw_uid, entry.pw_gid)
    for path in keys_dir.iterdir():
        os.chown(path, entry.pw_uid, entry.pw_gid)
        path.chmod(0o600)


def main() -> int:
    keys_dir = Path(os.environ.get("KEYS_DIR", "/keys"))
    make(keys_dir)
    if os.geteuid() == 0:
        hand_over(keys_dir)
    print(f"local-keys: keys ready for {', '.join(SERVICES)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
