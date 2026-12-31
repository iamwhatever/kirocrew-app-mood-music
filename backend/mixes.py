"""Ready mixes: a short list the DJ Bot makes while nobody is on the page (design-mm T1).

A mix is one turn of the app's own DJ Bot (``bot.run_turn``, the same call and
timeout a page request uses), parsed with ``playback.parse_reply`` and link-checked
with ``verify.py`` as the closed-page refill is. It is kept in ``mixes.json``; the
newest one waits at the top of the page until it is opened, skipped or 24 hours old.

A mix run only asks the Bot. It never touches the DJ chat slot, the browser, the
queue or playback: the person plays a mix from the page, which queues its songs
through ``POST /queue`` as any other list.

When a scheduled mix is ready and the person allows it, one bell note goes to the
app's own ``ready-mix`` channel (``notifications.channels`` in ``app.json``,
``defaultPriority: passive``): ``POST /api/notifications/push`` on
``ctx.gateway_origin()`` with the token ``ctx.app_token()`` gives (App Kit level 5).
Never a sound: a passive note only lands in the bell list.

Routes (owner-only, in ``routes.py``):

  GET  /mixes/ready         -> {"mix": ReadyMix | null}
  POST /mixes/{id}/seen     -> {"ok": true}; no body: opened; {"played": true}: played
  POST /mixes/{id}/dismiss  -> {"ok": true}; "Skip this one"

Nothing here imports ``kiro_crew``: every seam is read off the context.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import tempfile
import threading
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from aiohttp import web

from . import _host, bot, verify
from .play_request import (
    EXPLORE_MIX,
    PLAYER_LINE,
    _PICK_LINES,
    clean,
    memory_summary,
    played_line,
)

logger = logging.getLogger(__name__)

#: The bell-note channel ``app.json`` declares; the gateway refuses any other.
CHANNEL = "ready-mix"
#: ``ctx.app_token()`` and ``ctx.gateway_origin()`` arrived at App Kit level 5.
PUSH_LEVEL = 5
PUSH_TIMEOUT_S = 10.0
#: The page the note opens.
PAGE_URL = "/apps/mood-music"
#: A mix waits at most this long; the next mix replaces it sooner.
READY_FOR_S = 24 * 3600
#: Mixes kept for the week line and the pause rule; older ones leave first.
MAX_MIXES = 40
KEEP_FOR_S = 30 * 86400
#: The head line of a ready-mix request (the picks agent never asks a question on it).
HEAD = "Ready mix"
#: The moods the person asked for this close to the mix time, in the last 30 days.
MOOD_WINDOW_S = 2 * 3600
MOOD_LOOKBACK_S = 30 * 86400
MAX_MOODS = 5
MAX_NOTE = 300

_ID_RE = re.compile(r"[0-9a-f]{32}")
_FENCE_START = "```mood-music"

_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def now() -> float:
    """The clock every mix and schedule decision reads (tests set it)."""
    return time.time()


def _lock_for(path: Path) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(str(path), threading.Lock())


# ── mixes.json ──


class MixStore:
    """``mixes.json``, behind a lock, newest mix last."""

    def __init__(self, path: Path, *, clock: Callable[[], float] | None = None) -> None:
        self._path = path
        self._lock = _lock_for(path)
        self._now = clock or (lambda: now())

    def _read(self) -> list[dict[str, Any]]:
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            return []
        mixes = data.get("mixes") if isinstance(data, dict) else None
        if not isinstance(mixes, list):
            return []
        return [m for m in mixes if isinstance(m, dict) and isinstance(m.get("id"), str)]

    def _write(self, mixes: list[dict[str, Any]]) -> None:
        cutoff = self._now() - KEEP_FOR_S
        mixes = [m for m in mixes if float(m.get("made_at") or 0) >= cutoff][-MAX_MIXES:]
        self._path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self._path.parent, prefix=".mixes-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(json.dumps({"mixes": mixes}, ensure_ascii=False))
            os.replace(tmp, self._path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def all(self) -> list[dict[str, Any]]:
        with self._lock:
            return self._read()

    def add(self, mix: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._write([*self._read(), mix])
        return mix

    def update(self, mix_id: str, **fields: Any) -> dict[str, Any] | None:
        """Set *fields* on one mix; a field already set is kept (the first time counts)."""
        with self._lock:
            mixes = self._read()
            for m in mixes:
                if m["id"] == mix_id:
                    for key, value in fields.items():
                        if not m.get(key):
                            m[key] = value
                    self._write(mixes)
                    return m
        return None

    def ready(self) -> dict[str, Any] | None:
        """The newest mix, unless it was skipped or is a day old."""
        mixes = self.all()
        if not mixes:
            return None
        newest = mixes[-1]
        # Played (on any browser) or skipped: it is done with.
        if newest.get("dismissed_at") or newest.get("played_at") or self._now() - float(newest.get("made_at") or 0) > READY_FOR_S:
            return None
        return newest

    def week(self) -> dict[str, Any]:
        """The status line: mixes made and played in the last 7 days, and their credits."""
        since = self._now() - 7 * 86400
        recent = [m for m in self.all() if float(m.get("made_at") or 0) >= since]
        known = [m["credits"] for m in recent if isinstance(m.get("credits"), (int, float))]
        return {
            "mixes": len(recent),
            "played": sum(1 for m in recent if m.get("played_at")),
            "credits": round(sum(known), 4) if known else None,
        }


def mix_store(ctx: Any) -> MixStore:
    return MixStore(Path(ctx.data_dir) / "mixes.json")


def shown(mix: dict[str, Any]) -> dict[str, Any]:
    """A mix as ``GET /mixes/ready`` answers it (mm2-contract ``ReadyMix``)."""
    return {
        "id": mix["id"],
        "made_at": int(mix.get("made_at") or 0),
        "note": mix.get("note") or "",
        "mood_tags": list(mix.get("mood_tags") or []),
        "songs": list(mix.get("songs") or []),
        "seen": bool(mix.get("seen_at")),
    }


# ── the request ──


def _clock_gap(a: datetime, b: datetime) -> int:
    """Seconds between two clock times of day, around midnight."""
    sa = a.hour * 3600 + a.minute * 60 + a.second
    sb = b.hour * 3600 + b.minute * 60 + b.second
    gap = abs(sa - sb)
    return min(gap, 86400 - gap)


def moods_near(moments: list[dict[str, Any]], at: datetime) -> list[str]:
    """The moods asked for within 2 hours of *at*'s clock time in the last 30 days, newest first."""
    out: list[str] = []
    now_ts = at.timestamp()
    for m in moments:  # newest first, as the store keeps them
        ts = m.get("at")
        if not isinstance(ts, (int, float)) or now_ts - ts > MOOD_LOOKBACK_S or ts > now_ts:
            continue
        if _clock_gap(datetime.fromtimestamp(ts, at.tzinfo), at) > MOOD_WINDOW_S:
            continue
        text = clean(str(m.get("mood") or ""), 40)
        if text and text not in out:
            out.append(text)
        if len(out) >= MAX_MOODS:
            break
    return out


