"""The export route each service registers (common/export.py, cognito-auth-plan.md 4.6)."""

from __future__ import annotations

import asyncio
import datetime as dt
from dataclasses import dataclass, field
from typing import Any

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
from fastapi import FastAPI
from fastapi.testclient import TestClient

from common import export
from common.export import MAX_DOCUMENTS, add_export_route, export_path, plain
from common.export_testing import assert_exports_only_the_users_own
from common.internal_client import ServiceTokenSigner, ServiceTokenVerifier
from common.routers import PolicyRouter, api_routes, route_policies

UID = "0f8e2a8c-6f43-4c4e-9a1e-3b0c2f7d9a11"
OTHER = "5a9c1b7e-2d34-4f6a-8b9c-0d1e2f3a4b5c"


def _pair() -> tuple[str, str]:
    key = ed25519.Ed25519PrivateKey.generate()
    private = key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ).decode()
    public = (
        key.public_key()
        .public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
        .decode()
    )
    return private, public


USERS_PRIVATE, USERS_PUBLIC = _pair()
GROW_PRIVATE, GROW_PUBLIC = _pair()


def _header(caller: str = "users") -> dict[str, str]:
    kid, private = {"users": ("u1", USERS_PRIVATE), "grow": ("g1", GROW_PRIVATE)}[caller]
    return {"Authorization": f"Bearer {ServiceTokenSigner(caller, kid, private).token_for('pets')}"}


class _Cursor:
    def __init__(self, docs: list[dict[str, Any]]) -> None:
        self.docs = docs

    def sort(self, key: str, direction: int) -> _Cursor:
        return _Cursor(sorted(self.docs, key=lambda d: d[key], reverse=direction < 0))

    async def to_list(self, length: int | None) -> list[dict[str, Any]]:
        return self.docs[:length]


@dataclass
class _Collection:
    docs: list[dict[str, Any]] = field(default_factory=list)

    async def insert_many(self, docs: list[dict[str, Any]], **_: Any) -> None:
        self.docs.extend(docs)

    def find(self, selector: dict[str, Any]) -> _Cursor:
        return _Cursor([d for d in self.docs if all(d.get(k) == v for k, v in selector.items())])


class _Db(dict[str, _Collection]):
    async def list_collection_names(self) -> list[str]:
        return list(self)


@dataclass
class _Uploads:
    async def presign_get(self, key: str) -> str:
        return f"https://bucket.example/{key}?signed"


@dataclass
class _Runtime:
    db: Any
    uploads: _Uploads | None = None


AT = dt.datetime(2026, 12, 1, 9, 30)  # naive, as MongoDB hands it back


def _db() -> dict[str, _Collection]:
    return {
        "pets": _Collection(
            [
                {"_id": "b", "location": "in", "user_id": UID, "name": "Rex", "photo": "k/b.jpg"},
                {"_id": "a", "location": "in", "user_id": UID, "name": "Tom", "at": AT},
                {"_id": "c", "location": "in", "user_id": OTHER, "name": "Not mine"},
                {"_id": "d", "location": "eu", "user_id": UID, "name": "Another zone"},
            ]
        ),
        "visits": _Collection([{"_id": "v", "location": "in", "user_id": UID, "tags": [AT]}]),
    }


def _app(runtime: _Runtime) -> TestClient:
    app = FastAPI()
    app.state.service_tokens = ServiceTokenVerifier(
        "pets", {"users": {"u1": USERS_PUBLIC}, "grow": {"g1": GROW_PUBLIC}}
    )
    router = PolicyRouter(prefix="/internal")
    add_export_route(
        router, service="pets", collections=("pets", "visits"), ready=lambda: runtime,
        files_of=lambda name, doc: [doc["photo"]] if name == "pets" and "photo" in doc else [],
    )  # fmt: skip
    app.include_router(router)
    return TestClient(app)


def test_a_service_exports_the_users_documents_in_its_own_zone_only():
    client = _app(_Runtime(_db(), _Uploads()))
    response = client.get(export_path("in", UID), headers=_header())
    assert response.status_code == 200
    body = response.json()
    assert body["service"] == "pets"
    assert [d["_id"] for d in body["collections"]["pets"]] == ["a", "b"]  # sorted by id
    assert body["collections"]["pets"][0]["at"] == "2026-12-01T09:30:00Z"
    assert body["collections"]["visits"][0]["tags"] == ["2026-12-01T09:30:00Z"]
    assert body["files"] == [
        {
            "collection": "pets",
            "document_id": "b",
            "key": "k/b.jpg",
            "url": "https://bucket.example/k/b.jpg?signed",
        }
    ]


def test_without_a_bucket_a_photo_has_no_link():
    client = _app(_Runtime(_db()))
    files = client.get(export_path("in", UID), headers=_header()).json()["files"]
    assert files == [{"collection": "pets", "document_id": "b", "key": "k/b.jpg", "url": None}]


def test_only_users_may_ask_and_the_path_is_checked():
    client = _app(_Runtime(_db()))
    assert client.get(export_path("in", UID)).status_code == 401
    assert client.get(export_path("in", UID), headers=_header("grow")).status_code == 403
    assert client.get(export_path("in", "not-a-uid"), headers=_header()).status_code == 422
    assert client.get(export_path("IN!", UID), headers=_header()).status_code == 422
    (route,) = api_routes(client.app)  # type: ignore[arg-type]
    assert route.path == "/internal/export/{location}/{user_id}"
    assert route_policies(route) == ["internal:users"]


def test_too_many_documents_refuse_the_export_rather_than_cut_it_short(monkeypatch):
    monkeypatch.setattr(export, "MAX_DOCUMENTS", 1)
    client = _app(_Runtime(_db()))
    response = client.get(export_path("in", UID), headers=_header())
    assert response.status_code == 413
    assert response.json()["detail"]["code"] == "export_too_large"
    assert MAX_DOCUMENTS == 2000


def test_an_export_needs_a_collection():
    with pytest.raises(ValueError, match="at least one collection"):
        add_export_route(PolicyRouter(), service="pets", collections=(), ready=lambda: None)


def test_plain_turns_documents_into_json():
    aware = dt.datetime(2026, 12, 1, 15, 0, tzinfo=dt.timezone(dt.timedelta(hours=5, minutes=30)))
    assert plain({"a": aware, "b": (1, AT), 3: None}) == {
        "a": "2026-12-01T09:30:00Z",
        "b": [1, "2026-12-01T09:30:00Z"],
        "3": None,
    }


def test_the_shared_contract_test_passes_a_route_that_keeps_it():
    db = _Db(pets=_Collection(), visits=_Collection(), outbox=_Collection())
    runtime = _Runtime(db, _Uploads())
    asyncio.run(_contract(runtime))
    # A collection that's neither exported nor listed as not exported fails it.
    db["diaries"] = _Collection()
    with pytest.raises(AssertionError, match=r"doesn't export \['diaries'\]"):
        asyncio.run(_contract(runtime))


async def _contract(runtime: _Runtime) -> None:
    app = _app(runtime).app
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://p") as c:
        body = await assert_exports_only_the_users_own(
            c, runtime.db, service="pets", collections=("pets", "visits"), location="eu",
            users_header=_header(), other_header=_header("grow"),
            photos={"pets": {"photo": "k/1.jpg"}}, photo_keys=["k/1.jpg"],
        )  # fmt: skip
    assert len(body["files"]) == 1
