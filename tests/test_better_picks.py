"""Better picks: soft likes and skips, examples by mood, the sooner first fold, the measure.

No server here: the store, ``near.refresh`` and the route handlers are called
directly, with a fake embedder that turns words into a bag-of-words vector.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from backend import near, routes, store as store_mod
from backend.play_request import SUMMARY_LIMITS, memory_summary
from backend.store import MoodStore

WORDS = ["rain", "calm", "quiet", "night", "gym", "loud", "run", "happy", "sad", "piano"]


class Clock:
    def __init__(self, t: float = 10_000.0) -> None:
        self.t = t

    def __call__(self) -> float:
        return self.t


class FakeEmbed:
    """``ctx.embed`` with one dimension per word in :data:`WORDS`."""

    model_id = "fake-bow"

    def __init__(self, *, broken: bool = False) -> None:
        self.broken = broken
        # Another model: vectors kept for the working one are not its own.
        self.model_id = "fake-broken" if broken else "fake-bow"
        self.calls: list[str] = []

    def embed_sync(self, text: str) -> list[float] | None:
        self.calls.append(text)
        if self.broken:
            return None
        low = text.casefold()
        return [1.0 if w in low else 0.0 for w in WORDS] + [0.01]

    async def run(self, func: Any, *args: Any, **kwargs: Any) -> Any:
        return await asyncio.to_thread(func, *args, **kwargs)


def pick(title: str) -> dict[str, Any]:
    return {"title": title, "artist": "A", "why": "", "tags": [], "source": "youtube"}


def make(tmp_path: Path) -> tuple[MoodStore, Clock]:
    clock = Clock()
    return MoodStore(tmp_path / "state.json", now=clock), clock


def memory_of(s: MoodStore, kind: str) -> list[dict[str, Any]]:
    return [m for m in s.snapshot()["memory"] if m["kind"] == kind]


# ── soft likes and skips ──


def test_a_song_played_to_its_end_is_a_soft_like_once(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    q = s.set_queue([pick("A"), pick("B")], source="r", mood_tags=["rain", "calm"])
    s.set_playback(pick_id=q[0]["id"])
    clock.t += 200
    assert s.claim_ended(q[0]["id"]) is True
    s.claim_ended(q[0]["id"])
    liked = memory_of(s, "liked")
    assert [(m["title"], m.get("soft"), m.get("moods")) for m in liked] == [("A", True, ["rain", "calm"])]
    assert s.snapshot()["stats"]["soft_liked"] == 1
    # A soft like is never a verdict on the pick, and still counts as known.
    assert s.snapshot()["queue"][0]["feedback"] == ""
    assert ("a", "a") in s.avoid_lists()["known"]


def test_an_ending_soon_after_the_start_or_after_a_press_counts_nothing(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    q = s.set_queue([pick("Short"), pick("Pressed"), pick("C")], source="r")
    s.set_playback(pick_id=q[0]["id"])
    clock.t += store_mod.SOFT_LIKE_MIN_S - 1
    s.claim_ended(q[0]["id"])
    s.set_playback(pick_id=q[1]["id"])
    s.set_feedback(q[1]["id"], "skipped")
    clock.t += 300
    s.claim_ended(q[1]["id"])
    assert [m for m in s.snapshot()["memory"] if m.get("soft")] == []


def test_continuous_play_off_still_hears_a_song_played_to_its_end(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    s.set_settings(continuous=False)
    q = s.set_queue([pick("A")], source="r")
    s.set_playback(pick_id=q[0]["id"])
    clock.t += 200
    assert s.claim_ended(q[0]["id"]) is False
    assert [m["title"] for m in memory_of(s, "liked")] == ["A"]


def test_a_song_replaced_early_is_a_soft_skip_that_never_bars_it(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    q = s.set_queue([pick("A"), pick("B")], source="r")
    s.set_playback(pick_id=q[0]["id"])
    clock.t += 20
    s.set_playback(pick_id=q[1]["id"])
    skipped = memory_of(s, "skipped")
    assert [(m["title"], m.get("soft")) for m in skipped] == [("A", True)]
    assert s.avoid_lists()["skipped"] == []
    assert s.snapshot()["stats"]["soft_skipped"] == 1


def test_no_soft_skip_after_the_window_an_ending_a_replay_or_a_new_list(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    q = s.set_queue([pick("A"), pick("B"), pick("C")], source="r")
    s.set_playback(pick_id=q[0]["id"])
    clock.t += store_mod.SOFT_SKIP_S + 1
    s.set_playback(pick_id=q[1]["id"])          # listened long enough
    clock.t += 5
    s.set_playback(pick_id=q[1]["id"])          # a replay of the same song
    clock.t += store_mod.SOFT_LIKE_MIN_S
    s.claim_ended(q[1]["id"])
    s.set_playback(pick_id=q[2]["id"])          # B ended: going on is no skip
    clock.t += 5
    new = s.set_queue([pick("New")], source="r2")
    s.set_playback(pick_id=new[0]["id"])        # C left with its list: no skip
    assert memory_of(s, "skipped") == []


def test_a_press_after_a_soft_like_makes_it_plain(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    q = s.set_queue([pick("A")], source="r")
    s.set_playback(pick_id=q[0]["id"])
    clock.t += 200
    s.claim_ended(q[0]["id"])
    s.set_feedback(q[0]["id"], "liked")
    (liked,) = memory_of(s, "liked")
    assert "soft" not in liked
    stats = s.snapshot()["stats"]
    assert (stats["liked"], stats["soft_liked"], stats["queued"]) == (1, 1, 1)


def test_the_fold_reads_soft_items_as_weaker(tmp_path: Path) -> None:
    from backend import taste

    msg = taste.build_fold_request(
        [{"kind": "liked", "title": "A", "soft": True}, {"kind": "skipped", "title": "B", "soft": True},
         {"kind": "liked", "title": "C"}], None)
    assert '1. liked (played to the end): "A"' in msg
    assert '2. skipped (changed early): "B"' in msg
    assert '3. liked: "C"' in msg
    assert "count it weaker than a press" in msg


# ── examples by mood ──


def _liked_under(s: MoodStore, clock: Clock, mood: list[str], titles: list[str]) -> None:
    q = s.set_queue([pick(t) for t in titles], source="r" + mood[0], mood_tags=mood)
    for p in q:
        clock.t += 1
        s.set_feedback(p["id"], "liked")


def test_examples_come_from_the_closest_mood_first(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    _liked_under(s, clock, ["rain", "quiet"], [f"Rain {i}" for i in range(6)])
    _liked_under(s, clock, ["gym", "loud"], [f"Gym {i}" for i in range(12)])
    ctx = SimpleNamespace(embed=FakeEmbed())
    clock.t += 10
    assert asyncio.run(near.refresh(ctx, s, "a quiet night with rain")) is True
    snap = s.snapshot()
    liked = next(ln for ln in memory_summary(snap["memory"])[0] if ln.startswith("Liked"))
    titles = [t.split('"')[1] for t in liked.split(": ", 1)[1].split("; ")]
    # Newest first would lead with the gym songs; the rain ones lead now, newest first among them.
    assert titles[:6] == [f"Rain {i}" for i in range(5, -1, -1)]
    assert len(titles) == SUMMARY_LIMITS["liked"]
    # Before the scores, newest first, as before.
    s.set_near("x", None)
    plain = next(ln for ln in memory_summary(s.snapshot()["memory"])[0] if ln.startswith("Liked"))
    assert plain.split(": ", 1)[1].startswith('"Gym 11"')


def test_an_item_from_before_the_stamp_takes_its_mood_from_the_moment(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    moment = s.add_moment("rainy calm evening", tags=["rain", "calm"])
    s.set_queue([pick("Old one")], source="r", moment_id=moment["id"])
    s.add_memory("liked", title="Old one", artist="A", origin="app")
    s.add_memory("liked", title="No mood", artist="A", origin="app")
    inputs = s.near_inputs()
    by_title = {m["title"]: inputs.get(m["id"]) for m in memory_of(s, "liked")}
    assert by_title == {"Old one": ["rain; calm"], "No mood": None}


def test_a_like_given_after_the_scores_counts_as_the_nearest(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    _liked_under(s, clock, ["gym"], ["Gym 0"])
    asyncio.run(near.refresh(SimpleNamespace(embed=FakeEmbed()), s, "rain"))
    clock.t += 5
    _liked_under(s, clock, ["rain"], ["Rain now"])
    nears = {m["title"]: m.get("near") for m in memory_of(s, "liked")}
    assert nears["Rain now"] == 1.0 and nears["Gym 0"] < 0.1


def test_no_embedder_or_a_failed_embed_goes_back_to_newest_first(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    _liked_under(s, clock, ["rain"], ["A"])
    asyncio.run(near.refresh(SimpleNamespace(embed=FakeEmbed()), s, "rain"))
    assert "near" in memory_of(s, "liked")[0]
    for ctx in (SimpleNamespace(), SimpleNamespace(embed=None), SimpleNamespace(embed=FakeEmbed(broken=True))):
        asyncio.run(near.refresh(SimpleNamespace(embed=FakeEmbed()), s, "rain"))
        assert asyncio.run(near.refresh(ctx, s, "rain")) is False
        assert all("near" not in m for m in s.snapshot()["memory"])


def test_an_embed_that_raises_never_fails_the_request(tmp_path: Path) -> None:
    s, _ = make(tmp_path)

    class Boom(FakeEmbed):
        async def run(self, *_a: Any, **_k: Any) -> Any:
            raise RuntimeError("pool gone")

    assert asyncio.run(near.refresh(SimpleNamespace(embed=Boom()), s, "rain")) is False


def test_vectors_are_kept_so_a_mood_seen_before_is_not_embedded_again(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    _liked_under(s, clock, ["night", "piano"], ["A"])
    embed = FakeEmbed()
    near._CACHE.clear()
    asyncio.run(near.refresh(SimpleNamespace(embed=embed), s, "sad piano"))
    first = len(embed.calls)
    asyncio.run(near.refresh(SimpleNamespace(embed=embed), s, "sad piano"))
    assert first == 2 and len(embed.calls) == first


# ── nearby inputs ──


def test_empty_memory_and_only_skips(tmp_path: Path) -> None:
    lines, ids = memory_summary([])
    assert "Liked, recent examples: none yet" in lines and ids == []
    assert not any("soft" in ln for ln in lines)
    s, clock = make(tmp_path)
    assert asyncio.run(near.refresh(SimpleNamespace(embed=FakeEmbed()), s, "rain")) is True
    q = s.set_queue([pick(f"S{i}") for i in range(12)], source="r", mood_tags=["loud"])
    for p in q:
        s.set_feedback(p["id"], "skipped")
    lines, ids = memory_summary(s.snapshot()["memory"])
    skipped = next(ln for ln in lines if ln.startswith("Skipped"))
    assert skipped.count('"') == 2 * SUMMARY_LIMITS["skipped"]
    assert "Liked, recent examples: none yet" in lines


def test_a_full_memory_with_scores_and_soft_items_stays_under_the_total() -> None:
    mem: list[dict[str, Any]] = []
    caps = store_mod.MEMORY_CAPS
    long = "x" * 300
    for kind in ("note", "dislike", "mood"):
        mem += [{"id": f"{kind}{i}", "kind": kind, "text": f"{kind} {i} {long}", "origin": "user",
                 "last_used_at": i} for i in range(caps[kind])]
    for kind in ("liked", "skipped", "known"):
        mem += [{"id": f"{kind}{i}", "kind": kind, "title": f"{kind} {i} {long}", "artist": long, "origin": "app",
                 "last_used_at": i, "near": (i % 10) / 10, "soft": kind != "known" and i % 2 == 0}
                for i in range(caps[kind])]
    profile = {side: [{"text": "p" * 120, "origin": "app"}] * 12 for side in ("likes", "dislikes")}
    lines, _ = memory_summary(mem, profile)
    assert len("\n".join(lines).encode("utf-16-le")) // 2 <= SUMMARY_LIMITS["total"]
    # The person's words fill the room first; the examples are what the total cuts.
    assert lines[1].startswith("Notes from the person")


# ── the sooner first fold ──


def test_the_first_fold_waits_for_five_then_twenty(tmp_path: Path) -> None:
    s, _ = make(tmp_path)
    for i in range(store_mod.FOLD_FIRST - 1):
        s.add_memory("liked", title=f"L{i}", origin="app")
    assert s.begin_fold() is None
    s.add_memory("liked", title="L last", origin="app")
    items = s.begin_fold()
    assert items is not None
    s.finish_fold({"likes": [{"id": "x", "text": "quiet", "origin": "app", "sources": []}], "dislikes": []}, items)
    assert s.snapshot()["taste_status"]["every"] == store_mod.FOLD_EVERY


# ── the measure ──


def test_the_measure_counts_queued_presses_checks_and_turn_cost(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    q = s.set_queue([pick(f"P{i}") for i in range(4)], source="r")
    s.set_feedback(q[0]["id"], "liked")
    s.set_feedback(q[0]["id"], "liked")      # the same press again counts once
    s.set_feedback(q[1]["id"], "skipped")
    s.record_verify(4, 1)
    assert s.record_turn("r1-10", {"elapsed_ms": 9000, "credits": 0.5}) is True
    assert s.record_turn("r1-10", {"elapsed_ms": 9000, "credits": 0.5}) is False
    assert s.record_turn("r2-10", {"credits": "lots"}) is True
    assert s.record_turn("r3-10", None) is False
    st = s.snapshot()["stats"]
    assert (st["queued"], st["liked"], st["skipped"], st["turns"], st["credits"], st["elapsed_ms"]) == (4, 1, 1, 2, 0.5, 9000)
    assert (st["like_rate"], st["skip_rate"], st["keep_rate"], st["credits_per_turn"]) == (0.25, 0.25, 0.8, 0.25)
    assert st["since"] == 10_000.0


def test_a_damaged_measure_or_near_record_is_read_as_empty(tmp_path: Path) -> None:
    path = tmp_path / "state.json"
    path.write_text(json.dumps({"stats": {"liked": "many", "turns": -1, "credits": 2.5},
                                "near": {"mood": 3, "scores": []}}), encoding="utf-8")
    snap = MoodStore(path, now=Clock()).snapshot()
    assert (snap["stats"]["liked"], snap["stats"]["turns"], snap["stats"]["credits"]) == (0, 0, 2.5)
    assert "near" not in snap


# ── the routes, called directly ──


class FakeRequest:
    def __init__(self, body: Any, state: Any = None) -> None:
        self._body = body
        self.app = {"state": state}

    async def json(self, *, loads: Any = json.loads) -> Any:
        return loads(json.dumps(self._body))


def test_the_near_route_answers_the_state_and_refuses_a_bad_mood(tmp_path: Path) -> None:
    ctx = SimpleNamespace(data_dir=tmp_path, embed=FakeEmbed())
    s = routes._store(ctx)
    q = s.set_queue([pick("A")], source="r", mood_tags=["gym"])
    s.set_feedback(q[0]["id"], "liked")
    resp = asyncio.run(routes._handle_near(FakeRequest({"mood": "rain"}), ctx))
    body = json.loads(resp.text)
    assert resp.status == 200 and [m["near"] for m in body["memory"] if m["kind"] == "liked"] == [0.0]
    assert asyncio.run(routes._handle_near(FakeRequest({"mood": ""}), ctx)).status == 400
    assert asyncio.run(routes._handle_near(FakeRequest({"mood": "x" * 201}), ctx)).status == 400
    # An older Kiro Crew without ``ctx.embed``: the state as it is.
    old = SimpleNamespace(data_dir=tmp_path)
    assert asyncio.run(routes._handle_near(FakeRequest({"mood": "rain"}), old)).status == 200


def test_a_slow_embed_never_holds_the_near_route_past_its_wait(tmp_path: Path, monkeypatch: Any) -> None:
    class Slow(FakeEmbed):
        async def run(self, func: Any, *args: Any, **kwargs: Any) -> Any:
            await asyncio.sleep(5)
            return {}

    monkeypatch.setattr(routes, "NEAR_WAIT_S", 0.05)
    ctx = SimpleNamespace(data_dir=tmp_path, embed=Slow())

    async def go() -> int:
        resp = await routes._handle_near(FakeRequest({"mood": "rain"}), ctx)
        for task in asyncio.all_tasks() - {asyncio.current_task()}:
            task.cancel()
        return resp.status

    assert asyncio.run(asyncio.wait_for(go(), 2)) == 200


def test_the_verify_route_counts_the_turn_cost_from_the_reply_row(tmp_path: Path, monkeypatch: Any) -> None:
    class Slots:
        async def transcript(self, _state: Any, _key: str) -> list[dict[str, Any]]:
            return [{"role": "user", "content": "hi"},
                    {"role": "assistant", "content": "picks", "meta": {"turn_stats": {"elapsed_ms": 1200, "credits": 0.3}}}]

    async def no_checks(picks: list[Any], _fetch: Any, **_k: Any) -> Any:
        return picks, {"recent": 1}

    monkeypatch.setattr(routes.verify, "verify_picks", no_checks)
    ctx = SimpleNamespace(data_dir=tmp_path, chat_slots=Slots())
    body = {"picks": [{"title": "T", "artist": "A", "source": "spotify", "tier": "anchor", "arc": "stay",
                       "why": "", "tags": []}]}
    for _ in range(2):
        resp = asyncio.run(routes._handle_verify(FakeRequest(body, state=object()), ctx))
        assert resp.status == 200
    st = routes._store(ctx).snapshot()["stats"]
    assert (st["verify_kept"], st["verify_dropped"], st["turns"], st["credits"]) == (2, 2, 1, 0.3)


# ── after the non-author check ──


def test_a_short_song_that_ended_with_continuous_off_is_no_soft_skip(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    s.set_settings(continuous=False)
    q = s.set_queue([pick("Short"), pick("Next")], source="r")
    s.set_playback(pick_id=q[0]["id"])
    clock.t += 45
    assert s.claim_ended(q[0]["id"]) is False   # refused, but the ending is seen
    clock.t += 10
    s.set_playback(pick_id=q[1]["id"])
    assert [m for m in s.snapshot()["memory"] if m.get("soft")] == []
    # Changed early without an ending is still a soft skip.
    clock.t += 10
    s.set_playback(pick_id=q[0]["id"])
    assert [(m["title"], m["kind"]) for m in s.snapshot()["memory"] if m.get("soft")] == [("Next", "skipped")]


def test_none_yet_only_for_an_empty_kind_and_a_cut_kind_leaves_no_line() -> None:
    long = "x" * 300
    mem = [{"id": f"n{i}", "kind": "note", "text": f"n{i} {long}", "origin": "user", "last_used_at": i} for i in range(30)]
    mem += [{"id": f"d{i}", "kind": "dislike", "text": f"d{i} {long}", "origin": "user", "last_used_at": i} for i in range(30)]
    mem += [{"id": f"l{i}", "kind": "liked", "title": f"l{i} {long}", "artist": long, "origin": "app", "last_used_at": i}
            for i in range(15)]
    mem += [{"id": f"s{i}", "kind": "skipped", "title": f"s{i} {long}", "artist": long, "origin": "app", "last_used_at": i}
            for i in range(10)]
    mem += [{"id": f"k{i}", "kind": "known", "title": f"k{i} {long}", "artist": long, "origin": "app", "last_used_at": i}
            for i in range(40)]
    lines, _ = memory_summary(mem)
    heads = [ln.split(":")[0] for ln in lines]
    # The total cut the known songs: no line, never a false "none yet".
    assert "Already known, do not pick as explore" not in heads
    assert not any(ln.endswith("none yet") and not ln.startswith("Recent moods") for ln in lines)
    assert "Recent moods: none yet" in lines


class FakeBatch(FakeEmbed):
    """A level-10 host: ``embed_batch`` answers an ``EmbedBatchResult``-like object."""

    def __init__(self, *, ready: bool = True) -> None:
        super().__init__()
        self.ready = ready
        self.batches: list[int] = []
        self.ran = 0

    async def embed_batch(self, texts: list[str], *, instruction: str | None = None) -> Any:
        self.batches.append(len(texts))
        if not self.ready:
            return SimpleNamespace(ready=False, vectors=[], reason="not_ready")
        return SimpleNamespace(ready=True, vectors=[FakeEmbed.embed_sync(self, t) for t in texts], reason="")

    async def run(self, func: Any, *args: Any, **kwargs: Any) -> Any:
        self.ran += 1
        return await super().run(func, *args, **kwargs)


def test_embed_batch_is_used_when_the_host_has_it_in_chunks_of_64(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    for i in range(100):
        q = s.set_queue([pick(f"S{i}")], source=f"r{i}", mood_tags=[f"rain {i}"])
        s.set_feedback(q[0]["id"], "liked")
    near._CACHE.clear()
    embed = FakeBatch()
    assert asyncio.run(near.refresh(SimpleNamespace(embed=embed), s, "rain")) is True
    assert embed.batches == [64, 37] and embed.ran == 0 and embed.calls == [t for t in embed.calls]
    assert all(m.get("near", 0) > 0.5 for m in memory_of(s, "liked"))
    # Seen before: nothing is embedded again.
    asyncio.run(near.refresh(SimpleNamespace(embed=embed), s, "rain"))
    assert embed.batches == [64, 37]


def test_a_batch_that_is_not_ready_goes_back_to_newest_first(tmp_path: Path) -> None:
    s, clock = make(tmp_path)
    _liked_under(s, clock, ["rain"], ["A"])
    asyncio.run(near.refresh(SimpleNamespace(embed=FakeEmbed()), s, "rain"))
    near._CACHE.clear()
    embed = FakeBatch(ready=False)
    assert asyncio.run(near.refresh(SimpleNamespace(embed=embed), s, "rain")) is False
    assert embed.ran == 0 and all("near" not in m for m in s.snapshot()["memory"])


def test_the_vector_cache_holds_under_threads_at_its_cap(monkeypatch: Any) -> None:
    import threading

    monkeypatch.setattr(near, "MAX_CACHED", 7)
    near._CACHE.clear()
    errors: list[BaseException] = []

    def work(n: int) -> None:
        try:
            for _ in range(20):
                near._embed_all(FakeEmbed(), [f"rain {n} {i}" for i in range(30)])
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=work, args=(n,)) for n in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == [] and len(near._CACHE) <= 7
