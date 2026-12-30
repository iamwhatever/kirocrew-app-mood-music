"""Ready-mix schedule (``schedule.py``): off by default, due times, caps, the pause rules,
Make one now, the timer hooks, and the ``Schedule`` shape of ``mm2-contract.md``.

The Bot is ``tests/test_bot.py``'s ``FakeMembers``. The clock is ``mixes.now``, set per
test, so no test sleeps until a time comes.
"""

from __future__ import annotations

import asyncio
import json
import time
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pytest

from backend import bot, mixes, schedule
from tests.harness import make_ctx
from tests.test_bot import FakeMembers, Reply, _session
from tests.test_routes import _call

ROOT = Path(__file__).resolve().parents[1]
LA = ZoneInfo("America/Los_Angeles")

MIX_REPLY = (
    "Last few evenings you went for quiet piano.\n```mood-music\n"
    + json.dumps({
        "mood_tags": ["calm", "piano"],
        "picks": [
            {"title": f"Song {i}", "artist": "A", "source": "youtube", "tier": "anchor", "arc": "stay",
             "why": "Soft.", "tags": []}
            for i in range(5)
        ],
    })
    + "\n```"
)


def at(day: int, hour: int, minute: int = 0, second: int = 0) -> float:
    """A Unix time on 2027-01-<day> in Los Angeles (the 4th is a Monday)."""
    return datetime(2027, 1, day, hour, minute, second, tzinfo=LA).timestamp()


class Clock:
    def __init__(self, ts: float) -> None:
        self.ts = ts

    def __call__(self) -> float:
        return self.ts


@pytest.fixture
def clock(monkeypatch: Any) -> Clock:
    c = Clock(at(4, 12))
    monkeypatch.setattr(mixes, "now", c)
    return c


@pytest.fixture
def pushes(monkeypatch: Any) -> list[str]:
    sent: list[str] = []

    async def push(ctx: Any, mix: dict[str, Any], **_: Any) -> str:
        sent.append(mix["id"])
        return ""

    monkeypatch.setattr(mixes, "push_note", push)
    return sent


@pytest.fixture
def ctx(tmp_path: Path, clock: Clock, pushes: list[str]):
    c = make_ctx(tmp_path)
    c.sdk_level = 127
    members = FakeMembers()
    members.reply = Reply(MIX_REPLY)
    c.members = members  # type: ignore[attr-defined]
    return c


def make_bot(ctx: Any) -> None:
    asyncio.run(bot.create(ctx))


def turn_on(ctx: Any, **more: Any) -> dict[str, Any]:
    status, body = _call(ctx, "PUT", "/schedule", {"on": True, "zone": "America/Los_Angeles", **more})
    assert status == 200, body
    return body


def run_tick(ctx: Any, ts: float) -> bool:
    """One look at *ts* (the clock moves there too); whether a mix run started (it is awaited)."""
    if isinstance(mixes.now, Clock):
        mixes.now.ts = ts

    async def go() -> bool:
        task = await schedule.tick(ctx, ts)
        if task is not None:
            await task
        return task is not None

    return asyncio.run(go())


def all_mixes(ctx: Any) -> list[dict[str, Any]]:
    return mixes.mix_store(ctx).all()


# ── the Schedule shape and PUT ──


def test_the_schedule_is_off_by_default_in_the_contract_shape(ctx) -> None:
    assert _call(ctx, "GET", "/schedule") == (200, {
        "on": False,
        "times": ["19:00"],
        "days": "every",
        "bell": True,
        "zone": "",
        "paused": "",
        "week": {"mixes": 0, "played": 0, "credits": None},
        "now": {"running": False, "left": 5},
        "last": None,
    })


def test_put_changes_any_field_and_answers_the_whole_schedule(ctx) -> None:
    body = turn_on(ctx)
    assert body["on"] is True and body["zone"] == "America/Los_Angeles"
    status, body = _call(ctx, "PUT", "/schedule", {"times": ["19:00", "08:00"], "days": "weekdays", "bell": False})
    assert status == 200
    assert (body["times"], body["days"], body["bell"], body["on"]) == (["08:00", "19:00"], "weekdays", False, True)
    assert set(body) == {"on", "times", "days", "bell", "zone", "paused", "week", "now", "last"}


