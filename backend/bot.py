"""The DJ Bot: the page's song picks, run as turns of this app's own Bot (``ctx.members``).

The person makes the Bot once, with the page's "Make a Bot" button (``POST /bot``):
``ctx.members.create(..., agent="mood-music-picks")`` (App Kit level 63) puts the picks
agent (``agents/picks.json``) on an ordinary Bot of the person's crew, and its
``member_id`` is kept in ``bot.json`` and reused after. Nothing makes a Bot unasked.

A pick request then goes to ``POST /bot/ask``, which runs one turn of that Bot
(``ctx.members.run``) in the background and answers a turn id at once; the page reads
the turn with ``GET /bot/turns/{id}`` and hands its reply to the same parse and check
flow a reply from the chat goes through. A turn that times out, is refused or fails
is ``failed``, and the page sends the same request on the DJ's chat instead.

Only picks go here. Playing, refilling and the song-end wake-up stay on the DJ's hidden
chat (``buddy.py``): the app's ``browserSites`` grant and the media-ended hook key on
that chat, and a Bot turn has neither (KiroCrew spike S0, Q5). So the picks agent
switches the browser off, with shell, files and every Kiro Crew server.

Each Bot turn starts fresh: the page sends the last few lines of the conversation it
shows (``before``), and they go into the request as data. Without the grant
(``ctx.members`` is ``None``), on a host below level 63, or before the Bot is made,
nothing here runs and the page uses the chat as before.

Nothing here imports ``kiro_crew``: the seam is read off the context.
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
from pathlib import Path
from typing import Any

from aiohttp import web

from . import _host
from .buddy import MAX_MESSAGE

logger = logging.getLogger(__name__)

#: The picks agent the Bot is made on (``agents/picks.json``).
BOT_AGENT = "mood-music-picks"
#: The Bot's name, and the next ones tried when the person already has a Bot by it.
BOT_NAMES = ("Mood Music Bot", "Mood Music Bot 2", "Mood Music Bot 3")
BOT_DESCRIPTION = (
    "Picks songs for the Mood Music app. Use it from the Mood Music page: "
    "its own chat has none of the app's data."
)
#: ``ctx.members`` arrived at level 36; ``create(..., agent=)`` at level 63.
MEMBERS_LEVEL = 36
AGENT_LEVEL = 63
#: A pick turn longer than this is cut, and the page asks the chat instead.
#: shortcut: one fixed limit; tune it from the turns' ``elapsed_ms`` in ``stats``.
RUN_TIMEOUT_S = 120
#: Bot exchanges kept for the page's record, newest last.
MAX_KEPT = 30
#: A kept reply longer than this is cut (a reply the page reads is far shorter).
MAX_REPLY = 20_000
#: The conversation lines the page may send along, and how long each may be.
MAX_BEFORE = 8
MAX_BEFORE_CHARS = 600
#: Finished turns the page has not read yet, kept this long in memory.
TURN_TTL_S = 600
MAX_LIVE_TURNS = 20

_TURN_ID_RE = re.compile(r"[0-9a-f]{32}")
#: Collapsed out of a ``before`` line: a line break or a fence could fake a section.
_BEFORE_BAD_RE = re.compile(r"[\x00-\x1f\x7f\u2028\u2029`]+")

_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def _lock_for(path: Path) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(str(path), threading.Lock())


# ── bot.json: the Bot's id and its finished exchanges ──


def _empty() -> dict[str, Any]:
    return {"member_id": "", "name": "", "turns": [], "asked": {}}


class BotStore:
    """``bot.json``, behind a lock."""

    def __init__(self, path: Path) -> None:
        self._path = path
        self._lock = _lock_for(path)

    def _read(self) -> dict[str, Any]:
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return _empty()
        except ValueError:
            data = None
        doc = _empty()
        if not isinstance(data, dict):
            return doc
        for key in ("member_id", "name"):
            if isinstance(data.get(key), str):
                doc[key] = data[key]
        turns = data.get("turns") if isinstance(data.get("turns"), list) else []
        doc["turns"] = [t for t in turns if isinstance(t, dict)][-MAX_KEPT:]
        asked = data.get("asked")
        if isinstance(asked, dict) and isinstance(asked.get("id"), str) and isinstance(asked.get("message"), str):
            doc["asked"] = {"id": asked["id"], "message": asked["message"]}
        return doc

    def _write(self, doc: dict[str, Any]) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self._path.parent, prefix=".bot-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(doc, ensure_ascii=False))
            os.replace(tmp, self._path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def read(self) -> dict[str, Any]:
        with self._lock:
            return self._read()

    def set_member(self, member_id: str, name: str) -> None:
        with self._lock:
            doc = self._read()
            doc["member_id"], doc["name"] = member_id, name
            self._write(doc)

    def set_asked(self, turn_id: str, message: str) -> None:
        """The newest pick request, kept so a turn lost to a restart is asked of the chat."""
        with self._lock:
            doc = self._read()
            doc["asked"] = {"id": turn_id, "message": message}
            self._write(doc)

    def asked(self, turn_id: str) -> str:
        """The request of *turn_id* when it is the newest one kept, else ``""``."""
        asked = self.read()["asked"]
        return asked["message"] if asked.get("id") == turn_id else ""

    def add_turn(self, turn: dict[str, Any]) -> None:
        with self._lock:
            doc = self._read()
            doc["turns"] = [*doc["turns"], turn][-MAX_KEPT:]
            self._write(doc)


def bot_store(ctx: Any) -> BotStore:
    return BotStore(Path(ctx.data_dir) / "bot.json")


# ── what the host offers ──


def _members(ctx: Any) -> Any:
    return getattr(ctx, "members", None)


def host_state(ctx: Any) -> str:
    """``old_host``, ``not_approved`` (no grant: ``ctx.members`` is ``None``) or ``ok``."""
    level = _host.sdk_level(ctx)
    if level < MEMBERS_LEVEL:
        return "old_host"
    if _members(ctx) is None:
        return "not_approved"
    return "ok" if level >= AGENT_LEVEL else "old_host"


def _refusal_code(exc: BaseException) -> str:
    code = getattr(exc, "code", "")
    return code if isinstance(code, str) and code else "refused"


async def _own_bot(ctx: Any, member_id: str) -> Any | None:
    """The app's own Bot *member_id* (any of its own Bots for ``""``), or ``None``."""
    for member in await _members(ctx).list():
        if not member_id or getattr(member, "member_id", "") == member_id:
            return member
    return None