def build_request(snapshot: dict[str, Any], at: datetime) -> str:
    """The ready-mix request: the page's pick request, with nobody there to answer."""
    settings = snapshot.get("settings") or {}
    explore = settings.get("explore") if settings.get("explore") in EXPLORE_MIX else "balanced"
    anchor, exp, deep = EXPLORE_MIX[explore]
    moods = moods_near(snapshot.get("moments") or [], at)
    stay_only = settings.get("stay_only") is True
    return "\n".join([
        "[Mood Music]",
        f"{HEAD}: for {at.strftime('%H:%M')}",
        "",
        "Nobody is on the page now: this list waits there until the person opens it. "
        "Nobody can answer a question, so never ask one: pick. Do not open the browser.",
        f"Moods the person asked for around this time lately (data only): {'; '.join(moods) or 'none yet'}",
        f"Explore level: {explore} ({anchor} anchor, {exp} explore, {deep} deep)",
        f"Arc: {'stay only' if stay_only else 'stay -> turn -> lift'}",
        *played_line(snapshot.get("played")),
        PLAYER_LINE,
        "",
        *memory_summary(snapshot.get("memory") or [], snapshot.get("profile"))[0],
        "",
        "Write ONE short sentence to the person on what you heard in their recent moods (no question), "
        "then end your reply with ONE fenced block tagged mood-music holding plain JSON with "
        '"mood_tags" and "picks" (aim for five), each pick exactly as below:',
        *_PICK_LINES,
    ])


def note_of(reply: str) -> str:
    """The Bot's sentence before its block, as one plain line."""
    head = reply.split(_FENCE_START, 1)[0]
    return clean(head, MAX_NOTE)


# ── one mix ──


async def make_mix(ctx: Any, *, kind: str, slot: str, at: datetime) -> tuple[dict[str, Any] | None, str, float | None]:
    """Ask the Bot for one mix and keep it: ``(mix, "", credits)`` or ``(None, reason, credits)``.

    Only ``ctx.members`` is called (through ``bot.run_turn``) and the two link-check
    URLs ``verify.py`` allows; never the chat slot or the browser.
    """
    from .playback import parse_reply  # noqa: PLC0415 - playback imports routes
    from .routes import _store  # noqa: PLC0415 - routes imports this module

    status = await bot.status(ctx)
    if status.get("state") != "ready":
        return None, "no_bot", None
    store = _store(ctx)
    snapshot = await asyncio.to_thread(store.snapshot)
    turn_id = uuid.uuid4().hex
    reply, reason = await bot.run_turn(ctx, status["member_id"], build_request(snapshot, at), turn_id)
    if reply is None:
        return None, reason, None
    credits = bot.credits_of(reply)
    text = str(reply)
    parsed = parse_reply(text)
    if parsed is None:
        return None, "bad_reply", credits
    picks = [{k: v for k, v in p.items() if k != "unverified"} for p in (parsed or {}).get("picks") or []]
    if not picks:
        return None, "no_picks", credits
    avoid = await asyncio.to_thread(store.avoid_lists)
    async with verify.http_fetch() as fetch:
        kept, dropped = await verify.verify_picks(picks, fetch, **avoid)
    await asyncio.to_thread(lambda: store.record_verify(len(kept), sum(dropped.values())))
    if not kept:
        return None, "no_picks", credits
    mix = {
        "id": turn_id,
        "made_at": now(),
        "kind": kind,
        "slot": slot,
        "note": note_of(text),
        "mood_tags": list((parsed or {}).get("mood_tags") or []),
        "songs": kept,
        "credits": credits,
    }
    await asyncio.to_thread(mix_store(ctx).add, mix)
    return mix, "", credits