@pytest.mark.parametrize("bad", [
    {"times": ["08:00", "12:30", "19:00", "21:00"]},
    {"times": []},
    {"times": ["7:00"]},
    {"times": ["24:00"]},
    {"times": ["19:00", "19:00"]},
    {"times": "19:00"},
    {"days": "sometimes"},
    {"on": "yes"},
    {"bell": 1},
    {"zone": "Mars/Olympus_Mons"},
    {"zone": ""},
    {"limit": 2},
    {},
])
def test_put_refuses_a_bad_value(ctx, bad: dict[str, Any]) -> None:
    status, body = _call(ctx, "PUT", "/schedule", bad)
    assert status == 400 and body["code"] == "invalid_field_type"
    assert _call(ctx, "GET", "/schedule")[1]["on"] is False


def test_put_refuses_a_body_that_is_not_an_object(ctx) -> None:
    assert _call(ctx, "PUT", "/schedule", [1])[0] == 400


def test_the_schedule_is_owner_only(ctx) -> None:
    assert _call(ctx, "GET", "/schedule", user="someone")[0] == 403
    assert _call(ctx, "PUT", "/schedule", {"on": True}, user="someone")[0] == 403
    assert _call(ctx, "POST", "/mixes/run", user="someone")[0] == 403
    assert schedule.schedule_store(ctx).read()["on"] is False


# ── when a time is due ──


def test_nothing_runs_while_the_switch_is_off(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx)
    assert _call(ctx, "PUT", "/schedule", {"on": False})[1]["on"] is False
    assert run_tick(ctx, at(4, 19)) is False
    assert ctx.members.runs == []


def test_a_mix_runs_once_at_its_time_in_the_persons_zone(ctx, clock: Clock, pushes: list[str]) -> None:
    make_bot(ctx)
    turn_on(ctx)
    assert run_tick(ctx, at(4, 18, 59)) is False
    clock.ts = at(4, 19, 0, 20)
    assert run_tick(ctx, clock.ts) is True
    assert run_tick(ctx, at(4, 19, 1)) is False  # one mix per chosen time
    assert len(ctx.members.runs) == 1
    (made,) = all_mixes(ctx)
    assert made["kind"] == "scheduled" and made["slot"] == "2027-01-04 19:00"
    assert pushes == [made["id"]] and made["notified"] is True
    assert "Ready mix: for 19:00" in ctx.members.runs[0][1]


def test_a_time_missed_past_its_window_is_skipped_not_caught_up(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx)
    assert run_tick(ctx, at(4, 19) + schedule.DUE_WINDOW_S) is False
    assert run_tick(ctx, at(4, 23)) is False
    assert ctx.members.runs == []


def test_days_weekdays_and_weekends(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx, days="weekdays")
    assert run_tick(ctx, at(9, 19)) is False  # a Saturday
    assert run_tick(ctx, at(8, 19)) is True  # a Friday
    turn_on(ctx, days="weekends")
    assert run_tick(ctx, at(11, 19)) is False  # a Monday
    assert run_tick(ctx, at(10, 19)) is True  # a Sunday


def test_no_bell_note_when_the_person_turned_it_off(ctx, pushes: list[str]) -> None:
    make_bot(ctx)
    turn_on(ctx, bell=False)
    assert run_tick(ctx, at(4, 19)) is True
    assert pushes == [] and len(all_mixes(ctx)) == 1


def test_at_most_three_scheduled_mixes_a_day_even_when_the_times_change(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx, times=["08:00", "12:30", "19:00"])
    for hour, minute in ((8, 0), (12, 30), (19, 0)):
        assert run_tick(ctx, at(4, hour, minute)) is True
    turn_on(ctx, times=["21:00"])
    assert run_tick(ctx, at(4, 21)) is False
    assert len(ctx.members.runs) == 3
    assert schedule.schedule_store(ctx).read()["runs"][-1]["reason"] == "cap"
    assert run_tick(ctx, at(5, 21)) is True  # a new day


