"""Examples picked by mood: the liked and skipped songs given under feelings like the one asked now.

A request carries a few liked and skipped songs as examples (``play_request.py``).
Newest first is a poor choice when the person's history spans moods: songs liked
on a workout morning tell the DJ little about a rainy night. So the backend embeds
the mood asked now and the moods each liked / skipped item was given under
(``MoodStore.near_inputs``) with the host's shared embedder (``ctx.embed``), and
keeps each item's closeness, 0 to 1 (``MoodStore.set_near``). Both request
builders then order the examples closest mood first, and newest first among
equals. The picks themselves are never re-sorted: the DJ's stay -> turn -> lift
order stands.

It only reorders what the request already may carry. With no embedder (an older
Kiro Crew, no model, a failed embed) the scores are forgotten and the examples
are newest first, as they always were.

Mood words are short and embed in milliseconds; vectors are kept in memory, so
only a mood not seen yet is embedded again.
"""

from __future__ import annotations

import asyncio
import logging
import math
from collections import OrderedDict
from typing import Any

logger = logging.getLogger(__name__)

#: The most mood texts one refresh embeds (the item moods plus the one asked).
MAX_TEXTS = 200
#: Vectors kept in memory, by model and text; the oldest leave first.
#: shortcut: process memory only, lost on a restart; persist with the space signature if embeds get slow.
MAX_CACHED = 1000
_CACHE: OrderedDict[tuple[str, str], list[float] | None] = OrderedDict()


def _cosine(a: list[float], b: list[float]) -> float:
    if len(a) != len(b) or not a:
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def _embed_all(embedder: Any, texts: list[str]) -> dict[str, list[float]]:
    """Each text's vector; runs on the host's embed pool. A text that fails is left out."""
    model = str(getattr(embedder, "model_id", "") or "")
    out: dict[str, list[float]] = {}
    for text in texts:
        key = (model, text)
        if key in _CACHE:
            _CACHE.move_to_end(key)
            vector = _CACHE[key]
        else:
            vector = embedder.embed_sync(text)
            if not (isinstance(vector, list) and vector and all(isinstance(x, (int, float)) for x in vector)):
                vector = None
            if vector is not None:
                _CACHE[key] = vector
                while len(_CACHE) > MAX_CACHED:
                    _CACHE.popitem(last=False)
        if vector is not None:
            out[text] = vector
    return out


def scores(query: str, inputs: dict[str, list[str]], vectors: dict[str, list[float]]) -> dict[str, float] | None:
    """Each item's closeness to *query*: its closest mood. ``None`` when *query* has no vector."""
    target = vectors.get(query)
    if target is None:
        return None
    out: dict[str, float] = {}
    for item_id, moods in inputs.items():
        near = [_cosine(target, vectors[m]) for m in moods if m in vectors]
        if near:
            out[item_id] = max(near)
    return out


async def refresh(ctx: Any, store: Any, mood: str) -> bool:
    """Work out and keep each example's closeness to *mood*; whether scores were kept.

    Never raises: anything that fails forgets the scores, and the examples go
    back to newest first.
    """
    mood = " ".join(str(mood or "").split())[:200]
    embedder = getattr(ctx, "embed", None)
    run = getattr(embedder, "run", None)
    try:
        if not mood or embedder is None or not callable(run):
            await asyncio.to_thread(lambda: store.set_near(mood, None))
            return False
        inputs = await asyncio.to_thread(store.near_inputs)
        texts = list(dict.fromkeys([mood, *(m for moods in inputs.values() for m in moods)]))[:MAX_TEXTS]
        vectors = await run(_embed_all, embedder, texts)
        found = scores(mood, inputs, vectors if isinstance(vectors, dict) else {})
        await asyncio.to_thread(lambda: store.set_near(mood, found))
        return found is not None
    except Exception:  # noqa: BLE001 - an embed problem must never block a request
        logger.info("mood-music: examples by mood are off for now", exc_info=True)
        try:
            await asyncio.to_thread(lambda: store.set_near(mood, None))
        except Exception:  # noqa: BLE001
            pass
        return False
