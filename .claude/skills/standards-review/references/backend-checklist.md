# Backend checklist (FastAPI / MongoDB / Valkey)

1. **Dependency injection style** — dependencies declared as `Annotated[Type, Depends(...)]`
   module-level aliases (e.g. `Ready = Annotated[Runtime, Depends(runtime_ready)]`,
   `SignedIn = Annotated[Caller, Depends(signed_in())]`, in the service's `app/main.py` or
   `app/deps.py`), not `param: Type = Depends(...)`.
2. **Access policy on every route** — routes are registered on a `common.routers.PolicyRouter`
   with an explicit policy (`public()`, `signed_in()`, `require_self("<path param>")`, or
   `signed_in_before_onboarding()` for the `users` service's first-run and account routes
   only), from `backend/common/authz.py`. There are no roles or admin routes: a route reaches
   only the caller's own data, by `{location, user_id}`. The service's tests run
   `assert_every_route_has_a_policy(app)`.
   Internal routes list their callers with `allow_callers(...)`.
3. **No duplicated cross-cutting logic** — the token check, the access policies, internal
   calls, the outbox and rate limits come from `backend/common/` (`authz.py`, `internal_client.py`, `events/`, `limiter.py`),
   not re-implemented in a service. Code used by one service stays in that service; `common`
   never imports a service and services never import each other (import-linter,
   `backend/tools/import_contracts.py`). A write another service copies publishes its event in the same
   transaction through the outbox (`common.events.add_to_outbox`), never straight to SNS from a
   route; new events start in `backend/common/events/catalogue.json` with a schema in
   `backend/common/events/schemas/`, and handlers are safe to run twice and in any order. A write that
   checks tombstones calls `write_guards` on the same keys before `is_tombstoned`, in the
   write's transaction (`versioned_upsert` and `start_job` already do).
4. **Settings parsed once** — the service's `ServiceSettings` subclass (`app/runtime.py`, based
   on `backend/common/settings_base.py`) is read when the `Runtime` is built (`Runtime.from_env`), never
   per request.
5. **Resource lifecycle** — long-lived clients (Mongo, Valkey, AWS, the internal client, LLM SDK
   clients) live on the `Runtime`, built in `lifespan`, and are closed in its `aclose()`; both
   apps share one `Runtime` per process.
6. **Response models** — every endpoint that returns a body declares `response_model=...` or a
   typed return (`status_code=204` / `response_class=` routes with no JSON body are exempt), so
   the committed `backend/openapi/<service>.json` is accurate. Request models use
   `ConfigDict(extra="forbid")` and bound every string, list and number.
7. **OpenAPI security schemes** — auth-protected routes use FastAPI security utilities
   (`APIKeyCookie`, `HTTPBearer`, via `backend/common/authz.py`) so the requirement is visible in the
   OpenAPI schema.