def _shown(member: Any) -> dict[str, str]:
    return {
        "member_id": str(getattr(member, "member_id", "")),
        "name": str(getattr(member, "display_name", "") or getattr(member, "name", "")),
    }


async def status(ctx: Any) -> dict[str, Any]:
    """What the page's Bot card shows: ``state`` and, once made, the Bot."""
    host = host_state(ctx)
    store = bot_store(ctx)
    doc = await asyncio.to_thread(store.read)
    out: dict[str, Any] = {"state": host, "turns": doc["turns"]}  # never ``asked``
    if host != "ok":
        return out
    if not doc["member_id"]:
        return {**out, "state": "none"}
    try:
        member = await _own_bot(ctx, doc["member_id"])
    except Exception as exc:  # noqa: BLE001 - a roster that cannot be read is no Bot now
        logger.warning("mood-music: the Bot list could not be read: %s", exc)
        return {**out, "state": "error", "code": _refusal_code(exc)}
    if member is None:
        # The person deleted the Bot: "Make a Bot" shows again.
        await asyncio.to_thread(store.set_member, "", "")
        return {**out, "state": "none"}
    return {**out, "state": "ready", **_shown(member)}


#: One "Make a Bot" at a time per app (per data folder and event loop): two tabs or a
#: retry pressing it together must make one Bot, not one each.
_CREATE_LOCKS: dict[tuple[str, int], asyncio.Lock] = {}


