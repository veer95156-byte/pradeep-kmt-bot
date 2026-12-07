# PRADEEP KMT BOT

A simple WhatsApp group bot with two admin-controlled features:

- `antilink` — toggle link protection on/off.
- `welcome` — toggle welcome messages on/off.

## Requirements

- Node.js 20 or newer
- A WhatsApp account to link

## Setup

1. Install dependencies: `npm install`
2. Copy `.env.example` to `.env`.
3. Put your WhatsApp number in international format without +, spaces, or dashes, for example `91XXXXXXXXXX`.
4. Start the bot: `npm start`.
5. Read the pairing code in the terminal and enter it in WhatsApp under Linked devices → Link with phone number.

## Group commands

Send exactly `antilink` or `welcome` in a group. A group admin must send the command. Each command toggles its feature on/off for that group.

For AntiLink deletion to work, make the bot a group admin with message-delete permission.

## Important

- Keep `.env` and `auth_info/` private. Never upload or share them.
- This project uses an unofficial WhatsApp Web library. Use at your own discretion; WhatsApp may restrict accounts using unofficial clients.
- A Codespace can stop when inactive and is not guaranteed to run 24/7.
