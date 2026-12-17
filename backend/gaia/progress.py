"""Progress of the tile being built on the current thread.

The job runner calls start() with a callback; build steps call report() from the same thread.
Without a listener (scripts, tests) report() does nothing.
"""
from __future__ import annotations

import threading
from collections.abc import Callable
from contextlib import contextmanager

_local = threading.local()


def start(callback: Callable[[float], None] | None) -> None:
    _local.callback, _local.lo, _local.hi = callback, 0.0, 1.0


@contextmanager
def span(lo: float, hi: float):
    """Map 0..1 reported inside this block to lo..hi of the enclosing span."""
    old = getattr(_local, "lo", 0.0), getattr(_local, "hi", 1.0)
    width = old[1] - old[0]
    _local.lo, _local.hi = old[0] + lo * width, old[0] + hi * width
    report(0)
    try:
        yield
        report(1)
    finally:
        _local.lo, _local.hi = old


def report(fraction: float) -> None:
    callback = getattr(_local, "callback", None)
    if callback:
        callback(_local.lo + fraction * (_local.hi - _local.lo))
