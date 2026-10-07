#!/usr/bin/env bash
#
# Removes the CISA KEV -> Telegram bot systemd user timer/service.
#
# Usage:   ./deploy/uninstall_linux.sh
#
set -euo pipefail

SYSTEMD_USER_DIR="$HOME/.config/systemd/user"

echo "==> Stopping and disabling timer..."
systemctl --user disable --now kev-bot.timer 2>/dev/null || true
systemctl --user stop kev-bot.service 2>/dev/null || true

echo "==> Removing unit files..."
rm -f "$SYSTEMD_USER_DIR/kev-bot.service"
rm -f "$SYSTEMD_USER_DIR/kev-bot.timer"

systemctl --user daemon-reload

echo "✅ Uninstalled. (Your bot code and .env were left untouched.)"
