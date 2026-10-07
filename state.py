"""Persisting which CVE IDs we have already alerted on, to avoid duplicates."""
from __future__ import annotations

import json
from pathlib import Path

import config


def load_seen() -> set[str]:
    """Return the set of CVE IDs already sent. Empty set if no state yet."""
    path: Path = config.STATE_FILE
    if not path.exists():
        return set()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return set(data.get("seen", []))
    except (json.JSONDecodeError, OSError):
        # Corrupt/unreadable state: start fresh rather than crash.
        return set()


def save_seen(seen: set[str]) -> None:
    """Write the set of seen CVE IDs to disk."""
    config.STATE_FILE.write_text(
        json.dumps({"seen": sorted(seen)}, indent=2), encoding="utf-8"
    )


def is_first_run() -> bool:
    """True if we have never stored any state before."""
    return not config.STATE_FILE.exists()
