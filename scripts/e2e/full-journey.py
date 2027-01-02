#!/usr/bin/env python3
"""Every endpoint of the services, through the gateway, on the local stack.

Run with the backend venv against the local compose stack (docs/getting-started.md):

    backend/.venv/bin/python scripts/e2e/full-journey.py

journey.py walks one child from profile to Connect; this walks the rest on top of it, so a
run touches every public route except Google sign-in (which needs Google) and the email
change (`POST /users/me/email` and its verify: Moto changes the email at once and then can't
find the user, so they're covered by users' tests and in dev). Signing in is the dev-only
sign-in on Moto's pools (docs/cognito-auth-plan.md 6.3, mode 1):

- **Account (users):** the first-run step (journey.start), `me`, a second session and its
  refresh (as the mobile app does, with the refresh token), signing out everywhere (every
  refresh token stops working), the profile and preferences, the account export (every
  participant's part), `users.lock` (no sign-in or refresh while locked) and `users.unlock`.
- **Onboarding and Discover:** the answers read back; the personality's own job polled to
  `completed`, and a second start refused (`409 already_generated`).
- **Children:** the list, a change to the child, and its intros (each kept once, from any
  device; an unknown one refused; the child itself unchanged).
- **Child view:** every kids endpoint (journey.child_view), with no LLM call.
- **Every kind of generation:** grow's questions, child rounds and recommendations (the area
  then completed with the child's picks); transform's plan, event tracker and Life Pathway;
  release's observations, regenerated after the first watch.
- **Shared:** the build's health, speech-to-text (a one-second tone, a real transcription
  call) and the APK link (a test APK put in the local assets bucket, then removed).
- **AI reports:** `POST /children/{id}/ai-reports` keeps where the content was shown (its
  circle too), refuses any text, and the purge removes them.
- **The AI permission withdrawn:** `DELETE /users/me/consents/ai_processing` keeps the child,
  every service refuses the account until the first-run step is done again, then serves it.
- **Consent withdrawal, last:** `DELETE /users/me/consents/child_data` purges the children
  and keeps the account, which is asked for the first-run step again (a token issued
  before it can't add a child); done again, a child can be added.

The generations use the LLM keys in .env: about ten provider calls and one transcription.
Each account's password is generated and never printed. Exit code 0 when everything passed.
"""

from __future__ import annotations

import io
import json
import math
import struct
import sys
import time
import uuid
import wave
from typing import Any

import boto3
import httpx
import journey
from journey import Journey
from stack import (
    API,
    GATEWAY,
    MOTO_URL,
    REGION,
    SIGNIN,
    WalkFailed,
    check,
    mongo,
    poll,
    refresh,
    sign_in,
    step,
    users_command,
)

ASSETS_BUCKET = "person-local-assets-bucket"
APK_PREFIX = "app-assets/applications/android/"


def _bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _signed_in(j: Journey) -> None:
    """A fresh session for the journey's client, after its tokens were revoked."""
    j.use(sign_in(j.email, j.password, j.location))


# ── the account ────────────────────────────────────────────────────────────────


