"""A scripted replay of one listener, before and after the better-picks change: what the DJ gets to read.

Run from the repository root: ``python tests/replay_picks.py``. Offline and
deterministic: the store is driven through its own calls with a fixed clock, and
the embedder is a bag-of-words stand-in for ``ctx.embed``. It measures the
request's inputs, not the DJ's answers (no model runs here):

- examples sent: liked / skipped songs the request carries;
- on-mood share: of the liked examples, how many were liked under the mood asked now;
- signals kept: reactions the app learned from (presses, plus soft ones after);
- first profile: reactions before the first taste fold may run.

"Before" replays the same listening through the earlier rules: only presses count,
5 + 5 examples newest first, the first fold after 20.
"""

from __future__ import annotations

import asyncio
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend import near, play_request, store as store_mod  # noqa: E402
from backend.store import MoodStore  # noqa: E402

WORDS = ["rain", "quiet", "night", "gym", "loud", "run", "happy", "morning", "sun"]


class Embed:
    model_id = "replay-bow"

    def embed_sync(self, text: str) -> list[float]:
        low = text.casefold()
        return [1.0 if w in low else 0.0 for w in WORDS] + [0.01]

    async def run(self, func, *args, **kwargs):  # noqa: ANN001, ANN002, ANN003, ANN201
        return func(*args, **kwargs)


#: (mood tags, songs, and what the person did with each: like, skip, end, early, none)
SESSIONS = [
    (["rain", "quiet", "night"], "Rain", "like like end end like early end like skip end like end early like end end".split()),
    (["gym", "loud", "run"], "Gym", "like end like like early like end like like skip like end like like end like like end like like".split()),
    (["happy", "morning", "sun"], "Sun", "like end skip like early like end like like end".split()),
]
ASK = "a quiet rainy night"


def replay(root: Path) -> MoodStore:
    t = [1_800_000_000.0]
    s = MoodStore(root / "state.json", now=lambda: t[0])
    for tags, name, acts in SESSIONS:
        for chunk in range(0, len(acts), 12):
            queue = s.set_queue([{"title": f"{name} {chunk + i}", "artist": name, "why": "", "tags": [],
                                  "source": "youtube"} for i in range(len(acts[chunk:chunk + 12]))],
                                source=f"r-{name}-{chunk}", mood_tags=tags)
            for pick, act in zip(queue, acts[chunk:chunk + 12]):
                s.set_playback(pick_id=pick["id"])
                if act == "early":
                    t[0] += 20
                    continue                     # the next start replaces it
                if act in ("like", "skip"):
                    s.set_feedback(pick["id"], "liked" if act == "like" else "skipped")
                if act == "skip":
                    t[0] += 20
                    continue
                t[0] += 210
                s.claim_ended(pick["id"])
    return s


def liked_titles(lines: list[str]) -> list[str]:
    line = next(ln for ln in lines if ln.startswith("Liked, recent examples"))
    rest = line.split(": ", 1)[1]
    return [] if rest == "none yet" else [p.split('"')[1] for p in rest.split("; ")]


def count(lines: list[str], head: str) -> int:
    line = next((ln for ln in lines if ln.startswith(head)), "")
    return 0 if not line or line.endswith("none yet") else line.split(": ", 1)[1].count('" - ')


def main() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        s = replay(Path(tmp))
        asyncio.run(near.refresh(SimpleNamespace(embed=Embed()), s, ASK))
        snap = s.snapshot()
        memory = snap["memory"]

        # Before: presses only, 5 + 5 newest first.
        pressed = [{k: v for k, v in m.items() if k != "near"} for m in memory if not m.get("soft")]
        old_limits = {**play_request.SUMMARY_LIMITS, "liked": 5, "skipped": 5, "softLiked": 0, "softSkipped": 0}
        new_limits = dict(play_request.SUMMARY_LIMITS)
        play_request.SUMMARY_LIMITS.update(old_limits)
        before = play_request.memory_summary(pressed)[0]
        play_request.SUMMARY_LIMITS.update(new_limits)
        after = play_request.memory_summary(memory)[0]

        def on_mood(lines: list[str]) -> str:
            titles = liked_titles(lines)
            hits = sum(1 for t in titles if t.startswith("Rain"))
            return f"{hits}/{len(titles)}"

        stats = snap["stats"]
        rows = [
            ("liked examples sent", count(before, "Liked, recent"), count(after, "Liked, recent")),
            ("skipped examples sent", count(before, "Skipped, recent"), count(after, "Skipped, recent")),
            ("soft likes / skips sent", 0, f"{count(after, 'Played to the end')} / {count(after, 'Changed within')}"),
            ("liked examples on the mood asked", on_mood(before), on_mood(after)),
            ("signals kept (reactions learned from)", stats["liked"] + stats["skipped"],
             stats["liked"] + stats["skipped"] + stats["soft_liked"] + stats["soft_skipped"]),
            ("reactions before the first profile", 20, store_mod.FOLD_FIRST),
            ("taste summary size (chars)", len("\n".join(before)), len("\n".join(after))),
        ]
        print(f"Replay: {sum(len(a) for _, _, a in SESSIONS)} plays over 3 moods, then a request for {ASK!r}.\n")
        print("| measure | before | after |")
        print("|---|---|---|")
        for name, b, a in rows:
            print(f"| {name} | {b} | {a} |")
        print("\nstats in /state after the replay:", {k: stats[k] for k in (
            "queued", "liked", "skipped", "soft_liked", "soft_skipped", "like_rate", "skip_rate",
            "soft_like_rate", "soft_skip_rate")})
        print("\nliked examples, before:", ", ".join(liked_titles(before)))
        print("liked examples, after: ", ", ".join(liked_titles(after)))


if __name__ == "__main__":
    main()