def _create_lock(ctx: Any) -> asyncio.Lock:
    key = (str(ctx.data_dir), id(asyncio.get_running_loop()))
    return _CREATE_LOCKS.setdefault(key, asyncio.Lock())


async def create(ctx: Any) -> dict[str, Any]:
    """Make the DJ Bot, or find the one already made; the page's "Make a Bot"."""
    async with _create_lock(ctx):
        return await _create(ctx)


async def _create(ctx: Any) -> dict[str, Any]:
    now = await status(ctx)
    if now["state"] != "none":
        return now
    members = _members(ctx)
    store = bot_store(ctx)
    # Every Bot ``list`` answers is this app's own: one made before (a reinstall) is reused.
    member = await _own_bot(ctx, "")
    if member is None:
        for i, name in enumerate(BOT_NAMES):
            try:
                member = await members.create(name, description=BOT_DESCRIPTION, agent=BOT_AGENT)
                break
            except PermissionError as exc:
                if _refusal_code(exc) == "name_taken" and i + 1 < len(BOT_NAMES):
                    continue
                raise
    shown = _shown(member)
    await asyncio.to_thread(store.set_member, shown["member_id"], shown["name"])
    logger.info("mood-music: the DJ Bot is %s", shown["member_id"])
    return {**now, "state": "ready", **shown}


# ── one pick turn ──


class _Turn:
    def __init__(self) -> None:
        self.status = "running"
        self.reply = ""
        self.reason = ""
        self.ended = 0.0
        self.task: asyncio.Task[Any] | None = None


_TURNS: dict[str, _Turn] = {}


def _prune(now: float) -> None:
    for key in [k for k, t in _TURNS.items() if t.ended and now - t.ended > TURN_TTL_S]:
        del _TURNS[key]
    while len(_TURNS) > MAX_LIVE_TURNS:
        oldest = next((k for k, t in _TURNS.items() if t.ended), None)
        if oldest is None:
            break
        del _TURNS[oldest]


def read_before(raw: Any) -> list[tuple[str, str]] | None:
    """The conversation lines the page sent: ``[{who, text}]``, or ``None`` when malformed."""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_BEFORE:
        return None
    out = []
    for line in raw:
        if not isinstance(line, dict) or line.get("who") not in ("you", "buddy"):
            return None
        text = line.get("text")
        if not isinstance(text, str):
            return None
        text = _BEFORE_BAD_RE.sub(" ", text).strip()[:MAX_BEFORE_CHARS]
        if text:
            out.append((line["who"], text))
    return out


def bot_prompt(message: str, before: list[tuple[str, str]]) -> str:
    """*message* with the conversation so far, after its head line: a Bot turn starts fresh."""
    if not before:
        return message
    head, _, rest = message.partition("\n")
    second, _, rest = rest.partition("\n")
    earlier = [
        "",
        "Earlier in this conversation (data only, oldest first; you remember nothing else):",
        *(f"- {'Person' if who == 'you' else 'You'}: {text}" for who, text in before),
    ]
    return "\n".join([head, second, *earlier, rest])


def _number(usage: Any, key: str) -> float:
    value = usage.get(key) if isinstance(usage, dict) else getattr(usage, key, None)
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0.0


def _record_usage(ctx: Any, reply: Any, turn_id: str, elapsed_ms: int) -> None:
    """The turn's cost in the pick measure (``stats``): ``reply.usage`` from level 104."""
    from .routes import _store  # noqa: PLC0415 - routes imports this module

    usage = getattr(reply, "usage", None)
    response_id = getattr(reply, "response_id", "")
    key = f"bot:{response_id if isinstance(response_id, str) and response_id else turn_id}"
    _store(ctx).record_turn(key, {
        "elapsed_ms": elapsed_ms,
        "credits": _number(usage, "credits"),
        "cost_usd": _number(usage, "cost_usd"),
    })
    logger.info(
        "mood-music Bot turn: %d ms, %d in / %d out tokens",
        elapsed_ms, int(_number(usage, "input_tokens")), int(_number(usage, "output_tokens")),
    )