def account(j: Journey) -> None:
    step("users: me, and a second session with its refresh")
    me = check(j.http.get(f"{API}/users/me"), 200)
    if me["id"] != j.user_id or not me["onboarded"]:
        raise WalkFailed(f"me isn't the onboarded account: {me['id']}")
    other = sign_in(j.email, j.password, j.location)
    # The mobile app refreshes with the refresh token in the body.
    refreshed = refresh(other)
    check(httpx.get(f"{API}/users/me", headers=_bearer(refreshed["access_token"])), 200)

    step("users: the email code at sign-in (Moto takes it and keeps none)")
    check(j.http.get(f"{API}/users/me/mfa"), 200)
    on = check(j.http.put(f"{API}/users/me/mfa", json={"email": True}), 200)
    if on != {"email": True, "totp": False}:
        raise WalkFailed("turning on the email code didn't answer {email: true, totp: false}")
    check(j.http.put(f"{API}/users/me/mfa", json={"email": False}), 200)

    step("users: an authenticator app added, signed in with, then removed (Moto takes any code)")
    setup = check(j.http.post(f"{API}/users/me/mfa/totp"), 200)
    if not setup["uri"].startswith("otpauth://totp/") or setup["secret"] not in setup["uri"]:
        raise WalkFailed("the authenticator app's setup has no otpauth:// link with its secret")
    added = check(j.http.post(f"{API}/users/me/mfa/totp/verify", json={"code": "123456"}), 200)
    if added != {"email": False, "totp": True}:
        raise WalkFailed("the authenticator app isn't on after its first code")
    # The local sign-in answers the app's challenge itself (backend/tools/local_signin.py).
    sign_in(j.email, j.password, j.location)
    if check(j.http.delete(f"{API}/users/me/mfa/totp"), 200)["totp"]:
        raise WalkFailed("the authenticator app is still on after removing it")

    step("users: signing out everywhere ends every session's refresh token")
    check(
        httpx.post(
            f"{API}/users/me/signout-everywhere", headers=_bearer(refreshed["access_token"])
        ),
        204,
    )
    refresh(other, expect=401)
    refresh(j.tokens, expect=401)
    check(httpx.post(f"{SIGNIN}/signout"), 204)  # the dev-only sign-in clears its cookies
    _signed_in(j)

    step("users: the profile and preferences")
    profile = f"{API}/users/me/profile"
    check(j.http.get(profile), 200)
    changed = check(j.http.patch(profile, json={"last_name": "Tester"}), 200)
    if changed.get("last_name") != "Tester":
        raise WalkFailed(f"the profile change didn't stick: {changed}")
    check(j.http.patch(f"{API}/users/me/preferences", json={"tts_enabled": True}), 200)
    check(j.http.get(f"{API}/users/me/preferences"), 200)


# ── the circles, every kind of generation ──────────────────────────────────────


def onboarding_and_discover(j: Journey) -> None:
    """journey's onboarding and discover, plus the reads and the job they don't make."""
    journey.onboarding(j)
    step("onboarding: the answers read back")
    read = check(j.http.get(f"{j.child}/onboarding"), 200)
    if read.get("answers", {}).get("hobbies") != ["Lego", "Football"]:
        raise WalkFailed(f"the answers read back aren't the saved ones: {read}")

    step("discover: the personality's own job, then a second start refused")
    seen: list[str] = []

    def read_personality() -> dict[str, Any]:
        body: dict[str, Any] = j.http.get(f"{j.child}/personality").json()
        if body.get("job_id"):
            seen.append(body["job_id"])
        return body

    personality = poll(
        read_personality, lambda b: b.get("status") in ("ready", "failed"), "personality"
    )
    if personality["status"] != "ready":
        raise WalkFailed(f"personality failed: {personality}")
    if not seen:
        raise WalkFailed("the personality's job was never shown while it generated")
    job = check(j.http.get(f"{j.child}/personality/generation/{seen[-1]}"), 200)
    if job.get("status") != "completed":
        raise WalkFailed(f"the personality's job isn't completed: {job}")
    again = check(j.http.post(f"{j.child}/personality/generation"), 409)
    if again["detail"]["code"] != "already_generated":
        raise WalkFailed(f"a second start: {again}")
    check(j.http.post(f"{j.child}/personality/viewed"), 200)


def _generate(j: Journey, path: str, body: dict[str, Any] | None = None) -> None:
    started = check(j.http.post(f"{path}/generation", json=body), 200, 202)
    journey._job(j.http, f"{path}/generation", started["job_id"])