def test_a_page_turn_of_the_bot_holds_a_due_time_back(ctx, monkeypatch: Any) -> None:
    make_bot(ctx)
    turn_on(ctx)
    monkeypatch.setattr(bot, "busy", lambda: True)
    assert run_tick(ctx, at(4, 19)) is False
    monkeypatch.setattr(bot, "busy", lambda: False)
    assert run_tick(ctx, at(4, 19, 4)) is True  # still in its window


def test_one_mix_run_at_a_time(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx, times=["19:00", "19:02"])
    ctx.members.delay = 0.3

    async def go() -> tuple[bool, bool]:
        first = await schedule.tick(ctx, at(4, 19))
        second = await schedule.tick(ctx, at(4, 19, 2))
        assert first is not None
        await first
        return second is None, schedule.running(ctx)

    assert asyncio.run(go()) == (True, False)
    assert len(ctx.members.runs) == 1


# ── the pause rules ──


def _old_mix(ctx: Any, made_at: float, *, seen: bool = False, kind: str = "scheduled") -> None:
    mix = {"id": f"{int(made_at):032x}", "made_at": made_at, "kind": kind, "slot": "", "songs": []}
    if seen:
        mix["seen_at"] = made_at + 60
    mixes.mix_store(ctx).add(mix)


def test_three_days_in_a_row_with_no_mix_opened_pause_it(ctx, clock: Clock) -> None:
    make_bot(ctx)
    clock.ts = at(1, 9)
    turn_on(ctx, times=["08:00", "12:30", "19:00"])
    for day in (1, 2, 3):
        for hour in (8, 12, 19):
            _old_mix(ctx, at(day, hour) + 3600)  # three a day, none opened
    clock.ts = at(4, 8)
    assert run_tick(ctx, clock.ts) is False
    body = _call(ctx, "GET", "/schedule")[1]
    assert (body["on"], body["paused"]) == (False, "unopened")
    assert ctx.members.runs == []
    # Turning it back on clears the reason and counts again from then.
    body = turn_on(ctx)
    assert (body["on"], body["paused"]) == (True, "")
    assert run_tick(ctx, at(4, 12, 30)) is True


def test_a_three_a_day_schedule_does_not_pause_within_one_day(ctx, clock: Clock) -> None:
    """plan-review L3: 3 unopened mixes on one day are one day, not three."""
    make_bot(ctx)
    clock.ts = at(3, 1)
    turn_on(ctx, times=["08:00", "12:30", "19:00"])
    for hour in (8, 12, 19):
        _old_mix(ctx, at(3, hour) + 60)
    assert run_tick(ctx, at(4, 8)) is True
    assert schedule.schedule_store(ctx).read()["on"] is True


def test_todays_unopened_mixes_still_have_their_day(ctx, clock: Clock) -> None:
    make_bot(ctx)
    clock.ts = at(1, 1)
    turn_on(ctx, times=["08:00", "19:00"])
    _old_mix(ctx, at(2, 19))
    _old_mix(ctx, at(3, 19))
    _old_mix(ctx, at(4, 8))
    assert run_tick(ctx, at(4, 19)) is True


def test_one_opened_mix_or_a_day_without_mixes_keeps_it_on(ctx, clock: Clock) -> None:
    make_bot(ctx)
    clock.ts = at(1, 1)
    turn_on(ctx)
    _old_mix(ctx, at(1, 19), seen=True)
    _old_mix(ctx, at(2, 19))
    _old_mix(ctx, at(3, 19))
    assert run_tick(ctx, at(4, 19)) is True  # 2 unopened days since the opened one
    # Days with no mix (weekends off) neither count nor break the count.
    clock.ts = at(4, 20)
    state = schedule.schedule_store(ctx).read()
    assert schedule.unopened_days(state, all_mixes(ctx), at(8, 19)) == 3


def test_mixes_from_before_the_switch_went_on_do_not_count(ctx, clock: Clock) -> None:
    make_bot(ctx)
    for day in (1, 2, 3):
        _old_mix(ctx, at(day, 19))
    clock.ts = at(4, 9)
    turn_on(ctx)
    assert run_tick(ctx, at(4, 19)) is True


