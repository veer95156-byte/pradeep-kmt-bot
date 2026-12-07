import "dotenv/config";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState
} from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "node:fs";

const PHONE_NUMBER = (process.env.PHONE_NUMBER || "").replace(/[^0-9]/g, "");
const SETTINGS_PATH = "./settings.json";
const AUTH_DIR = "./auth_info";

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));
  } catch {
    return {};
  }
}

let settings = loadSettings();

function saveSettings() {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2));
}

function messageText(message) {
  let m = message;
  while (m?.ephemeralMessage?.message) m = m.ephemeralMessage.message;
  while (m?.viewOnceMessage?.message) m = m.viewOnceMessage.message;
  return (
    m?.conversation ||
    m?.extendedTextMessage?.text ||
    m?.imageMessage?.caption ||
    m?.videoMessage?.caption ||
    ""
  ).trim();
}

function isAdmin(participant) {
  return participant?.admin === "admin" ||
    participant?.admin === "superadmin";
}

let starting = false;

async function startBot() {
  if (starting) return;
  starting = true;

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: "silent" }),
    browser: ["PRADEEP KMT BOT", "Chrome", "1.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  sock.ev.on("creds.update", saveCreds);

  let pairingRequested = state.creds.registered;

  sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      console.log("PRADEEP KMT BOT connected successfully.");
      pairingRequested = true;
    }

    if (connection === "close") {
      starting = false;
      const status = lastDisconnect?.error?.output?.statusCode;
      if (status !== DisconnectReason.loggedOut) {
        console.log("Connection closed. Reconnecting...");
        setTimeout(() => startBot().catch(console.error), 3000);
      } else {
        console.log("WhatsApp session logged out. Remove auth_info and pair again.");
      }
    }
  });

  if (!state.creds.registered && PHONE_NUMBER && !pairingRequested) {
    pairingRequested = true;
    try {
      const code = await sock.requestPairingCode(PHONE_NUMBER);
      console.log("\n================================");
      console.log("PRADEEP KMT BOT PAIRING CODE:", code);
      console.log("Enter this code in WhatsApp > Linked devices > Link with phone number.");
      console.log("================================\n");
    } catch (error) {
      pairingRequested = false;
      console.error("Could not generate pairing code:", error.message);
    }
  } else if (!state.creds.registered && !PHONE_NUMBER) {
    console.log("Set PHONE_NUMBER in .env to receive an 8-digit pairing code.");
  }

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const jid = msg.key.remoteJid;
      if (!jid?.endsWith("@g.us")) continue;

      const text = messageText(msg.message);
      const command = text.toLowerCase();
      const sender = msg.key.participant;

      try {
        const metadata = await sock.groupMetadata(jid);
        const senderInfo = metadata.participants.find(
          p => p.id === sender || p.jid === sender
        );
        const senderIsAdmin = isAdmin(senderInfo);

        settings[jid] ??= { antilink: false, welcome: false };
        const group = settings[jid];

        if (command === "antilink" || command === "welcome") {
          if (!senderIsAdmin) {
            await sock.sendMessage(jid, { text: "Only group admins can use this setting." });
            continue;
          }

          if (command === "antilink") {
            group.antilink = !group.antilink;
            await sock.sendMessage(jid, {
              text: `AntiLink is now ${group.antilink ? "ON" : "OFF"}.`
            });
          } else {
            group.welcome = !group.welcome;
            await sock.sendMessage(jid, {
              text: `Welcome is now ${group.welcome ? "ON" : "OFF"}.`
            });
          }
          saveSettings();
          continue;
        }

        const hasLink = /(https?:\/\/|www\.|chat\.whatsapp\.com\/|t\.me\/)/i.test(text);
        if (group.antilink && hasLink && !senderIsAdmin) {
          try {
            await sock.sendMessage(jid, { delete: msg.key });
          } catch {
            await sock.sendMessage(jid, {
              text: "A link was detected. Please do not share links in this group."
            });
          }
        }
      } catch (error) {
        console.error("Message handling error:", error.message);
      }
    }
  });

  sock.ev.on("group-participants.update", async ({ id, participants, action }) => {
    if (action !== "add" || !settings[id]?.welcome) return;

    for (const participant of participants) {
      const number = participant.split("@")[0];
      await sock.sendMessage(id, {
        text: `Welcome @${number} to the group!\n— PRADEEP KMT BOT`,
        mentions: [participant]
      });
    }
  });
}

startBot().catch(error => {
  starting = false;
  console.error("Bot startup failed:", error);
});