def grow_everything(j: Journey) -> None:
    step("grow: questions, answers and recommendations, then completed")
    area = f"{j.child}/growth-areas/{journey.AREA}"
    _generate(j, area, {"kind": "parent_questions", "area_name": "Self-care"})

    def current() -> dict[str, Any]:
        areas = check(j.http.get(f"{j.child}/growth-areas"), 200)["areas"]
        return next(a for a in areas if a["area_id"] == journey.AREA)  # type: ignore[no-any-return]

    questions = current()["parent_questions"]["questions"]
    answers = {q["id"]: "He tries on his own first, then asks for help" for q in questions}
    saved = {"area_name": "Self-care", "status": "in_progress", "answers": answers}
    check(j.http.put(area, json=saved), 200, 201)
    _generate(j, area, {"kind": "recommendations"})
    done = current()
    if not done.get("ai_three_month_recommendations"):
        raise WalkFailed(f"grow's recommendations came back empty: {done}")
    check(j.http.put(area, json={**saved, "status": "completed"}), 200)


def transform_everything(j: Journey) -> None:
    step("transform: the plan, a photo, the event, its tracker and the Life Pathway")
    plan = f"{j.child}/transform"
    # Each save is made on the version the last response showed (409 otherwise).
    version = check(j.http.get(plan), 200)["version"]
    ask = {"ask": "Help him get dressed on his own", "version": version}
    version = check(j.http.patch(plan, json=ask), 200)["version"]
    _generate(j, plan, {"kind": "plan"})
    body = {"field_key": "week_1", "content_type": "image/jpeg"}
    presigned = check(j.http.post(f"{plan}/photos/presign", json=body), 200)
    journey._upload(presigned["upload_url"], presigned["upload_fields"], "image/jpeg")
    photos = {"photos": {"week_1": [presigned["photo_key"]]}, "version": version}
    version = check(j.http.patch(plan, json=photos), 200)["version"]
    event = {
        "event_name": "Dressed by himself",
        "event_date": "2027-01-24",
        "event_set": True,
        "version": version,
    }
    check(j.http.patch(plan, json=event), 200)
    _generate(j, plan, {"kind": "event_tracker"})
    _generate(j, plan, {"kind": "life_pathway", "area_id": journey.AREA})
    view = check(j.http.get(plan), 200)
    pathway = next(a for a in view["areas"] if a["area_id"] == journey.AREA)
    if not view.get("track_steps") or not pathway.get("life_pathway_milestones"):
        raise WalkFailed(f"transform's generations came back empty: {view}")
    if not view.get("completed_at"):
        raise WalkFailed("Transform isn't done after the plan and the event")


def release_everything(j: Journey) -> None:
    step("release: the observations, the first watch, then a new set")
    observations = f"{j.child}/observations"
    _generate(j, observations)
    first = check(j.http.get(observations), 200)["items"][0]["id"]
    watched = check(j.http.patch(observations, json={"watching": [first], "span": "2 weeks"}), 200)
    _generate(j, observations)
    again = check(j.http.get(observations), 200)
    # A new set replaces the last and clears what was watched; Release stays done.
    if again["watching"] or again["completed_at"] != watched["completed_at"]:
        raise WalkFailed(f"the regeneration didn't keep Release done: {again}")


