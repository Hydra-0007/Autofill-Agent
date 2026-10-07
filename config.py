"""Configuration for the CISA KEV Telegram alert bot.

Settings are read from environment variables so you never hard-code secrets.
Copy `.env.example` to `.env`, fill in your values, and they will be loaded
automatically (see `_load_dotenv` below).
"""
from __future__ import annotations

import os
from pathlib import Path

# ---------------------------------------------------------------------------
# Minimal .env loader (no external dependency required)
# ---------------------------------------------------------------------------
def _load_dotenv(path: Path) -> None:
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        # Do not overwrite variables already set in the real environment.
        os.environ.setdefault(key, value)


_PROJECT_ROOT = Path(__file__).resolve().parent
_load_dotenv(_PROJECT_ROOT / ".env")

# ---------------------------------------------------------------------------
# Telegram
# ---------------------------------------------------------------------------
# Create a bot by messaging @BotFather on Telegram -> /newbot -> copy the token.
TELEGRAM_BOT_TOKEN: str = os.environ.get("TELEGRAM_BOT_TOKEN", "")
# Your chat id. Message your bot once, then run `python get_chat_id.py` to find it.
TELEGRAM_CHAT_ID: str = os.environ.get("TELEGRAM_CHAT_ID", "")

# ---------------------------------------------------------------------------
# Data source
# ---------------------------------------------------------------------------
KEV_FEED_URL: str = os.environ.get(
    "KEV_FEED_URL",
    "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json",
)

# ---------------------------------------------------------------------------
# Behaviour
# ---------------------------------------------------------------------------
# File used to remember which CVE IDs we have already alerted on (dedup).
STATE_FILE: Path = _PROJECT_ROOT / "seen_cves.json"

# On the very first run, don't blast all ~1700 historical CVEs. Only send the
# N most recently added ones so you get a sensible sample, then track from there.
FIRST_RUN_LIMIT: int = int(os.environ.get("FIRST_RUN_LIMIT", "5"))

# Network request timeout (seconds).
REQUEST_TIMEOUT: int = int(os.environ.get("REQUEST_TIMEOUT", "30"))