def test_three_failed_runs_in_a_row_pause_it(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx, times=["08:00", "12:30", "19:00"])
    ctx.members.reply = Reply("Nothing good today.")  # no block: a failed run
    for hour, minute in ((8, 0), (12, 30)):
        assert run_tick(ctx, at(4, hour, minute)) is True
    assert schedule.schedule_store(ctx).read()["on"] is True
    ctx.members.run_error = asyncio.TimeoutError()
    assert run_tick(ctx, at(4, 19)) is True
    body = _call(ctx, "GET", "/schedule")[1]
    assert (body["on"], body["paused"]) == (False, "failed")
    assert [r["reason"] for r in schedule.schedule_store(ctx).read()["runs"]] == ["bad_reply", "bad_reply", "timeout"]


def test_a_good_run_resets_the_failure_count(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx, times=["08:00", "12:30", "19:00"])
    ctx.members.reply = Reply("Nothing.")
    run_tick(ctx, at(4, 8))
    run_tick(ctx, at(4, 12, 30))
    ctx.members.reply = Reply(MIX_REPLY)
    run_tick(ctx, at(4, 19))
    assert schedule.schedule_store(ctx).read()["fails"] == 0


def test_without_a_bot_the_switch_turns_off_and_no_turn_runs(ctx) -> None:
    turn_on(ctx)
    assert run_tick(ctx, at(4, 19)) is True
    body = _call(ctx, "GET", "/schedule")[1]
    assert (body["on"], body["paused"]) == (False, "")
    assert ctx.members.runs == [] and all_mixes(ctx) == []


def test_a_host_without_the_bots_grant_runs_nothing(ctx) -> None:
    turn_on(ctx)
    ctx.members = None
    assert run_tick(ctx, at(4, 19)) is True
    assert schedule.schedule_store(ctx).read()["on"] is False


# ── Make one now ──


def _poll_until_idle(call: Any) -> Any:
    async def go() -> dict[str, Any]:
        for _ in range(300):
            _, body = await call("GET", "/schedule")
            if not body["now"]["running"]:
                return body
            await asyncio.sleep(0.01)
        raise AssertionError("the run never ended")

    return go()


def test_make_one_now_runs_in_the_background_and_counts_down(ctx) -> None:
    make_bot(ctx)

    async def steps(call: Any) -> Any:
        ctx.members.delay = 0.05
        status, body = await call("POST", "/mixes/run")
        assert status == 200 and body["now"] == {"running": True, "left": 4}
        status, busy = await call("POST", "/mixes/run")
        assert (status, busy["code"]) == (409, "running")
        body = await _poll_until_idle(call)
        assert body["now"] == {"running": False, "left": 4}
        _, ready = await call("GET", "/mixes/ready")
        return ready

    ready = _session(ctx, steps)
    assert ready["mix"]["note"] == "Last few evenings you went for quiet piano."
    # The person's own act: no bell note, and the switch stays off.
    assert all_mixes(ctx)[0]["kind"] == "now" and not all_mixes(ctx)[0].get("notified")
    assert schedule.schedule_store(ctx).read()["on"] is False


def test_make_one_now_is_capped_at_five_a_day(ctx, clock: Clock) -> None:
    make_bot(ctx)

    async def steps(call: Any) -> Any:
        for left in (4, 3, 2, 1, 0):
            status, body = await call("POST", "/mixes/run")
            assert status == 200 and body["now"]["left"] == left
            await _poll_until_idle(call)
        status, body = await call("POST", "/mixes/run")
        assert (status, body["code"]) == (429, "cap")
        clock.ts += 86400
        status, body = await call("POST", "/mixes/run")
        return status, body["now"]["left"]

    assert _session(ctx, steps) == (200, 4)
    assert len(ctx.members.runs) == 6


def test_failed_make_one_now_runs_still_count_and_never_pause(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx)
    ctx.members.reply = Reply("nothing")

    async def steps(call: Any) -> Any:
        for _ in range(3):
            await call("POST", "/mixes/run")
            await _poll_until_idle(call)
        _, body = await call("GET", "/schedule")
        return body

    body = _session(ctx, steps)
    assert body["now"]["left"] == 2 and body["on"] is True and body["paused"] == ""


