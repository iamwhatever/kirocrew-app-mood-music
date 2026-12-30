"""The ready-mix schedule: off until the person turns it on, then at most 3 mixes a day.

Settings and the run record live in ``schedule.json``. The app runs its own timer
(design-mm T1): ``on_startup`` starts one task that looks every :data:`TICK_S`
seconds whether a chosen time is due, and ``on_shutdown`` stops it and any mix run.
It reads the switch on every look, so turning it off takes effect at once.

The rules, all in code (the page only shows them):

- Stored off. A fresh install, an update and a new Bot all start off.
- Up to 3 clock times (``"HH:MM"``) in the person's zone, on every day, weekdays or
  weekends. A time is due for :data:`DUE_WINDOW_S` after it passes. A time missed
  while the gateway was off is skipped, not caught up (shortcut: no catch-up;
  KiroCrew's cron hook, design-mm T3/T4, brings the host's rules when it lands).
- At most one mix per chosen time and :data:`DAILY_CAP` scheduled mixes a day.
- One mix run at a time, scheduled or "Make one now". A page pick turn of the Bot
  running holds a due time back until its window ends; then it is skipped.
- "Make one now" (``POST /mixes/run``) is the person's own act: it does not count
  toward the daily cap, but has its own cap of :data:`NOW_CAP` a day (plan-review L4).
- The schedule turns itself off (``paused``) after 3 days in a row on which mixes
  were made and none was opened (``"unopened"``, plan-review L3), or after 3 failed
  scheduled runs in a row (``"failed"``). With no Bot, it turns off with no reason.
  A run cut by a shutdown is ``stopped``: it spent its turn (it counts toward the
  cap) but is not a failure.
- A time near midnight keeps its whole window on its own day (``23:59`` is still
  due at ``00:03``, and counts on the day before).
- One passive bell note per scheduled mix when ``bell`` is on (``mixes.push_note``).

Routes (owner-only, in ``routes.py``), shapes in ``mm2-contract.md``:

  GET  /schedule   -> Schedule
  PUT  /schedule   -> Schedule after the change
  POST /mixes/run  -> Schedule with ``now.running``; 409 running / no_bot, 429 cap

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
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from aiohttp import web

from . import bot, mixes

logger = logging.getLogger(__name__)

DAILY_CAP = 3
MAX_TIMES = 3
NOW_CAP = 5
DEFAULT_TIMES = ("19:00",)
DAYS = ("every", "weekdays", "weekends")
#: A chosen time is due this long after it passes (the gateway's start, a busy Bot).
DUE_WINDOW_S = 300
TICK_S = 30.0
#: Days in a row with no mix opened, and failed runs in a row, that turn it off.
PAUSE_UNOPENED_DAYS = 3
PAUSE_FAILED_RUNS = 3
#: Runs kept in the record (a few days at the caps).
MAX_RUNS = 60
MAX_ZONE = 64

_TIME_RE = re.compile(r"([01][0-9]|2[0-3]):[0-5][0-9]")
#: The reasons ``last`` may name (mm2-contract), from what a run recorded; anything else is null.
_LAST_REASONS = {
    "not_signed_in": "not_signed_in",
    "timeout": "timeout",
    "no_bot": "no_bot",
    "not_approved": "no_bot",
    "not_declared": "no_bot",
    "not_enabled": "no_bot",
    "no_picks": "no_picks",
    "bad_reply": "bad_reply",
    "empty": "bad_reply",
    "TurnRefused": "busy",
}
_OUTCOMES = {"ok": "made", "failed": "failed", "stopped": "stopped"}

_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def _lock_for(path: Path) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(str(path), threading.Lock())


def _defaults() -> dict[str, Any]:
    return {
        "on": False,
        "times": list(DEFAULT_TIMES),
        "days": "every",
        "bell": True,
        "zone": "",
        "paused": "",
        # When the person last turned it on: the pause rule counts days from here.
        "on_since": 0.0,
        "fails": 0,
        "runs": [],
    }


def zone_of(name: str) -> Any:
    """The zone *name*, or UTC for ``""`` or a name this host does not know."""
    if name:
        try:
            return ZoneInfo(name)
        except (ZoneInfoNotFoundError, ValueError):
            pass
    return timezone.utc


def valid_zone(name: Any) -> bool:
    if not isinstance(name, str) or not name or len(name) > MAX_ZONE:
        return False
    try:
        ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return False
    return True


def valid_times(value: Any) -> list[str] | None:
    """1 to 3 distinct ``"HH:MM"`` times, sorted; ``None`` when the shape is wrong."""
    if not isinstance(value, list) or not 0 < len(value) <= MAX_TIMES:
        return None
    if not all(isinstance(t, str) and _TIME_RE.fullmatch(t) for t in value):
        return None
    if len(set(value)) != len(value):
        return None
    return sorted(value)


class ScheduleStore:
    """``schedule.json``, behind a lock."""

    def __init__(self, path: Path) -> None:
        self._path = path
        self._lock = _lock_for(path)

    def _read(self) -> dict[str, Any]:
        doc = _defaults()
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError):
            return doc
        if not isinstance(data, dict):
            return doc
        for key in ("on", "bell"):
            if isinstance(data.get(key), bool):
                doc[key] = data[key]
        times = valid_times(data.get("times"))
        if times:
            doc["times"] = times
        if data.get("days") in DAYS:
            doc["days"] = data["days"]
        if valid_zone(data.get("zone")):
            doc["zone"] = data["zone"]
        if data.get("paused") in ("", "unopened", "failed"):
            doc["paused"] = data["paused"]
        if isinstance(data.get("on_since"), (int, float)) and not isinstance(data.get("on_since"), bool):
            doc["on_since"] = float(data["on_since"])
        if isinstance(data.get("fails"), int) and not isinstance(data.get("fails"), bool):
            doc["fails"] = max(0, data["fails"])
        runs = data.get("runs") if isinstance(data.get("runs"), list) else []
        doc["runs"] = [r for r in runs if isinstance(r, dict)][-MAX_RUNS:]
        return doc

    def _write(self, doc: dict[str, Any]) -> None:
        doc["runs"] = doc["runs"][-MAX_RUNS:]
        self._path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self._path.parent, prefix=".schedule-", suffix=".tmp")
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

    def change(self, **changes: Any) -> dict[str, Any]:
        """Apply checked *changes*; turning it on clears ``paused`` and starts a new count."""
        with self._lock:
            doc = self._read()
            turning_on = changes.get("on") is True and not doc["on"]
            doc.update(changes)
            if turning_on:
                doc["paused"], doc["fails"], doc["on_since"] = "", 0, mixes.now()
            if changes.get("on") is False:
                doc["paused"] = ""
            self._write(doc)
            return doc

    def add_run(self, run: dict[str, Any]) -> None:
        with self._lock:
            doc = self._read()
            doc["runs"].append(run)
            self._write(doc)

    def finish_run(self, slot: str, kind: str, outcome: str, reason: str) -> dict[str, Any]:
        """Close the newest run of *kind* at *slot*; count failures; pause after too many."""
        with self._lock:
            doc = self._read()
            for run in reversed(doc["runs"]):
                if run.get("kind") == kind and run.get("slot") == slot and run.get("outcome") == "running":
                    run["outcome"], run["reason"] = outcome, reason
                    break
            if kind == "scheduled":
                # A run stopped by a shutdown says nothing of the Bot: it is not a failure.
                if outcome == "stopped":
                    pass
                elif outcome == "ok":
                    doc["fails"] = 0
                elif outcome == "failed":
                    doc["fails"] += 1
                    if doc["fails"] >= PAUSE_FAILED_RUNS and doc["on"]:
                        doc["on"], doc["paused"] = False, "failed"
                elif reason == "no_bot" and doc["on"]:
                    # No Bot to run: the switch shows off, with nothing to explain.
                    doc["on"], doc["paused"] = False, ""
            self._write(doc)
            return doc

    def pause(self, reason: str) -> None:
        with self._lock:
            doc = self._read()
            doc["on"], doc["paused"] = False, reason
            self._write(doc)


def schedule_store(ctx: Any) -> ScheduleStore:
    return ScheduleStore(Path(ctx.data_dir) / "schedule.json")


# ── what is due ──


def _local(ts: float, zone: Any) -> datetime:
    return datetime.fromtimestamp(ts, zone)


def day_matches(days: str, day: date) -> bool:
    weekend = day.weekday() >= 5
    return days == "every" or (days == "weekends") == weekend


def due_slot(doc: dict[str, Any], ts: float) -> tuple[str, datetime] | None:
    """The chosen time due at *ts* and not yet run: ``("YYYY-MM-DD HH:MM", its time)``."""
    if not doc["on"]:
        return None
    zone = zone_of(doc["zone"])
    local = _local(ts, zone)
    done = {r.get("slot") for r in doc["runs"] if r.get("kind") == "scheduled"}
    # Yesterday too: a 23:59 time keeps its whole window past midnight, on its own day.
    for day in (local.date() - timedelta(days=1), local.date()):
        if not day_matches(doc["days"], day):
            continue
        for clock in doc["times"]:
            hour, minute = (int(p) for p in clock.split(":"))
            # shortcut: a time a DST change skips or repeats follows zoneinfo's fold=0 reading.
            at = datetime(day.year, day.month, day.day, hour, minute, tzinfo=zone)
            if at <= local < at + timedelta(seconds=DUE_WINDOW_S):
                slot = f"{day.isoformat()} {clock}"
                if slot not in done:
                    return slot, at
    return None


def _day(ts: float, zone: Any) -> str:
    return _local(ts, zone).date().isoformat()


def _run_day(run: dict[str, Any], zone: Any) -> str:
    """The day a run counts on: a scheduled run its time's own day, else the day it started."""
    slot = run.get("slot")
    if run.get("kind") == "scheduled" and isinstance(slot, str) and len(slot) >= 10:
        return slot[:10]
    return _day(run["at"], zone) if isinstance(run.get("at"), (int, float)) else ""


