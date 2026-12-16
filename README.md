# Sovereign Dashboard Telegram Broadcaster

Automated broadcaster polling `https://app.sovdash.com/api/events` every 10 minutes and dispatching new signals (including attached photos, GIFs, or video clips) to an automated, reply-locked Telegram group with direct deep links back to `https://app.sovdash.com/?event=<id>`.

## Setup

1. Create a Telegram bot via `@BotFather`, add it as an Administrator inside your target Telegram group (with permissions to send messages/media and restrict users).
2. Add two GitHub repository secrets (`Settings -> Secrets and variables -> Actions`):
   - `TELEGRAM_BOT_TOKEN`
   - `TELEGRAM_CHAT_ID` (numeric group ID, e.g. `-100...`)
3. Optionally lock the group to read-only replies once from your terminal:
   ```bash
   TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=-100... npm run lock-group
   ```

When `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are unset, the script automatically runs safely in `DRY_RUN` mode.