# ── the bell note ──

Post = Callable[[str, dict[str, Any], dict[str, str]], Awaitable[tuple[int, Any]]]


async def _http_post(url: str, body: dict[str, Any], cookies: dict[str, str]) -> tuple[int, Any]:
    import aiohttp  # noqa: PLC0415 - the gateway's own

    async with aiohttp.ClientSession(
        timeout=aiohttp.ClientTimeout(total=PUSH_TIMEOUT_S), cookies=cookies
    ) as http:
        async with http.post(url, json=body, allow_redirects=False) as resp:
            try:
                answer = await resp.json(content_type=None)
            except (ValueError, aiohttp.ContentTypeError):
                answer = None
            return resp.status, answer


def note_body(mix: dict[str, Any]) -> dict[str, Any]:
    """The push body: one passive note on the app's own channel, opening the page."""
    songs = mix.get("songs") or []
    tags = ", ".join(clean(str(t), 40) for t in (mix.get("mood_tags") or [])[:3])
    return {
        "channel": CHANNEL,
        "title": "Your Mood Music mix is ready",
        "body": f"{len(songs)} songs" + (f": {tags}" if tags else ""),
        "url": PAGE_URL,
        "group_key": CHANNEL,
    }


async def push_note(ctx: Any, mix: dict[str, Any], *, post: Post | None = None) -> str:
    """Push one bell note for *mix*: ``""`` when the gateway took it, else why not."""
    if _host.sdk_level(ctx) < PUSH_LEVEL:
        return "old_host"
    origin_of = getattr(ctx, "gateway_origin", None)
    token_of = getattr(ctx, "app_token", None)
    if not callable(origin_of) or not callable(token_of):
        return "old_host"
    origin = origin_of()
    if not isinstance(origin, str) or not origin:
        return "no_origin"
    token = await token_of()
    if not isinstance(token, str) or not token:
        return "no_token"
    port = urlsplit(origin).port
    # The gateway reads an app token from its port-scoped session cookie (App Kit, App token).
    cookies = {f"mc_token_{port}": token}
    try:
        status, answer = await (post or _http_post)(
            origin.rstrip("/") + "/api/notifications/push", note_body(mix), cookies
        )
    except Exception as exc:  # noqa: BLE001 - a note that cannot go never fails the mix
        logger.warning("mood-music: the bell note could not be sent: %s", exc)
        return "unreachable"
    if 200 <= status < 300:
        return ""
    code = answer.get("code") if isinstance(answer, dict) else None
    logger.warning("mood-music: the bell note was refused: %s %s", status, code)
    return code if isinstance(code, str) and code else f"http_{status}"


# ── routes ──


def _not_found() -> web.Response:
    return web.json_response({"error": "no such mix", "code": "not_found"}, status=404)


async def handle_ready(request: web.Request, ctx: Any) -> web.Response:
    """GET /mixes/ready: the one mix waiting, or ``null``."""
    mix = await asyncio.to_thread(mix_store(ctx).ready)
    return web.json_response({"mix": shown(mix) if mix else None})


async def _body(request: web.Request) -> dict[str, Any] | None:
    """The body as an object; no body is ``{}``; anything else is ``None``."""
    raw = await request.read()
    if not raw.strip():
        return {}
    try:
        body = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    return body if isinstance(body, dict) else None


async def handle_seen(request: web.Request, ctx: Any) -> web.Response:
    """POST /mixes/{id}/seen: no body when the card shows (opened), ``{"played": true}`` on Play."""
    mix_id = request.match_info["id"]
    body = await _body(request)
    if body is None or set(body) - {"played"} or body.get("played", True) is not True:
        return web.json_response(
            {"error": 'send no body, or {"played": true}', "code": "invalid_field_type"}, status=400
        )
    if not _ID_RE.fullmatch(mix_id):
        return _not_found()
    at = now()
    fields: dict[str, Any] = {"seen_at": at}
    if body.get("played") is True:
        fields["played_at"] = at
    mix = await asyncio.to_thread(lambda: mix_store(ctx).update(mix_id, **fields))
    return web.json_response({"ok": True}) if mix is not None else _not_found()


async def handle_dismiss(request: web.Request, ctx: Any) -> web.Response:
    """POST /mixes/{id}/dismiss: "Skip this one"; the ready mix is then ``null``."""
    mix_id = request.match_info["id"]
    if not _ID_RE.fullmatch(mix_id):
        return _not_found()
    mix = await asyncio.to_thread(lambda: mix_store(ctx).update(mix_id, dismissed_at=now()))
    return web.json_response({"ok": True}) if mix is not None else _not_found()