def runs_on(doc: dict[str, Any], kind: str, day: str) -> int:
    """Runs of *kind* that asked the Bot on *day* (a stopped run still spent its turn)."""
    zone = zone_of(doc["zone"])
    return sum(
        1 for r in doc["runs"]
        if r.get("kind") == kind and r.get("outcome") != "skipped" and _run_day(r, zone) == day
    )


def runs_today(doc: dict[str, Any], kind: str, ts: float) -> int:
    """Runs of *kind* that asked the Bot today, in the schedule's zone."""
    return runs_on(doc, kind, _day(ts, zone_of(doc["zone"])))


def unopened_days(doc: dict[str, Any], all_mixes: list[dict[str, Any]], ts: float) -> int:
    """Days in a row, before today, with scheduled mixes made and none opened.

    Only days since the person last turned the schedule on count, and only days
    a scheduled mix was made: a day with no mix (weekends off) neither counts nor
    breaks the count. A mix opened on any day ends it.
    """
    zone = zone_of(doc["zone"])
    today = _day(ts, zone)
    by_day: dict[str, bool] = {}
    for m in all_mixes:
        made = m.get("made_at")
        if not isinstance(made, (int, float)) or made < doc["on_since"]:
            continue
        day = _day(made, zone)
        if day >= today:
            continue
        opened = bool(m.get("seen_at"))
        if m.get("kind") == "scheduled" or opened:
            by_day[day] = by_day.get(day, False) or opened
    count = 0
    for day in sorted(by_day, reverse=True):
        if by_day[day]:
            break
        count += 1
    return count


