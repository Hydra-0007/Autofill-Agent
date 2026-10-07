#!/usr/bin/env bash
#
# One-click installer for the CISA KEV -> Telegram bot on Linux (Kali/Debian).
# Registers a *user* systemd timer that runs the bot every 2 hours and starts
# automatically when you log in. No root required.
#
# Usage:   ./deploy/install_linux.sh
#
set -euo pipefail

# --- Resolve paths -----------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PYTHON_BIN="$(command -v python3)"
SYSTEMD_USER_DIR="$HOME/.config/systemd/user"

echo "==> Project dir : $PROJECT_DIR"
echo "==> Python      : $PYTHON_BIN"
echo "==> Unit dir    : $SYSTEMD_USER_DIR"

# --- Sanity checks -----------------------------------------------------------
if [[ ! -f "$PROJECT_DIR/main.py" ]]; then
    echo "ERROR: main.py not found in $PROJECT_DIR" >&2
    exit 1
fi

if [[ ! -f "$PROJECT_DIR/.env" ]]; then
    echo "WARNING: $PROJECT_DIR/.env not found."
    echo "         Copy .env.example to .env and add your Telegram token/chat id,"
    echo "         otherwise the bot will fail to send messages."
fi

if ! command -v systemctl >/dev/null 2>&1; then
    echo "ERROR: systemctl not found. This installer needs systemd." >&2
    exit 1
fi

# --- Install the unit files (with real paths substituted) --------------------
mkdir -p "$SYSTEMD_USER_DIR"

sed -e "s|__WORKDIR__|$PROJECT_DIR|g" \
    -e "s|__PYTHON__|$PYTHON_BIN|g" \
    "$SCRIPT_DIR/kev-bot.service" > "$SYSTEMD_USER_DIR/kev-bot.service"

cp "$SCRIPT_DIR/kev-bot.timer" "$SYSTEMD_USER_DIR/kev-bot.timer"

echo "==> Installed unit files."

# --- Enable + start the timer ------------------------------------------------
systemctl --user daemon-reload
systemctl --user enable --now kev-bot.timer

# --- Make it run even when you're not logged in (optional but recommended) ---
# This lets the timer keep firing after you close your session. Needs a
# one-time password prompt; safe to skip if it fails.
if command -v loginctl >/dev/null 2>&1; then
    loginctl enable-linger "$USER" 2>/dev/null \
        && echo "==> Enabled linger (timer runs even when logged out)." \
        || echo "==> Skipped linger (not critical; timer still runs when logged in)."
fi

echo
echo "✅ Done! The bot is now scheduled to run every 2 hours."
echo
echo "Useful commands:"
echo "  systemctl --user list-timers kev-bot.timer     # see next run time"
echo "  systemctl --user start kev-bot.service         # run once right now"
echo "  journalctl --user -u kev-bot.service -f        # watch the logs live"
echo "  ./deploy/uninstall_linux.sh                    # remove it"