def children(j: Journey) -> None:
    step("children: the list and a change")
    listed = check(j.http.get(f"{API}/children"), 200)
    if [c["id"] for c in listed] != [j.child_id]:
        raise WalkFailed(f"the list isn't the parent's one child: {listed}")
    changed = check(j.http.patch(j.child, json={"school": "Hillside Primary"}), 200)
    if changed["school"] != "Hillside Primary":
        raise WalkFailed(f"the change didn't stick: {changed}")

    step("children: the intros, each once, the same from any device")
    # Child view's Grow is already done (journey.child_view).
    if check(j.http.get(f"{j.child}/intros"), 200)["seen"] != ["kids_grow"]:
        raise WalkFailed("child view's intro isn't kept")
    for key in ("grow", "grow", "circles"):  # the second grow: another device, no change
        check(j.http.post(f"{j.child}/intros/{key}"), 200)
    seen = check(j.http.get(f"{j.child}/intros"), 200)["seen"]
    if seen != ["circles", "grow", "kids_grow"]:
        raise WalkFailed(f"the intros aren't each kept once, in order: {seen}")
    check(j.http.post(f"{j.child}/intros/connect"), 422)
    child = check(j.http.get(j.child), 200)
    if child["school"] != "Hillside Primary":
        raise WalkFailed(f"marking an intro changed the child: {child}")

    step("children: a report of AI content keeps where it was shown, never the text")
    report = {"section": "observations", "reason": "inaccurate", "item": "obs-1"}
    made = check(j.http.post(f"{j.child}/ai-reports", json=report), 201)
    check(j.http.post(f"{j.child}/ai-reports", json={**report, "text": "x"}), 422)
    with mongo() as client:
        kept = client["children"]["ai_reports"].find_one({"_id": made["id"]})
    if not kept or kept["child_id"] != j.child_id or kept["circle"] != "release":
        raise WalkFailed(f"the report isn't kept for the child: {kept}")


# ── shared ─────────────────────────────────────────────────────────────────────


def _tone() -> bytes:
    """One second of a 440 Hz tone, as a WAV recording."""
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(16000)
        frames = (int(8000 * math.sin(2 * math.pi * 440 * n / 16000)) for n in range(16000))
        out.writeframes(b"".join(struct.pack("<h", f) for f in frames))
    return buffer.getvalue()


def shared(j: Journey) -> None:
    step("shared: health, speech-to-text and the APK link")
    health = check(httpx.get(f"{GATEWAY}/api/health"), 200)
    if health.get("status") != "ok":
        raise WalkFailed(f"health: {health}")
    files = {"audio": ("voice.wav", _tone(), "audio/wav")}
    spoken = check(j.http.post(f"{API}/speech/transcriptions", files=files), 200)
    if "transcript" not in spoken:
        raise WalkFailed(f"no transcript: {spoken}")
    s3 = boto3.client(
        "s3", endpoint_url=MOTO_URL, region_name=REGION,
        aws_access_key_id="local", aws_secret_access_key="local",
    )  # fmt: skip
    key = f"{APK_PREFIX}app-release-e2e-{uuid.uuid4()}.apk"
    s3.put_object(Bucket=ASSETS_BUCKET, Key=key, Body=b"e2e apk")
    # What build-android-apk writes after each upload (APP-11 f).
    latest = f"{APK_PREFIX}latest.json"
    s3.put_object(Bucket=ASSETS_BUCKET, Key=latest, Body=json.dumps({"key": key}).encode())
    try:
        link = check(j.http.get(f"{API}/downloads/apk"), 200)
        if link["expires_in"] != 300 or link["filename"] != "superpower-android.apk":
            raise WalkFailed(f"the APK link: {link}")
        got = httpx.get(link["url"].replace("http://moto:5000", MOTO_URL))
        if got.status_code != 200 or not got.content:
            raise WalkFailed(f"the APK download -> {got.status_code}")
    finally:
        s3.delete_object(Bucket=ASSETS_BUCKET, Key=key)
        s3.delete_object(Bucket=ASSETS_BUCKET, Key=latest)


# ── export, lock and withdrawal ────────────────────────────────────────────────

EXPORT_PARTS = ("children", "onboarding", "discover", "grow", "transform", "release")


def export(j: Journey) -> None:
    step("users: the account export, every participant's part")
    exported = check(j.http.get(f"{API}/users/me/export"), 200)
    if exported["account"].get("_id", exported["account"].get("id")) != j.user_id:
        raise WalkFailed("the export is someone else's account")
    missing = [part for part in EXPORT_PARTS if part not in exported["services"]]
    if missing:
        raise WalkFailed(f"the export has no part from {missing}")
    if j.child_id not in json.dumps(exported["services"]["children"]):
        raise WalkFailed("the export's children part hasn't the child")