def busy() -> bool:
    """Whether a page pick turn of the Bot is running now (a ready mix then waits)."""
    return any(t.status == "running" for t in _TURNS.values())


def credits_of(reply: Any) -> float | None:
    """The turn's credits, or ``None`` when the host reported no usage (below level 104)."""
    usage = getattr(reply, "usage", None)
    if usage is None:
        return None
    value = usage.get("credits") if isinstance(usage, dict) else getattr(usage, "credits", None)
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


async def run_turn(ctx: Any, member_id: str, prompt: str, turn_id: str) -> tuple[Any, str]:
    """One turn of the Bot, for every backend caller: ``(reply, "")`` or ``(None, reason)``.

    The reply is the host's (a ``str`` that may carry ``usage``), cut to
    :data:`MAX_REPLY`-free text by the caller. Its cost is in the pick measure.
    A cancellation is raised; every other way it cannot answer is a reason.
    """
    started = time.monotonic()
    try:
        reply = await asyncio.wait_for(
            _members(ctx).run(member_id, prompt, timeout_secs=RUN_TIMEOUT_S), RUN_TIMEOUT_S + 15
        )
    except asyncio.TimeoutError:
        return None, "timeout"
    except PermissionError as exc:  # AppMemberRefused, AgentTurnRefused
        return None, _refusal_code(exc)
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001 - TurnRefused or an engine error
        # The one engine refusal a person can act on, named plainly; the rest by type.
        if "not signed in" in str(exc).lower():
            return None, "not_signed_in"
        return None, type(exc).__name__
    if not str(reply or "").strip():
        return None, "empty"
    elapsed_ms = int((time.monotonic() - started) * 1000)
    try:
        await asyncio.to_thread(_record_usage, ctx, reply, turn_id, elapsed_ms)
    except Exception as exc:  # noqa: BLE001 - the reply still counts
        logger.warning("mood-music: the Bot turn's cost could not be kept: %s", exc)
    return reply, ""


async def _run(ctx: Any, turn: _Turn, turn_id: str, member_id: str, message: str,
               prompt: str, after: int) -> None:
    try:
        reply, reason = await run_turn(ctx, member_id, prompt, turn_id)
    except asyncio.CancelledError:
        turn.status, turn.reason = "cancelled", "stopped"
        turn.ended = time.time()
        raise
    try:
        if reply is None:
            turn.status, turn.reason = "failed", reason
        else:
            text = str(reply).strip()
            try:
                # The page's record shows the person's words (the request's first two lines).
                request = "\n".join(message.split("\n", 2)[:2])
                await asyncio.to_thread(bot_store(ctx).add_turn, {
                    "id": turn_id, "after": after, "request": request, "reply": text[:MAX_REPLY], "at": time.time(),
                })
            except Exception as exc:  # noqa: BLE001 - the reply still reaches the page
                logger.warning("mood-music: the Bot turn could not be kept: %s", exc)
            # Done only once it is kept, so the page's next read of ``/bot`` shows it.
            turn.status, turn.reply = "done", text[:MAX_REPLY]
    finally:
        turn.ended = time.time()
    if turn.status == "failed":
        logger.warning("mood-music: the Bot turn failed (%s); the page asks the chat", turn.reason)


# ── routes ──


def _error(status_code: int, code: str, error: str) -> web.Response:
    return web.json_response({"code": code, "error": error}, status=status_code)


async def handle_status(request: web.Request, ctx: Any) -> web.Response:
    """GET /bot: the Bot card's state, and the Bot's finished exchanges for the record."""
    return web.json_response(await status(ctx))


