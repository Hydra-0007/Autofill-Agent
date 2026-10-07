# 🛡 CISA KEV → Telegram Alert Bot

A lightweight, self-hosted bot that watches the **CISA Known Exploited
Vulnerabilities (KEV)** catalog and sends you a formatted Telegram alert for
every newly added CVE.

Unlike a raw "all CVEs" feed (100–200+ new entries *per day*), the CISA KEV
catalog only lists vulnerabilities that are **confirmed to be exploited in the
wild** — so every alert is genuinely worth your attention.

```
┌───────────┐   daily    ┌──────────────────┐   send    ┌──────────┐
│ Scheduler │ ─────────> │   Python bot     │ ────────> │ Telegram │
│  (cron)   │            │ 1. fetch KEV     │           └──────────┘
└───────────┘            │ 2. find new CVEs │
                         │ 3. format alert  │
                         │ 4. remember sent │
                         └──────────────────┘
```

## ✨ Features

- **High signal, low noise** — only actively-exploited CVEs.
- **No duplicates** — remembers which CVEs it already sent (`seen_cves.json`).
- **No flood on first run** — sends only the newest few, then tracks forward.
- **Ransomware flag** — highlights CVEs linked to known ransomware campaigns.
- **Zero dependencies** — pure Python standard library.
- **Dry-run mode** — preview alerts in your terminal before going live.

## 🚀 Setup (5 minutes)

### 1. Create a Telegram bot
1. Open Telegram and message [@BotFather](https://t.me/BotFather).
2. Send `/newbot`, follow the prompts, and copy the **bot token**.

### 2. Configure
```bash
cp .env.example .env
# edit .env and paste your TELEGRAM_BOT_TOKEN
```

### 3. Find your chat id
1. Open your new bot in Telegram and send it any message (e.g. `hi`).
2. Run:
   ```bash
   python get_chat_id.py
   ```
3. Copy the printed id into `.env` as `TELEGRAM_CHAT_ID`.

### 4. Test it
```bash
python main.py --dry-run   # prints alerts to the console, sends nothing
```

### 5. Go live
```bash
python main.py             # sends real alerts to Telegram
```

## ⏰ Running it on a schedule

### Linux / macOS (cron) — check once a day at 9am
```bash
crontab -e
# add this line (adjust the path to this folder):
0 9 * * * cd /path/to/kev_telegram_bot && /usr/bin/python3 main.py >> bot.log 2>&1
```

### 🐉 Kali / Debian Linux — auto-start every 2 hours (recommended)

A one-click installer sets up a **systemd user timer** that runs the bot every
2 hours and starts automatically when you log in. No root, nothing to install.

```bash
cd kev_telegram_bot
./deploy/install_linux.sh
```

That's it. The bot now checks CISA KEV every 2 hours in the background.

**Handy commands:**
```bash
systemctl --user list-timers kev-bot.timer   # when does it run next?
systemctl --user start kev-bot.service        # run once right now
journalctl --user -u kev-bot.service -f       # watch logs live
./deploy/uninstall_linux.sh                   # remove it
```

**How it works:**
- `deploy/kev-bot.service` — a one-shot unit that runs `main.py` once and exits.
- `deploy/kev-bot.timer` — fires 2 min after login, then every 2 hours.
- `Persistent=true` means if your laptop was asleep when a run was due, it runs
  as soon as you're back — you never miss an alert.
- The installer enables *linger* so the timer keeps working even when logged out.

### Docker or a VPS
For 24/7 hosting (like the TechChip video), this script drops easily into a
container. Ask and we can add a `Dockerfile`.

## 📁 Project layout

| File | Purpose |
|------|---------|
| `main.py` | Entry point — orchestrates fetch → diff → send. |
| `kev.py` | Downloads the KEV feed, models each vulnerability. |
| `telegram.py` | Sends messages via the Telegram Bot API. |
| `formatting.py` | Builds the pretty HTML alert messages. |
| `state.py` | Remembers which CVEs were already sent (dedup). |
| `config.py` | Reads settings from `.env`. |
| `get_chat_id.py` | Helper to discover your Telegram chat id. |

## 🔒 Notes
- `.env` and `seen_cves.json` are git-ignored — your token and state stay local.
- Data source: the official CISA KEV JSON feed (public domain, no API key).

## 🗺 Roadmap (next steps)
- [ ] **AI analysis** — add an Ollama/LLM summary + impact assessment per CVE.
- [ ] **Watchlist** — only alert on vendors/products you care about.
- [ ] **On-demand lookup** — `/cve CVE-2026-1234` command in Telegram.
- [ ] **Docker + systemd timer** for 24/7 hosting on a VPS.