def test_make_one_now_without_a_bot(ctx) -> None:
    assert _call(ctx, "POST", "/mixes/run") == (409, {"error": "no Bot to ask", "code": "no_bot"})


# ── a mix run never plays ──


class Forbidden:
    """A seam a mix run must never touch: any use raises."""

    def __init__(self, name: str) -> None:
        self._name = name

    def __getattr__(self, attr: str) -> Any:
        raise AssertionError(f"a mix run used ctx.{self._name}.{attr}")


def test_a_mix_run_never_touches_the_chat_slot_or_the_browser(ctx) -> None:
    make_bot(ctx)
    ctx.chat_slots = Forbidden("chat_slots")
    ctx.browser = Forbidden("browser")
    turn_on(ctx)
    assert run_tick(ctx, at(4, 19)) is True
    assert len(all_mixes(ctx)) == 1


def test_the_picks_agent_still_holds_shell_files_and_browser_off() -> None:
    spec = json.loads((ROOT / "agents" / "picks.json").read_text(encoding="utf-8"))
    for tool in ("execute_bash", "fs_write", "@kirocrew-core/browser", "@kirocrew-core",
                 "@kirocrew-computer", "use_subagent"):
        assert tool in spec["excludedTools"]
    assert spec["tools"] == ["web_search", "web_fetch"]
    assert 'A request headed \\"Ready mix\\"'.replace("\\", "") in spec["prompt"]


# ── the timer ──


def test_the_manifest_starts_and_stops_the_timer() -> None:
    hooks = json.loads((ROOT / "app.json").read_text(encoding="utf-8"))["backend"]["hooks"]
    assert hooks["on_startup"] == "backend.schedule:on_startup"
    assert hooks["on_shutdown"] == "backend.schedule:on_shutdown"


def test_startup_starts_one_timer_and_shutdown_stops_it_and_the_run(ctx, monkeypatch: Any) -> None:
    looks: list[float] = []

    async def tick(c: Any, ts: float | None = None) -> None:
        looks.append(1.0)

    monkeypatch.setattr(schedule, "tick", tick)
    monkeypatch.setattr(schedule, "TICK_S", 0.01)

    async def go() -> tuple[int, bool]:
        await schedule.on_startup(ctx)
        timer = schedule._TIMERS[schedule._key(ctx)]
        await schedule.on_startup(ctx)  # a second start keeps the one timer
        assert schedule._TIMERS[schedule._key(ctx)] is timer
        await asyncio.sleep(0.05)
        await schedule.on_shutdown(ctx)
        return len(looks), timer.cancelled()

    count, cancelled = asyncio.run(go())
    assert count >= 2 and cancelled
    assert schedule._key(ctx) not in schedule._TIMERS


def _stop_mid_run(ctx: Any, ts: float) -> None:
    async def go() -> None:
        task = await schedule.tick(ctx, ts)
        assert task is not None
        await asyncio.sleep(0.05)
        await schedule.on_shutdown(ctx)

    asyncio.run(go())


def test_shutdown_stops_a_mix_run_and_records_it_stopped(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx)
    ctx.members.delay = 5
    _stop_mid_run(ctx, at(4, 19))
    doc = schedule.schedule_store(ctx).read()
    assert (doc["runs"][-1]["outcome"], doc["runs"][-1]["reason"]) == ("stopped", "shutdown")
    assert doc["fails"] == 0 and all_mixes(ctx) == []


def test_three_shutdowns_mid_run_never_pause_the_schedule(ctx) -> None:
    """check-mm1 LOW-2: a gateway restart says nothing of the Bot."""
    make_bot(ctx)
    turn_on(ctx, times=["08:00", "12:30", "19:00"])
    ctx.members.delay = 5
    for hour, minute in ((8, 0), (12, 30), (19, 0)):
        _stop_mid_run(ctx, at(4, hour, minute))
    body = _call(ctx, "GET", "/schedule")[1]
    assert (body["on"], body["paused"]) == (True, "")
    assert schedule.schedule_store(ctx).read()["fails"] == 0
    # A stopped run still spent its turn: it counts toward the cap of 3.
    turn_on(ctx, times=["21:00"])
    ctx.members.delay = 0
    assert run_tick(ctx, at(4, 21)) is False