# ── one run at a time ──

_RUNS: dict[str, asyncio.Task[Any]] = {}
_TIMERS: dict[str, asyncio.Task[Any]] = {}
#: One per app (data folder) and event loop, held from the ``running`` check through
#: ``_start``: two presses, or a press and the timer, then start one run, not two.
_START_LOCKS: dict[tuple[str, int], asyncio.Lock] = {}


def _key(ctx: Any) -> str:
    return str(Path(ctx.data_dir))


def _start_lock(ctx: Any) -> asyncio.Lock:
    key = (_key(ctx), id(asyncio.get_running_loop()))
    return _START_LOCKS.setdefault(key, asyncio.Lock())


def running(ctx: Any) -> bool:
    task = _RUNS.get(_key(ctx))
    return task is not None and not task.done()


async def _run(ctx: Any, kind: str, slot: str, at: datetime) -> None:
    store = schedule_store(ctx)
    outcome, reason = "failed", "error"
    try:
        mix, reason, _credits = await mixes.make_mix(ctx, kind=kind, slot=slot, at=at)
        if mix is not None:
            outcome = "ok"
            doc = await asyncio.to_thread(store.read)
            # Turned off while the run went on: the mix is kept, but no note.
            if kind == "scheduled" and doc["on"] and doc["bell"]:
                refused = await mixes.push_note(ctx, mix)
                await asyncio.to_thread(
                    lambda: mixes.mix_store(ctx).update(mix["id"], notified=not refused, notify_error=refused)
                )
        elif reason == "no_bot":
            outcome = "skipped"
    except asyncio.CancelledError:
        outcome, reason = "stopped", "shutdown"
        raise
    except Exception as exc:  # noqa: BLE001 - a run that broke is a failed run, not a dead timer
        logger.exception("mood-music: a ready-mix run broke")
        reason = type(exc).__name__
    finally:
        await asyncio.to_thread(lambda: store.finish_run(slot, kind, outcome, reason))
        if outcome not in ("ok", "stopped"):
            logger.warning("mood-music: a %s ready mix was not made (%s)", kind, reason)


