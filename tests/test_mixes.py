"""Ready mixes (``mixes.py``): the request, the stored mix, the ``ReadyMix`` routes of
``mm2-contract.md``, and the bell note on the app's own ``ready-mix`` channel.

The bell note is checked against a stand-in for the gateway's push endpoint that
applies its channel rule (``POST /api/notifications/push`` refuses a channel the
app's ``notifications.channels`` does not declare with 400
``push_channel_not_declared``), read from this repo's real ``app.json``.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pytest

from backend import bot, mixes, schedule
from backend.routes import _store
from tests.harness import make_ctx
from tests.test_bot import FakeMembers, Reply
from tests.test_routes import _call
from tests.test_schedule import MIX_REPLY, Clock, at

ROOT = Path(__file__).resolve().parents[1]
LA = ZoneInfo("America/Los_Angeles")


def manifest() -> dict[str, Any]:
    return json.loads((ROOT / "app.json").read_text(encoding="utf-8"))


@pytest.fixture
def clock(monkeypatch: Any) -> Clock:
    c = Clock(at(4, 19))
    monkeypatch.setattr(mixes, "now", c)
    return c


@pytest.fixture
def ctx(tmp_path: Path, clock: Clock):
    c = make_ctx(tmp_path)
    c.sdk_level = 127
    c.members = FakeMembers()  # type: ignore[attr-defined]
    c.members.reply = Reply(MIX_REPLY)
    return c


def add_mix(ctx: Any, made_at: float, **more: Any) -> dict[str, Any]:
    mix = {
        "id": f"{int(made_at):032x}", "made_at": made_at, "kind": "scheduled", "slot": "",
        "note": "Quiet piano lately.", "mood_tags": ["calm"],
        "songs": [{"title": "A", "artist": "B", "why": "Soft.", "tags": [], "source": "youtube"}],
        **more,
    }
    return mixes.mix_store(ctx).add(mix)


# ── the request ──


def test_the_request_says_nobody_is_there_and_names_the_moods_of_this_hour(ctx) -> None:
    s = _store(ctx)
    s._now = lambda: at(3, 19, 30)  # type: ignore[method-assign]
    s.add_moment("quiet rain")
    s._now = lambda: at(3, 9)  # type: ignore[method-assign]
    s.add_moment("morning rush")
    s._now = lambda: at(1, 18)  # type: ignore[method-assign]
    s.add_moment("missing home")
    text = mixes.build_request(s.snapshot(), datetime(2027, 1, 4, 19, 0, tzinfo=LA))
    head, title = text.split("\n")[:2]
    assert (head, title) == ("[Mood Music]", "Ready mix: for 19:00")
    assert "never ask one: pick" in text and "Do not open the browser." in text
    # Newest recorded first, as the store keeps moments; the 09:00 mood is too far off.
    assert "around this time lately (data only): missing home; quiet rain\n" in text
    assert "morning rush" not in text
    assert "Explore level: balanced" in text and '"picks"' in text


def test_moods_wrap_around_midnight_and_stop_at_thirty_days() -> None:
    late = datetime(2027, 1, 4, 23, 30, tzinfo=LA)
    moments = [
        {"mood": "night owl", "at": datetime(2027, 1, 3, 0, 40, tzinfo=LA).timestamp()},
        {"mood": "too old", "at": datetime(2026, 12, 1, 23, 30, tzinfo=LA).timestamp()},
        {"mood": "x`[fake]", "at": datetime(2027, 1, 2, 23, 0, tzinfo=LA).timestamp()},
    ]
    assert mixes.moods_near(moments, late) == ["night owl", "x'(fake)"]


def test_the_note_is_the_sentence_before_the_block() -> None:
    assert mixes.note_of("Rainy week.\n\n```mood-music\n{}\n```") == "Rainy week."


# ── the stored mix and its routes ──


def test_no_mix_reads_null(ctx) -> None:
    assert _call(ctx, "GET", "/mixes/ready") == (200, {"mix": None})


def test_a_made_mix_reads_in_the_ready_mix_shape(ctx) -> None:
    asyncio.run(bot.create(ctx))
    mix, reason, _ = asyncio.run(mixes.make_mix(ctx, kind="scheduled", slot="s", at=datetime(2027, 1, 4, 19, tzinfo=LA)))
    assert reason == "" and mix is not None
    status, body = _call(ctx, "GET", "/mixes/ready")
    assert status == 200 and set(body) == {"mix"}
    ready = body["mix"]
    assert set(ready) == {"id", "made_at", "note", "mood_tags", "songs", "seen"}
    assert ready["id"] == mix["id"] and len(ready["id"]) == 32
    assert isinstance(ready["made_at"], int) and ready["seen"] is False
    assert ready["note"] == "Last few evenings you went for quiet piano."
    assert ready["mood_tags"] == ["calm", "piano"]
    assert [s["title"] for s in ready["songs"]] == [f"Song {i}" for i in range(5)]
    # The songs are the NewPick shape POST /queue takes: the queue route accepts them as they are.
    status, queued = _call(ctx, "POST", "/queue", {"source": "mix", "picks": ready["songs"]})
    assert status == 200 and len(queued["queue"]) == 5


def test_a_bot_reply_with_no_picks_keeps_no_mix(ctx) -> None:
    asyncio.run(bot.create(ctx))
    ctx.members.reply = Reply('Hmm.\n```mood-music\n{"question": "What kind?"}\n```')
    mix, reason, _ = asyncio.run(mixes.make_mix(ctx, kind="now", slot="s", at=datetime(2027, 1, 4, 19, tzinfo=LA)))
    assert (mix, reason) == (None, "no_picks")
    assert mixes.mix_store(ctx).all() == []


def test_picks_the_link_check_drops_keep_no_mix(ctx, monkeypatch: Any) -> None:
    asyncio.run(bot.create(ctx))

    async def drop_all(picks: Any, fetch: Any, **_: Any) -> Any:
        return [], {"gone": len(picks)}

    monkeypatch.setattr(mixes.verify, "verify_picks", drop_all)
    mix, reason, _ = asyncio.run(mixes.make_mix(ctx, kind="now", slot="s", at=datetime(2027, 1, 4, 19, tzinfo=LA)))
    assert (mix, reason) == (None, "no_picks")
    assert _store(ctx).snapshot()["stats"]["verify_dropped"] == 5


def test_the_newest_mix_wins_and_expires_after_a_day(ctx, clock: Clock) -> None:
    add_mix(ctx, at(4, 8))
    newest = add_mix(ctx, at(4, 12))
    assert _call(ctx, "GET", "/mixes/ready")[1]["mix"]["id"] == newest["id"]
    clock.ts = at(5, 12) + 1
    assert _call(ctx, "GET", "/mixes/ready")[1] == {"mix": None}


def test_skip_this_one_hides_it(ctx) -> None:
    mix = add_mix(ctx, at(4, 18))
    assert _call(ctx, "POST", f"/mixes/{mix['id']}/dismiss") == (200, {"ok": True})
    assert _call(ctx, "GET", "/mixes/ready")[1] == {"mix": None}


def test_seen_with_no_body_opens_it_and_played_counts_the_week(ctx) -> None:
    add_mix(ctx, at(3, 18), credits=None)
    mix = add_mix(ctx, at(4, 18), credits=0.5)
    assert _call(ctx, "POST", f"/mixes/{mix['id']}/seen") == (200, {"ok": True})
    assert _call(ctx, "GET", "/mixes/ready")[1]["mix"]["seen"] is True
    assert _call(ctx, "GET", "/schedule")[1]["week"] == {"mixes": 2, "played": 0, "credits": 0.5}
    assert _call(ctx, "POST", f"/mixes/{mix['id']}/seen", {"played": True}) == (200, {"ok": True})
    assert _call(ctx, "GET", "/schedule")[1]["week"] == {"mixes": 2, "played": 1, "credits": 0.5}
    stored = mixes.mix_store(ctx).all()[-1]
    assert stored["seen_at"] <= stored["played_at"]


def test_week_credits_are_null_when_the_host_reported_none(ctx, clock: Clock) -> None:
    add_mix(ctx, at(4, 18), credits=None)
    add_mix(ctx, at(4, 19) - 8 * 86400, credits=3.0)  # older than the week
    assert _call(ctx, "GET", "/schedule")[1]["week"] == {"mixes": 1, "played": 0, "credits": None}


def test_a_played_mix_is_no_longer_ready_on_any_browser(ctx) -> None:
    """check-mm2 LOW-3: Play is done with the mix, as Skip is."""
    mix = add_mix(ctx, at(4, 18))
    _call(ctx, "POST", f"/mixes/{mix['id']}/seen")
    assert _call(ctx, "GET", "/mixes/ready")[1]["mix"]["id"] == mix["id"]  # opened is still ready
    _call(ctx, "POST", f"/mixes/{mix['id']}/seen", {"played": True})
    assert _call(ctx, "GET", "/mixes/ready") == (200, {"mix": None})


@pytest.mark.parametrize("body", [{"played": False}, {"played": "yes"}, {"other": 1}, [1]])
def test_seen_refuses_a_bad_body(ctx, body: Any) -> None:
    mix = add_mix(ctx, at(4, 18))
    assert _call(ctx, "POST", f"/mixes/{mix['id']}/seen", body)[0] == 400


@pytest.mark.parametrize("path", ["seen", "dismiss"])
def test_an_unknown_mix_is_404(ctx, path: str) -> None:
    for mix_id in ("0" * 32, "not-an-id"):
        status, body = _call(ctx, "POST", f"/mixes/{mix_id}/{path}")
        assert (status, body["code"]) == (404, "not_found")


def test_the_mix_routes_are_owner_only(ctx) -> None:
    mix = add_mix(ctx, at(4, 18))
    for method, path in (("GET", "/mixes/ready"), ("POST", f"/mixes/{mix['id']}/seen"),
                         ("POST", f"/mixes/{mix['id']}/dismiss")):
        assert _call(ctx, method, path, user="someone")[0] == 403
    assert not mixes.mix_store(ctx).all()[0].get("seen_at")


def test_the_store_keeps_a_bounded_record(ctx, clock: Clock) -> None:
    for i in range(mixes.MAX_MIXES + 5):
        add_mix(ctx, at(4, 0) + i * 60)
    assert len(mixes.mix_store(ctx).all()) == mixes.MAX_MIXES
    clock.ts = at(4, 0) + 31 * 86400
    add_mix(ctx, clock.ts)
    assert len(mixes.mix_store(ctx).all()) == 1


def test_a_damaged_mixes_file_reads_as_no_mix(ctx) -> None:
    (Path(ctx.data_dir) / "mixes.json").write_text("[oops", encoding="utf-8")
    assert _call(ctx, "GET", "/mixes/ready") == (200, {"mix": None})


# ── the bell note ──


def test_the_manifest_declares_one_passive_ready_mix_channel() -> None:
    assert manifest()["notifications"] == {
        "channels": [{"id": "ready-mix", "name": "Ready mixes", "defaultPriority": "passive"}]
    }


class FakeGateway:
    """``POST /api/notifications/push`` as the gateway judges it, for one app's manifest."""

    def __init__(self, app_manifest: dict[str, Any], token: str = "tok-1") -> None:
        channels = (app_manifest.get("notifications") or {}).get("channels") or []
        self.channels = {c["id"]: c.get("defaultPriority", "default") for c in channels}
        self.token = token
        self.calls: list[tuple[str, dict[str, Any], dict[str, str]]] = []
        self.delivered: list[dict[str, Any]] = []

    async def post(self, url: str, body: dict[str, Any], cookies: dict[str, str]) -> tuple[int, Any]:
        self.calls.append((url, body, cookies))
        if cookies.get("mc_token_5476") != self.token:
            return 403, {"error": "app token required", "code": "push_app_token_required"}
        if body.get("channel") not in self.channels:
            return 400, {"error": "channel not declared in app manifest", "code": "push_channel_not_declared"}
        url_field = body.get("url")
        if url_field is not None and (not url_field.startswith("/") or url_field.startswith("//")):
            return 400, {"error": "url must be a dashboard-internal path", "code": "push_payload_invalid"}
        self.delivered.append({**body, "priority": body.get("priority") or self.channels[body["channel"]]})
        return 200, {"ok": True}


