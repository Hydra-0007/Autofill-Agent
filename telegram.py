"""Sending messages to Telegram via the Bot API (stdlib only)."""
from __future__ import annotations

import json
import urllib.parse
import urllib.request

import config


class TelegramError(RuntimeError):
    pass


def _api_url(method: str) -> str:
    return f"https://api.telegram.org/bot{config.TELEGRAM_BOT_TOKEN}/{method}"


def send_message(text: str, *, disable_preview: bool = True) -> dict:
    """Send a single message to the configured chat.

    Uses HTML parse mode so we can bold/format alerts. Raises TelegramError
    on failure so the caller can decide how to handle it.
    """
    if not config.TELEGRAM_BOT_TOKEN or not config.TELEGRAM_CHAT_ID:
        raise TelegramError(
            "Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID. "
            "Set them in your .env file."
        )

    payload = {
        "chat_id": config.TELEGRAM_CHAT_ID,
        "text": text,
        "parse_mode": "HTML",
        "disable_web_page_preview": "true" if disable_preview else "false",
    }
    data = urllib.parse.urlencode(payload).encode("utf-8")
    req = urllib.request.Request(_api_url("sendMessage"), data=data)

    try:
        with urllib.request.urlopen(req, timeout=config.REQUEST_TIMEOUT) as resp:
            result = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        raise TelegramError(f"HTTP {e.code} from Telegram: {body}") from e
    except Exception as e:  # noqa: BLE001 - surface network errors clearly
        raise TelegramError(f"Failed to reach Telegram: {e}") from e

    if not result.get("ok"):
        raise TelegramError(f"Telegram API returned not-ok: {result}")
    return result