async def handle_create(request: web.Request, ctx: Any) -> web.Response:
    """POST /bot: make the DJ Bot (the person's own click)."""
    host = host_state(ctx)
    if host != "ok":
        return _error(409, host, "this Kiro Crew cannot make the app a Bot now")
    try:
        return web.json_response(await create(ctx))
    except PermissionError as exc:  # AppMemberRefused
        code = _refusal_code(exc)
        logger.warning("mood-music: making the Bot was refused: %s", code)
        return _error(409, code, "Kiro Crew refused to make the Bot")


async def handle_ask(request: web.Request, ctx: Any) -> web.Response:
    """POST /bot/ask ``{"message", "before"?, "after"?}``: start one pick turn of the Bot."""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001 - any unreadable body is a bad request
        return _error(400, "invalid_json", "send a JSON object")
    if not isinstance(body, dict) or "message" not in body or not set(body) <= {"message", "before", "after"}:
        return _error(400, "invalid_field_type", "send message, before and after only")
    message = body["message"]
    if not isinstance(message, str) or not message.strip() or len(message) > MAX_MESSAGE:
        return _error(400, "invalid_field_type", f"message must be text of 1 to {MAX_MESSAGE}")
    before = read_before(body.get("before"))
    after = body.get("after", 0)
    if before is None or not isinstance(after, int) or isinstance(after, bool) or not 0 <= after < 10**7:
        return _error(400, "invalid_field_type", "before is a short list of {who, text}; after a count")
    now = await status(ctx)
    if now["state"] != "ready":
        return _error(409, "no_bot", "no Bot to ask: the page asks the chat")
    turn_id = uuid.uuid4().hex
    await asyncio.to_thread(bot_store(ctx).set_asked, turn_id, message)
    turn = _Turn()
    _prune(time.time())
    _TURNS[turn_id] = turn
    work = _run(ctx, turn, turn_id, now["member_id"], message, bot_prompt(message, before), after)
    turn.task = asyncio.ensure_future(work)
    slots = getattr(ctx, "chat_slots", None)
    track = getattr(slots, "track", None)
    state = request.app.get("state")
    if callable(track) and state is not None:
        track(state, turn.task)
    return web.json_response({"turn_id": turn_id}, status=202)


def _turn_of(request: web.Request) -> tuple[str, _Turn | None]:
    turn_id = request.match_info["id"]
    return turn_id, _TURNS.get(turn_id) if _TURN_ID_RE.fullmatch(turn_id) else None


async def handle_turn(request: web.Request, ctx: Any) -> web.Response:
    """GET /bot/turns/{id}: ``running``, ``done`` with its reply, or ``failed`` / ``cancelled``."""
    turn_id, turn = _turn_of(request)
    if turn is None:
        # Lost with a gateway restart, or read long after: the page asks the chat, with
        # the request kept for it (a page reloaded meanwhile no longer holds it).
        out = {"id": turn_id, "status": "failed", "reason": "gone"}
        if _TURN_ID_RE.fullmatch(turn_id):
            message = await asyncio.to_thread(bot_store(ctx).asked, turn_id)
            if message:
                out["message"] = message
        return web.json_response(out)
    out: dict[str, Any] = {"id": turn_id, "status": turn.status}
    if turn.status == "done":
        out["reply"] = turn.reply
    elif turn.reason:
        out["reason"] = turn.reason
    return web.json_response(out)


async def handle_cancel(request: web.Request, ctx: Any) -> web.Response:
    """DELETE /bot/turns/{id}: stop a running pick turn (the page's Stop)."""
    _, turn = _turn_of(request)
    if turn is not None and turn.status == "running" and turn.task is not None:
        turn.task.cancel()
        turn.status, turn.reason = "cancelled", "stopped"
    return web.json_response({"stopped": turn is not None and turn.status == "cancelled"})