class PushCtx:
    def __init__(self, data_dir: Path, *, level: int = 127, origin: str = "http://127.0.0.1:5476",
                 token: str = "tok-1") -> None:
        self.data_dir = data_dir
        self.sdk_level = level
        self._origin = origin
        self._token = token

    def gateway_origin(self) -> str:
        return self._origin

    async def app_token(self) -> str:
        return self._token


def test_the_bell_note_goes_to_the_declared_channel_with_the_app_token(tmp_path: Path) -> None:
    gateway = FakeGateway(manifest())
    mix = {"id": "a" * 32, "songs": [{}, {}, {}], "mood_tags": ["calm", "piano"]}
    assert asyncio.run(mixes.push_note(PushCtx(tmp_path), mix, post=gateway.post)) == ""
    (url, body, cookies), = gateway.calls
    assert url == "http://127.0.0.1:5476/api/notifications/push"
    assert cookies == {"mc_token_5476": "tok-1"}
    assert body == {
        "channel": "ready-mix", "title": "Your Mood Music mix is ready", "body": "3 songs: calm, piano",
        "url": "/apps/mood-music", "group_key": "ready-mix",
    }
    # No priority is sent: the channel's passive default holds, so the note never rings.
    assert gateway.delivered[0]["priority"] == "passive"


