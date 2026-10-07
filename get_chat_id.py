"""Helper: find your Telegram chat id.

Steps:
  1. Create a bot with @BotFather and put the token in .env (TELEGRAM_BOT_TOKEN).
  2. Open your new bot in Telegram and send it any message (e.g. "hi").
  3. Run:  python get_chat_id.py
  4. Copy the printed chat id into .env as TELEGRAM_CHAT_ID.
"""
from __future__ import annotations

import json
import sys
import urllib.request

import config


def main() -> int:
    if not config.TELEGRAM_BOT_TOKEN:
        print("Set TELEGRAM_BOT_TOKEN in .env first.", file=sys.stderr)
        return 1

    url = f"https://api.telegram.org/bot{config.TELEGRAM_BOT_TOKEN}/getUpdates"
    with urllib.request.urlopen(url, timeout=config.REQUEST_TIMEOUT) as resp:
        data = json.loads(resp.read().decode("utf-8"))

    if not data.get("ok"):
        print(f"Telegram error: {data}", file=sys.stderr)
        return 1

    updates = data.get("result", [])
    if not updates:
        print(
            "No messages found. Send a message to your bot in Telegram, "
            "then run this again."
        )
        return 1

    seen = {}
    for upd in updates:
        msg = upd.get("message") or upd.get("channel_post") or {}
        chat = msg.get("chat", {})
        if chat.get("id") is not None:
            seen[chat["id"]] = chat.get("title") or chat.get("username") or chat.get(
                "first_name", ""
            )

    print("Found chat id(s):")
    for cid, name in seen.items():
        print(f"  {cid}  ({name})")
    print("\nPut the one you want into .env as TELEGRAM_CHAT_ID.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