def _start_record(ctx: Any, kind: str, slot: str) -> None:
    schedule_store(ctx).add_run(
        {"at": mixes.now(), "kind": kind, "slot": slot, "outcome": "running", "reason": ""}
    )


def _launch(ctx: Any, kind: str, slot: str, at: datetime) -> asyncio.Task[Any]:
    """Start the run and track it, with no await in between (the caller holds the start lock)."""
    task = asyncio.ensure_future(_run(ctx, kind, slot, at))
    _RUNS[_key(ctx)] = task
    return task


async def tick(ctx: Any, ts: float | None = None) -> asyncio.Task[Any] | None:
    """One look at the clock: start the mix that is due, if every rule allows it."""
    ts = mixes.now() if ts is None else ts
    async with _start_lock(ctx):
        return await _tick(ctx, ts)


async def _tick(ctx: Any, ts: float) -> asyncio.Task[Any] | None:
    store = schedule_store(ctx)
    doc = await asyncio.to_thread(store.read)
    due = due_slot(doc, ts)
    if due is None:
        return None
    slot, at = due
    if running(ctx) or bot.busy():
        return None  # wait while the window lasts; past it the time is skipped
    if runs_on(doc, "scheduled", slot[:10]) >= DAILY_CAP:
        skipped = {"at": ts, "kind": "scheduled", "slot": slot, "outcome": "skipped", "reason": "cap"}
        await asyncio.to_thread(store.add_run, skipped)
        return None
    all_mixes = await asyncio.to_thread(mixes.mix_store(ctx).all)
    if unopened_days(doc, all_mixes, ts) >= PAUSE_UNOPENED_DAYS:
        skipped = {"at": ts, "kind": "scheduled", "slot": slot, "outcome": "skipped", "reason": "unopened"}
        await asyncio.to_thread(store.pause, "unopened")
        await asyncio.to_thread(store.add_run, skipped)
        logger.info("mood-music: the ready mixes paused themselves: %d days unopened", PAUSE_UNOPENED_DAYS)
        return None
    await asyncio.to_thread(_start_record, ctx, "scheduled", slot)
    return _launch(ctx, "scheduled", slot, at)


async def _timer(ctx: Any) -> None:
    while True:
        try:
            await tick(ctx)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - one bad look never stops the timer
            logger.exception("mood-music: the ready-mix timer could not look")
        await asyncio.sleep(TICK_S)


async def on_startup(ctx: Any) -> None:
    """``backend.hooks.on_startup``: start the timer (it does nothing while the switch is off)."""
    key = _key(ctx)
    old = _TIMERS.get(key)
    if old is not None and not old.done():
        return
    _TIMERS[key] = asyncio.ensure_future(_timer(ctx))


async def on_shutdown(ctx: Any) -> None:
    """``backend.hooks.on_shutdown``: stop the timer and a mix run in flight."""
    key = _key(ctx)
    for tasks in (_TIMERS, _RUNS):
        task = tasks.pop(key, None)
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except BaseException:  # noqa: BLE001 - it was told to stop
                pass


# ── routes ──