# ── races (check-mm1 MED-1) ──


@pytest.fixture
def slow_reads(monkeypatch: Any) -> None:
    """Every schedule read takes 50 ms, so a check-then-start without the lock always interleaves."""
    real = schedule.ScheduleStore.read

    def slow(self: Any) -> dict[str, Any]:
        time.sleep(0.05)
        return real(self)

    monkeypatch.setattr(schedule.ScheduleStore, "read", slow)


class PressRequest:
    """``POST /mixes/run`` as the route sees it (it reads no body)."""

    app: dict[str, Any] = {"state": None}


async def _press(ctx: Any) -> int:
    return (await schedule.handle_run_now(PressRequest(), ctx)).status  # type: ignore[arg-type]


async def _until_idle(ctx: Any) -> None:
    for _ in range(500):
        if not schedule.running(ctx):
            return
        await asyncio.sleep(0.01)
    raise AssertionError("the run never ended")


def test_two_presses_at_once_start_one_run(ctx, slow_reads: None) -> None:
    make_bot(ctx)
    ctx.members.delay = 0.2

    async def go() -> list[int]:
        statuses = await asyncio.gather(_press(ctx), _press(ctx))
        await _until_idle(ctx)
        return sorted(statuses)

    assert asyncio.run(go()) == [200, 409]
    assert len(ctx.members.runs) == 1


def test_two_presses_at_once_cannot_beat_the_cap(ctx, slow_reads: None) -> None:
    make_bot(ctx)

    async def go() -> tuple[list[int], int]:
        for _ in range(4):
            assert await _press(ctx) == 200
            await _until_idle(ctx)
        ctx.members.delay = 0.2
        both = await asyncio.gather(_press(ctx), _press(ctx))
        await _until_idle(ctx)
        return sorted(both), await _press(ctx)

    assert asyncio.run(go()) == ([200, 409], 429)
    assert len(ctx.members.runs) == 5
    assert schedule.runs_today(schedule.schedule_store(ctx).read(), "now", mixes.now()) == 5


def test_a_tick_racing_a_press_starts_one_run(ctx, clock: Clock, slow_reads: None) -> None:
    make_bot(ctx)
    turn_on(ctx)
    clock.ts = at(4, 19)
    ctx.members.delay = 0.2

    async def go() -> tuple[bool, int, bool]:
        task, status = await asyncio.gather(schedule.tick(ctx, at(4, 19)), _press(ctx))
        tracked = schedule.running(ctx)  # the one run going is the one tracked
        await _until_idle(ctx)
        return task is not None, status, tracked

    started, status, tracked = asyncio.run(go())
    assert len(ctx.members.runs) == 1 and tracked
    assert started != (status == 200)  # exactly one of the two started


# ── the last run (check-mm2 MED-1) ──


def test_last_names_the_newest_run_in_the_contract_shape(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx)
    assert run_tick(ctx, at(4, 19)) is True
    assert _call(ctx, "GET", "/schedule")[1]["last"] == {
        "kind": "scheduled", "outcome": "made", "reason": None, "at": "2027-01-05T03:00:00+00:00",
    }


class AcpError(Exception):
    pass


class TurnRefused(Exception):
    pass


