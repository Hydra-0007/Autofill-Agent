"""CISA KEV -> Telegram alert bot.

Run this on a schedule (e.g. daily cron). On each run it:
  1. Downloads the CISA Known Exploited Vulnerabilities catalog.
  2. Finds CVE IDs that are new since the last run.
  3. Sends a formatted Telegram alert for each new one.
  4. Records what it sent so the same CVE is never alerted twice.

Usage:
    python main.py            # normal run (sends to Telegram)
    python main.py --dry-run  # print to console instead of sending
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.request

import config
import formatting
import state
import telegram
from kev import Vulnerability, fetch_catalog


def _fetch_with_version() -> tuple[list[Vulnerability], str]:
    """Fetch catalog and also return its version string."""
    req = urllib.request.Request(
        config.KEV_FEED_URL,
        headers={"User-Agent": "kev-telegram-bot/1.0"},
    )
    with urllib.request.urlopen(req, timeout=config.REQUEST_TIMEOUT) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    vulns = [Vulnerability.from_dict(v) for v in data.get("vulnerabilities", [])]
    vulns.sort(key=lambda v: v.date_added, reverse=True)
    return vulns, data.get("catalogVersion", "unknown")


def run(dry_run: bool = False) -> int:
    print("Fetching CISA KEV catalog...")
    try:
        catalog, version = _fetch_with_version()
    except Exception as e:  # noqa: BLE001
        print(f"ERROR: could not fetch KEV feed: {e}", file=sys.stderr)
        return 1
    print(f"  catalog {version}: {len(catalog)} total entries")

    seen = state.load_seen()
    first_run = state.is_first_run()

    # Determine which entries are new.
    new_vulns = [v for v in catalog if v.cve_id not in seen]

    if first_run:
        # Avoid flooding: on first run only alert on the newest few, but mark
        # the entire catalog as seen so future runs only report truly new CVEs.
        print(
            f"  first run: limiting to {config.FIRST_RUN_LIMIT} newest "
            f"(of {len(new_vulns)}) to avoid flooding"
        )
        to_send = new_vulns[: config.FIRST_RUN_LIMIT]
    else:
        to_send = new_vulns

    if not to_send:
        print("No new vulnerabilities. Nothing to send.")
        # Still persist the full catalog as seen (handles edge cases).
        if not dry_run:
            state.save_seen(seen | {v.cve_id for v in catalog})
        return 0

    print(f"  {len(to_send)} new vulnerabilit(y/ies) to alert on")

    # Send a short header, then one message per CVE (oldest-first so the
    # newest ends up at the bottom of the chat).
    messages = [formatting.format_summary(len(to_send), version)]
    messages += [formatting.format_alert(v) for v in reversed(to_send)]

    sent_ids: set[str] = set()
    for i, (msg, vuln) in enumerate(
        zip(messages, [None] + list(reversed(to_send)))
    ):
        if dry_run:
            print("\n" + "=" * 60)
            print(msg)
        else:
            try:
                telegram.send_message(msg)
            except telegram.TelegramError as e:
                print(f"ERROR sending message: {e}", file=sys.stderr)
                # Save what we managed to send before bailing out.
                state.save_seen(seen | sent_ids)
                return 1
            time.sleep(0.5)  # be gentle with Telegram rate limits
        if vuln is not None:
            sent_ids.add(vuln.cve_id)

    if not dry_run:
        # Mark everything in the catalog as seen (not just what we sent) so a
        # throttled first run doesn't re-alert the skipped historical entries.
        state.save_seen(seen | {v.cve_id for v in catalog})
        print(f"Done. Sent {len(to_send)} alert(s) to Telegram.")
    else:
        print(f"\nDry run complete. Would have sent {len(to_send)} alert(s).")

    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="CISA KEV -> Telegram alert bot")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="print alerts to the console instead of sending to Telegram",
    )
    args = parser.parse_args()
    return run(dry_run=args.dry_run)


if __name__ == "__main__":
    raise SystemExit(main())
