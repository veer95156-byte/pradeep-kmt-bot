# PRADEEP KMT BOT

WhatsApp group bot with a password-protected owner dashboard.

## Requirements
- Node.js 20+
- WhatsApp account to link

## Setup
1. Run `npm install`.
2. Copy `.env.example` to `.env`.
3. In `.env`, replace the sample `DASHBOARD_PASSWORD` with a long, unique password. Never share or commit `.env`.
4. Run `npm start` and pair WhatsApp using the code shown in Termux.

## Owner dashboard
- The dashboard server listens only on `127.0.0.1:3000`.
- It uses the owner password from the private `.env` file.
- Open locally at `http://127.0.0.1:3000` only for local testing; the login cookie is Secure and intended for HTTPS access.
- To access it from other phones, use a trusted HTTPS tunnel with access controls. Never expose port 3000 directly to the public internet. Start the tunnel in a separate Termux session while this bot process is running.
- Dashboard sessions expire after 12 hours.
- Group controls appear after WhatsApp connects and the bot discovers the groups.

## Group commands
Group admins can use `antilink on/off` and `welcome on/off`. AntiLink deletion requires the bot to be a group admin with message-delete permission.

## Important
- Never share `.env`, `auth_info/`, `dashboard-auth.json`, the owner password, or the WhatsApp pairing code.
- This uses an unofficial WhatsApp Web library; use at your own discretion.
- Bot and dashboard stop when the Termux process stops.


## Permanent backup and restore

The bot creates local snapshots in `bot_backups/`:
- after settings changes (debounced), and every 6 hours;
- manually from WhatsApp self-chat with `BACKUP` (or `BACKUP NOW`);
- status with `BACKUP STATUS`;
- restore the newest snapshot with `RESTORE`, then confirm using `RESTORE LATEST CONFIRM`.

Snapshots include settings, saved photo/shayari assets, sticker libraries, dashboard access/device files, and the WhatsApp `auth_info` session directory when present. The newest 10 snapshots are retained. The backup folder is excluded from Git.

**Security:** `auth_info` contains private WhatsApp login credentials. Keep `bot_backups/` private, never upload it to a public repository or share it. The `.env` file and server secrets are intentionally not backed up; configure environment variables separately on a new host. A restored WhatsApp session may still require re-linking if WhatsApp invalidates it.

For migration, copy the complete `bot_backups/` folder to the new server, install dependencies with `npm install`, restore the latest snapshot from the bot's self-chat after starting it with a temporary clean setup, or restore the snapshot files while the bot is stopped, then start with `npm start`. Keep a separate copy of the backup before restoring.