@pytest.mark.parametrize(("error", "reply", "reason"), [
    (AcpError("KAS runs on Kiro Crew's own engine. Not signed in to Kiro. Sign in from Settings."), None,
     "not_signed_in"),
    (asyncio.TimeoutError(), None, "timeout"),
    (TurnRefused("Crew is too busy"), None, "busy"),
    (None, "Nothing good today.", "bad_reply"),
    (None, 'Hmm.\n```mood-music\n{"question": "What kind?"}\n```', "no_picks"),
    (RuntimeError("Traceback (most recent call last): /home/x/secret.py line 3"), None, None),
])
def test_last_gives_a_failed_run_one_plain_code(ctx, error: Any, reply: Any, reason: Any) -> None:
    make_bot(ctx)
    turn_on(ctx)
    ctx.members.run_error = error
    if reply is not None:
        ctx.members.reply = Reply(reply)
    assert run_tick(ctx, at(4, 19)) is True
    last = _call(ctx, "GET", "/schedule")[1]["last"]
    assert (last["kind"], last["outcome"], last["reason"]) == ("scheduled", "failed", reason)
    assert reason in (None, "not_signed_in", "timeout", "no_bot", "no_picks", "bad_reply", "busy")


def test_last_says_no_bot_when_the_switch_went_off_for_it(ctx) -> None:
    turn_on(ctx)
    assert run_tick(ctx, at(4, 19)) is True
    last = _call(ctx, "GET", "/schedule")[1]["last"]
    assert (last["outcome"], last["reason"]) == ("failed", "no_bot")


def test_last_for_a_stopped_run_and_never_raw_text(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx)
    ctx.members.delay = 5
    _stop_mid_run(ctx, at(4, 19))
    last = _call(ctx, "GET", "/schedule")[1]["last"]
    assert (last["outcome"], last["reason"]) == ("stopped", None)
    for raw in ("SandboxUnavailableError", "AcpError", "error", "shutdown", "cap", 7, None):
        assert schedule.plain_reason(raw) is None


def test_last_skips_runs_still_going_and_cap_skips(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx, times=["08:00", "12:30", "19:00"])
    for hour, minute in ((8, 0), (12, 30), (19, 0)):
        run_tick(ctx, at(4, hour, minute))
    turn_on(ctx, times=["21:00"])
    run_tick(ctx, at(4, 21))  # skipped: cap
    store = schedule.schedule_store(ctx)
    store.add_run({"at": at(4, 22), "kind": "now", "slot": "now x", "outcome": "running", "reason": ""})
    last = _call(ctx, "GET", "/schedule")[1]["last"]
    assert (last["kind"], last["outcome"], last["at"]) == ("scheduled", "made", "2027-01-05T03:00:00+00:00")


# ── midnight (check-mm1 LOW-1) ──


def test_a_time_just_before_midnight_keeps_its_whole_window(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx, times=["23:59"])
    assert run_tick(ctx, at(5, 0, 3, 59)) is True
    assert schedule.schedule_store(ctx).read()["runs"][-1]["slot"] == "2027-01-04 23:59"
    assert run_tick(ctx, at(5, 0, 3, 59)) is False  # once
    assert run_tick(ctx, at(5, 0, 4)) is False  # the window is 5 minutes


def test_a_late_time_counts_on_its_own_day_and_days(ctx) -> None:
    make_bot(ctx)
    turn_on(ctx, times=["23:58"], days="weekdays")
    # Friday 23:58, looked at on Saturday 00:01: it is Friday's time.
    assert run_tick(ctx, at(9, 0, 1)) is True
    assert schedule.schedule_store(ctx).read()["runs"][-1]["slot"] == "2027-01-08 23:58"
    # Saturday 23:58, looked at on Sunday 00:01: weekends are off.
    assert run_tick(ctx, at(10, 0, 1)) is False


# ── switch off mid-run (check-mm1 INFO-1) ──


def test_no_bell_note_when_the_switch_went_off_during_the_run(ctx, pushes: list[str]) -> None:
    make_bot(ctx)
    turn_on(ctx)
    ctx.members.delay = 0.1

    async def go() -> None:
        task = await schedule.tick(ctx, at(4, 19))
        assert task is not None
        await asyncio.sleep(0.02)
        await asyncio.to_thread(lambda: schedule.schedule_store(ctx).change(on=False))
        await task

    asyncio.run(go())
    assert pushes == [] and len(all_mixes(ctx)) == 1


def test_a_damaged_schedule_file_reads_as_off(ctx) -> None:
    (Path(ctx.data_dir) / "schedule.json").write_text("{not json", encoding="utf-8")
    assert _call(ctx, "GET", "/schedule")[1]["on"] is False