8. **List/detail response-shape parity** — when a resource is exposed through both a list
   endpoint (often with a field projection) and a get-by-id endpoint, the projection includes
   every field *any* real consumer of the list endpoint relies on, not just the fields its
   original caller needed. Check every place in both apps that calls the list variant and
   confirm every field it reads is actually in the projection — a missing field fails silently,
   with no error anywhere, just quietly-wrong data downstream. (This exact bug once happened in
   the children list: `gender`/`avatar_id`/`avatar_url` were missing from its projection,
   silently blanking the Onboarding page's prefill on one navigation path only.)
9. **Module size / single responsibility** — a service's `app/` modules are split by concern
   (routes in `main.py`, access in `access.py`, storage in `store.py`, generation in
   `generation.py`, …) once a module covers multiple unrelated things.
10. **Test coverage** — flag missing tests on critical paths (auth, limits, deletion,
    data-integrity logic) as a real finding, even knowing it may not be actioned immediately.
    Each service's tests are in `<service>/tests/` with a 99% line + branch gate per service
    (`common` and `tools` run together, gated on `common`); assertions check behaviour (stored
    documents, outbox events, responses, audit events), not just executed lines. Helpers live in
    `<service>/tests/<service>_testkit.py`, or `backend/common/events/testing.py` when services share
    them; code only a test uses isn't in `app/`. `live_service` tests (real Mongo/Valkey) skip
    without `MONGODB_TEST_URI`/`REDIS_URL`, which then fails the coverage gate, and a skip fails
    CI. Tests drive routes via
    `httpx.AsyncClient(transport=httpx.ASGITransport(app=...))` against `main.app` /
    `main.internal_app` with a test `Runtime` attached by `main.configure(...)`, and fake only at
    the external boundary (Moto `mock_aws`, other services' internal APIs, a fake LLM provider),
    not monkeypatched internals (see the Tests section of `backend/CLAUDE.md`).
11. **Consistent error handling** — errors are
    `HTTPException(status_code, detail={"code": "<snake_case>", "msg": "..."})` through the
    service's `error(...)`/`_error(...)` helper; the apps read `detail.code`, so a code is part of
    the contract and isn't renamed casually. Two existing errors are plain strings with no code,
    by design and not to be copied: the rate limiter's 429 (`backend/common/limiter.py`) and each
    service's 503 from `runtime_ready`. Cross-module errors that don't need FastAPI use a
    plain exception class, converted to `HTTPException` only at the route boundary.
12. **Mongo id/index/schema discipline** — no `ObjectId` introduced (string UUIDs only); each
    collection's `$jsonSchema` validator and indexes live in its `ensure_*` function in the
    service's `app/store.py` or the module that owns it (`ensure_validated_collection`), called
    from `Runtime.prepare()`, not ad hoc; per-user and per-child
    collections lead their indexes with `location` (`{location: 1, _id: 1}` unique). A service never reads another service's
    database: it keeps its own event-fed copy or makes an internal call.
13. **Rate-limit correctness** — per-route limits are `common.limiter.RateLimits` dependencies
    (`per_ip(...)` for public routes, `per_user(...)` for signed-in ones) declared in the route's
    own `dependencies=[...]`, so an over-limit request is refused before the route's database
    work. They're counted in Valkey, falling back to per-task counting while Valkey is
    unreachable; flag it only if that fallback is removed. The hourly LLM limit is shared by
    every circle (`backend/common/generation/llm_limit.py`). New Valkey keys follow the scoped,
    colon-separated, purpose-prefixed convention with an explicit TTL.
14. **Blocking-call offload** — every blocking SDK/client call inside `async def` (boto3) is
    offloaded via `asyncio.to_thread`. Only CPU-heavy work a burst could pile up would use a
    small `ThreadPoolExecutor` of its own through `run_in_executor` (no service has any). The LLM providers use their SDKs' async clients, not a thread.
15. **Logging correctness** — module logger (`logging.getLogger(__name__)`), never `print()`.
    `common.serve` and each worker call `common.telemetry.setup_observability`, which sets up JSON
    logs (`backend/common/logging.py`) with `service`, `trace_id`/`span_id` and `request_id`; queryable
    facts go in `extra={...}`. Never log names, emails, prompts or LLM answers.
16. **Mongo query injection safety** — no endpoint merges a raw client `dict[str, Any]` into a
    Mongo filter or operator payload: `$set`/`$unset` payloads come only from a Pydantic model's
    declared fields (`model_dump(exclude_unset=True)`); scoping fields (`user_id`, `location`) are
    set server-side, never taken from the client, and don't change after create.
17. **Per-child side data** — data kept per child that the child document doesn't need
    (`child_intros`, `kid_activity`, `ai_reports`) is in its own collection keyed by the child's id, so a
    write doesn't bump the child's `version` or publish `child.changed`. It has its own
    validator and `ensure_*` called from `Runtime.prepare()`, refuses a soft-deleted or
    tombstoned child, and is deleted in both purge paths (`lifecycle.purge_one` and
    `lifecycle.delete_user`), each tested; a consent withdrawal reuses the purge's own steps
    (`lifecycle._forget_child`). Any collection a service owns with user data is
    also in its `add_export_route` collections (`backend/common/export.py`), so the account
    export returns what account deletion removes; copies of other services' data aren't.
18. **Versions a client sends back** — a document a client saves with a version check (e.g.
    transform's `409 plan_changed`) isn't given a version by a background job the client
    hasn't seen: a job that creates it starts it at version 0 (`target_on_insert`, validator
    `minimum: 0`).
19. **A new public route is complete** — its path is in the service's route inventory test
    (the `api_routes(main.app)` set), `backend/openapi/<service>.json` is regenerated
    (`backend/tools/export-openapi.py`) and both apps' clients synced (`scripts/sync-api-clients.mjs`),
    `docs/api.md` describes it, and `scripts/e2e/full-journey.py` calls it through `check(...)`
    (`poll(...)` doesn't log the request; both are in `scripts/e2e/stack.py`). Only Google
    sign-in and the email change (`/users/me/email`, which Moto can't run) are left out.
20. **Workers stay observable** — a worker's loops run alongside
    `common.heartbeat.heartbeat(stop)`, which the compose and ECS health checks read; a new
    loop doesn't replace it.