def locked(j: Journey) -> None:
    step("users.lock, then users.unlock: no sign-in or refresh while locked")
    users_command("lock", j.location, j.user_id)
    body = {"location": j.location, "email": j.email, "password": j.password}
    check(httpx.post(f"{SIGNIN}/signin", json=body), 401)
    refresh(j.tokens, expect=401)
    users_command("unlock", j.location, j.user_id)
    _signed_in(j)


def _children_left(user_id: str) -> int:
    with mongo() as client:
        return client["children"]["children"].count_documents({"user_id": user_id})


def ai_withdrawal(j: Journey) -> None:
    step("users: withdrawing the AI permission deletes nothing and asks for the step again")
    check(j.http.delete(f"{API}/users/me/consents/ai_processing"), 202)
    withdrawn = time.time()
    me = check(j.http.get(f"{API}/users/me"), 200)
    if me["onboarded"] or any(c["type"] == "ai_processing" for c in me["consents"]):
        raise WalkFailed(f"the account still has the AI permission: {me['consents']}")
    if _children_left(j.user_id) != 1:
        raise WalkFailed("withdrawing the AI permission deleted the child")
    # A token refreshed after it has no onboarded claim: every service refuses it.
    j.use(refresh(j.tokens))
    refused = check(j.http.get(j.child), 403)
    if refused["detail"]["code"] != "onboarding_required":
        raise WalkFailed(f"the child is still served after the withdrawal: {refused}")
    # As in withdrawal() below: a token from the withdrawal's own second can't be told apart.
    time.sleep(max(0.0, math.floor(withdrawn) + 1 - time.time()))
    j.use(journey.first_run(j.http, j.tokens))
    check(j.http.get(j.child), 200)


def withdrawal(j: Journey) -> None:
    step("users: withdrawing consent to the children's data purges them, keeps the account")
    check(j.http.delete(f"{API}/users/me/consents/child_data"), 202)
    withdrawn = time.time()
    poll(lambda: _children_left(j.user_id), lambda n: n == 0, "every child purged", 120)
    with mongo() as client:
        if client["children"]["ai_reports"].count_documents({"user_id": j.user_id}):
            raise WalkFailed("the purge left the child's AI reports")
    me = check(j.http.get(f"{API}/users/me"), 200)
    if me["onboarded"] or any(c["type"] == "child_data" for c in me["consents"]):
        raise WalkFailed(f"the account still has the consent: {me['consents']}")
    # A token issued before the withdrawal still says onboarded: children refuses it.
    body = {"name": journey.CHILD_NAME, "age": 8, "gender": "boy"}
    again = check(j.http.post(f"{API}/children", json=body), 403)
    if again["detail"]["code"] != "onboarding_required":
        raise WalkFailed(f"a child added after the withdrawal: {again}")

    step("users: the first-run step again, then a child can be added")
    # A token's `iat` is in whole seconds, so one from the withdrawal's own second can't be
    # told apart from an older one, and children refuses it (withdrawals.py). A parent takes
    # longer than that to consent again; the walk waits for the next second.
    time.sleep(max(0.0, math.floor(withdrawn) + 1 - time.time()))
    j.use(refresh(j.tokens))
    j.use(journey.first_run(j.http, j.tokens))
    check(j.http.post(f"{API}/children", json=body), 201)


# ── the walk ───────────────────────────────────────────────────────────────────


def walk_everything() -> Journey:
    j = journey.start()
    account(j)
    onboarding_and_discover(j)
    for part in (grow_everything, transform_everything, release_everything):
        part(j)
    journey.connect(j)
    journey.child_view(j)
    for part in (children, shared, export, locked, ai_withdrawal, withdrawal):
        part(j)
    return j


def main() -> int:
    try:
        walk_everything()
    except WalkFailed as exc:
        print(f"!! {exc}")
        return 1
    print("\nFULL JOURNEY PASSED: every endpoint answered as it should")
    return 0


if __name__ == "__main__":
    sys.exit(main())