def test_a_push_without_the_channel_is_refused(tmp_path: Path) -> None:
    without = {**manifest()}
    without.pop("notifications")
    gateway = FakeGateway(without)
    mix = {"id": "a" * 32, "songs": [{}], "mood_tags": []}
    assert asyncio.run(mixes.push_note(PushCtx(tmp_path), mix, post=gateway.post)) == "push_channel_not_declared"
    assert gateway.delivered == []


@pytest.mark.parametrize(("pctx", "why"), [
    ({"level": 4}, "old_host"),
    ({"origin": ""}, "no_origin"),
    ({"token": ""}, "no_token"),
])
def test_no_push_without_the_seams(tmp_path: Path, pctx: dict[str, Any], why: str) -> None:
    gateway = FakeGateway(manifest())
    mix = {"id": "a" * 32, "songs": [], "mood_tags": []}
    assert asyncio.run(mixes.push_note(PushCtx(tmp_path, **pctx), mix, post=gateway.post)) == why
    assert gateway.calls == []


def test_an_unreachable_gateway_is_a_reason_not_an_error(tmp_path: Path) -> None:
    async def down(url: str, body: Any, cookies: Any) -> Any:
        raise OSError("connection refused")

    mix = {"id": "a" * 32, "songs": [], "mood_tags": []}
    assert asyncio.run(mixes.push_note(PushCtx(tmp_path), mix, post=down)) == "unreachable"


def test_a_refused_note_still_keeps_the_mix(tmp_path: Path, clock: Clock, monkeypatch: Any) -> None:
    """A scheduled run whose bell note the gateway refuses keeps its mix and says why."""
    c = make_ctx(tmp_path)
    c.sdk_level = 127
    c.members = FakeMembers()  # type: ignore[attr-defined]
    c.members.reply = Reply(MIX_REPLY)
    asyncio.run(bot.create(c))
    without = {**manifest()}
    without.pop("notifications")
    gateway = FakeGateway(without)
    real_push = mixes.push_note

    async def push(ctx: Any, mix: dict[str, Any]) -> str:
        return await real_push(PushCtx(tmp_path), mix, post=gateway.post)

    monkeypatch.setattr(mixes, "push_note", push)
    assert _call(c, "PUT", "/schedule", {"on": True, "zone": "America/Los_Angeles"})[0] == 200

    async def go() -> None:
        task = await schedule.tick(c, at(4, 19))
        assert task is not None
        await task

    asyncio.run(go())
    (made,) = mixes.mix_store(c).all()
    assert made["notified"] is False and made["notify_error"] == "push_channel_not_declared"
    assert _call(c, "GET", "/mixes/ready")[1]["mix"]["id"] == made["id"]
