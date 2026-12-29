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

The host's ``embed_batch`` is used when it has one (64 texts a call, on its
background pool, off the pool chat turns wait on); an older host embeds one text
at a time with ``embed_sync`` inside ``run``. Vectors are kept in memory, so only
a mood not seen yet is embedded again.
"""

from __future__ import annotations

import asyncio
import logging
import math
import threading
from collections import OrderedDict
from typing import Any

logger = logging.getLogger(__name__)

#: The most mood texts one refresh embeds (the item moods plus the one asked).
MAX_TEXTS = 200
#: The most texts one ``embed_batch`` call takes (the host's limit).
BATCH_SIZE = 64
#: Vectors kept in memory, by vector space and text; the oldest leave first.
#: shortcut: process memory only, lost on a restart; persist with the space signature if embeds get slow.
MAX_CACHED = 1000
_CACHE: OrderedDict[tuple[str, str], list[float]] = OrderedDict()
#: Two refreshes can run at once (a box message and a new list): one lock for the cache.
_CACHE_LOCK = threading.Lock()


def _cosine(a: list[float], b: list[float]) -> float:
    if len(a) != len(b) or not a:
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def _vector(raw: Any) -> list[float] | None:
    ok = isinstance(raw, (list, tuple)) and raw and all(
        isinstance(x, (int, float)) and not isinstance(x, bool) for x in raw)
    return [float(x) for x in raw] if ok else None


def _cached(space: str, texts: list[str]) -> dict[str, list[float]]:
    out: dict[str, list[float]] = {}
    with _CACHE_LOCK:
        for text in texts:
            vector = _CACHE.get((space, text))
            if vector is not None:
                _CACHE.move_to_end((space, text))
                out[text] = vector
    return out


def _keep(space: str, found: dict[str, list[float]]) -> None:
    with _CACHE_LOCK:
        for text, vector in found.items():
            _CACHE[(space, text)] = vector
        while len(_CACHE) > MAX_CACHED:
            _CACHE.popitem(last=False)


def _embed_all(embedder: Any, texts: list[str]) -> dict[str, list[float]]:
    """Each text's vector, one ``embed_sync`` at a time; runs on the host's embed pool.

    For a host without ``embed_batch``. A text that fails is left out.
    """
    space = "sync:" + str(getattr(embedder, "model_id", "") or "")
    out = _cached(space, texts)
    fresh: dict[str, list[float]] = {}
    for text in texts:
        if text not in out:
            vector = _vector(embedder.embed_sync(text))
            if vector is not None:
                fresh[text] = vector
    _keep(space, fresh)
    return {**out, **fresh}


async def _embed_batched(embedder: Any, texts: list[str]) -> dict[str, list[float]] | None:
    """Each text's vector through ``embed_batch`` (the host's background pool, seam level 10).

    ``None`` when a batch is not ready: no scores this time, and nothing is
    asked of the pool chat turns wait on.
    """
    space = "batch:" + str(getattr(embedder, "model_id", "") or "")
    out = _cached(space, texts)
    missing = [t for t in texts if t not in out]
    fresh: dict[str, list[float]] = {}
    for at in range(0, len(missing), BATCH_SIZE):
        chunk = missing[at:at + BATCH_SIZE]
        result = await embedder.embed_batch(chunk)
        vectors = getattr(result, "vectors", None)
        if not getattr(result, "ready", False) or not isinstance(vectors, (list, tuple)) or len(vectors) != len(chunk):
            return None
        for text, raw in zip(chunk, vectors):
            vector = _vector(raw)
            if vector is not None:
                fresh[text] = vector
    _keep(space, fresh)
    return {**out, **fresh}


async def _vectors(embedder: Any, texts: list[str]) -> dict[str, list[float]] | None:
    """The texts' vectors: ``embed_batch`` when the host has it, else ``embed_sync`` inside ``run``."""
    if callable(getattr(embedder, "embed_batch", None)):
        return await _embed_batched(embedder, texts)
    run = getattr(embedder, "run", None)
    if not callable(run) or not callable(getattr(embedder, "embed_sync", None)):
        return None
    found = await run(_embed_all, embedder, texts)
    return found if isinstance(found, dict) else None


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
    try:
        vectors = None
        if mood and embedder is not None:
            inputs = await asyncio.to_thread(store.near_inputs)
            texts = list(dict.fromkeys([mood, *(m for moods in inputs.values() for m in moods)]))[:MAX_TEXTS]
            vectors = await _vectors(embedder, texts)
        found = scores(mood, inputs, vectors) if vectors is not None else None
        await asyncio.to_thread(lambda: store.set_near(mood, found))
        return found is not None
    except Exception:  # noqa: BLE001 - an embed problem must never block a request
        logger.info("mood-music: examples by mood are off for now", exc_info=True)
        try:
            await asyncio.to_thread(lambda: store.set_near(mood, None))
        except Exception:  # noqa: BLE001
            pass
        return False