def plain_reason(reason: Any) -> str | None:
    """A run's reason as one of the contract's codes, or ``None`` (never an error's text)."""
    return _LAST_REASONS.get(reason) if isinstance(reason, str) else None


def last_run(doc: dict[str, Any]) -> dict[str, Any] | None:
    """The newest run that asked the Bot and ended: made, failed or stopped (check-mm2 MED-1)."""
    for run in reversed(doc["runs"]):
        outcome = _OUTCOMES.get(run.get("outcome"))
        if run.get("outcome") == "skipped" and run.get("reason") == "no_bot":
            outcome = "failed"  # the switch went off for it: the page says why
        if outcome is None or run.get("kind") not in ("now", "scheduled"):
            continue
        ts = run.get("at")
        if not isinstance(ts, (int, float)) or isinstance(ts, bool):
            continue
        return {
            "kind": run["kind"],
            "outcome": outcome,
            "reason": None if outcome == "made" else plain_reason(run.get("reason")),
            "at": datetime.fromtimestamp(ts, timezone.utc).isoformat(),
        }
    return None


async def view(ctx: Any) -> dict[str, Any]:
    """The ``Schedule`` the page reads (mm2-contract)."""
    doc = await asyncio.to_thread(schedule_store(ctx).read)
    week = await asyncio.to_thread(mixes.mix_store(ctx).week)
    left = max(0, NOW_CAP - runs_today(doc, "now", mixes.now()))
    return {
        "on": doc["on"],
        "times": doc["times"],
        "days": doc["days"],
        "bell": doc["bell"],
        "zone": doc["zone"],
        "paused": doc["paused"],
        "week": week,
        "now": {"running": running(ctx), "left": left},
        "last": last_run(doc),
    }


def _bad(error: str) -> web.Response:
    return web.json_response({"error": error, "code": "invalid_field_type"}, status=400)


async def handle_get(request: web.Request, ctx: Any) -> web.Response:
    return web.json_response(await view(ctx))


async def handle_put(request: web.Request, ctx: Any) -> web.Response:
    """PUT /schedule: any of ``on``, ``times``, ``days``, ``bell``, ``zone``."""
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001 - any unreadable body is a bad request
        return web.json_response({"error": "invalid JSON", "code": "invalid_json"}, status=400)
    if not isinstance(body, dict) or not body or set(body) - {"on", "times", "days", "bell", "zone"}:
        return _bad("send on, times, days, bell and/or zone only")
    changes: dict[str, Any] = {}
    for flag in ("on", "bell"):
        if flag in body:
            if not isinstance(body[flag], bool):
                return _bad(f"{flag} must be true or false")
            changes[flag] = body[flag]
    if "times" in body:
        times = valid_times(body["times"])
        if times is None:
            return _bad(f"times must be 1 to {MAX_TIMES} different HH:MM times")
        changes["times"] = times
    if "days" in body:
        if body["days"] not in DAYS:
            return _bad("days must be every, weekdays or weekends")
        changes["days"] = body["days"]
    if "zone" in body:
        if not valid_zone(body["zone"]):
            return _bad("zone must be an IANA time zone name")
        changes["zone"] = body["zone"]
    await asyncio.to_thread(lambda: schedule_store(ctx).change(**changes))
    return web.json_response(await view(ctx))


async def handle_run_now(request: web.Request, ctx: Any) -> web.Response:
    """POST /mixes/run: Make one now."""
    status = await bot.status(ctx)
    if status.get("state") != "ready":
        return web.json_response({"error": "no Bot to ask", "code": "no_bot"}, status=409)
    async with _start_lock(ctx):
        if running(ctx):
            return web.json_response({"error": "a mix is being made", "code": "running"}, status=409)
        doc = await asyncio.to_thread(schedule_store(ctx).read)
        ts = mixes.now()
        if runs_today(doc, "now", ts) >= NOW_CAP:
            return web.json_response({"error": f"{NOW_CAP} a day at most", "code": "cap"}, status=429)
        at = _local(ts, zone_of(doc["zone"]))
        # A slot of its own per press, so finishing it never closes another run.
        await asyncio.to_thread(_start_record, ctx, "now", f"now {ts:.3f}")
        _launch(ctx, "now", f"now {ts:.3f}", at)
    return web.json_response(await view(ctx))
