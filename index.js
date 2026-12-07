import "dotenv/config";
import { startDashboard } from "./dashboard.js";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  jidNormalizedUser
} from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "node:fs";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const AUTH_DIR = "./auth_info";
const SETTINGS_PATH = "./settings.json";
const rl = readline.createInterface({ input, output });
let connectionStatus = "starting";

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
function updateSetting(id, key, value) {
  settings[id] ??= { antilink: false, welcome: false };
  settings[id][key] = value;
  saveSettings();
}
function messageText(message) {
  let m = message;
  while (m?.ephemeralMessage?.message) m = m.ephemeralMessage.message;
  while (m?.viewOnceMessage?.message) m = m.viewOnceMessage.message;
  return (m?.conversation || m?.extendedTextMessage?.text ||
    m?.imageMessage?.caption || m?.videoMessage?.caption || "").trim();
}
function isAdmin(participant) {
  return participant?.admin === "admin" || participant?.admin === "superadmin";
}

async function chooseAccount() {
  const authExists = fs.existsSync(AUTH_DIR) &&
    fs.existsSync(`${AUTH_DIR}/creds.json`);
  if (authExists) {
    const answer = (await rl.question(
      "Existing WhatsApp session found. Type 1 to keep it, or 2 to switch number: "
    )).trim();
    if (answer !== "2") return false;
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    console.log("Local session cleared. If needed, unlink the old device from WhatsApp > Linked devices.");
  }
  let phone = "";
  while (!/^\d{8,15}$/.test(phone)) {
    phone = (await rl.question(
      "Enter the WhatsApp number with country code (digits only, no + or spaces): "
    )).replace(/\D/g, "");
    if (!/^\d{8,15}$/.test(phone)) console.log("Invalid number format. Try again.");
  }
  return phone;
}

async function startBot(phone) {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: "silent" }),
    browser: ["Ubuntu", "Chrome", "122.0.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });
  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      connectionStatus = "connected";
      console.log("PRADEEP KMT BOT connected successfully.");
      try {
        const groups = await sock.groupFetchAllParticipating();
        for (const [id, group] of Object.entries(groups)) {
          settings[id] ??= { antilink: false, welcome: false };
          settings[id].name = group.subject || settings[id].name || id;
        }
        saveSettings();
      } catch (error) { console.error("Could not load group list:", error.message); }
    }
    if (connection === "connecting") connectionStatus = "connecting";
    if (connection === "close") {
      connectionStatus = "disconnected";
      const status = lastDisconnect?.error?.output?.statusCode;
      if (status !== DisconnectReason.loggedOut) {
        console.log("Connection closed. Reconnecting...");
        setTimeout(() => startBot("").catch(console.error), 3000);
      } else {
        console.log("WhatsApp logged out. Restart the bot and choose switch number to pair again.");
      }
    }
  });

  if (!state.creds.registered && phone) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(phone);
        console.log("\n================================");
        console.log("PRADEEP KMT BOT PAIRING CODE:", code);
        console.log("On that phone: WhatsApp > Linked devices > Link with phone number.");
        console.log("Keep this code private. It authorizes access to that WhatsApp account.");
        console.log("================================\n");
      } catch (error) {
        console.error("Could not generate pairing code:", error.message);
      }
    }, 3000);
  }

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      if (!msg.message) continue;
      const jid = msg.key.remoteJid;
      if (!jid?.endsWith("@g.us")) continue;
      const text = messageText(msg.message);
      const command = text.toLowerCase();
      const sender = msg.key.participant || (msg.key.fromMe ? sock.user?.id : undefined);
      try {
        const metadata = await sock.groupMetadata(jid);
        const normalizedSender = sender ? jidNormalizedUser(sender) : "";
        const senderInfo = metadata.participants.find(p => {
          const ids = [p.id, p.jid, p.phoneNumber].filter(Boolean);
          return ids.some(id => jidNormalizedUser(id) === normalizedSender);
        });
        const senderIsAdmin = isAdmin(senderInfo);
        settings[jid] ??= { antilink: false, welcome: false };
        settings[jid].name = metadata.subject || settings[jid].name || jid;
        const group = settings[jid];

        const parts = command.split(/\s+/);
        const feature = parts[0];
        const action = parts[1];
        if (["antilink", "welcome"].includes(feature)) {
          if (!senderIsAdmin) {
            await sock.sendMessage(jid, { text: "Only group admins can use this setting." });
            continue;
          }
          if (action && !["on", "off"].includes(action)) {
            await sock.sendMessage(jid, { text: "Use: antilink on/off or welcome on/off" });
            continue;
          }
          const key = feature === "antilink" ? "antilink" : "welcome";
          group[key] = action ? action === "on" : !group[key];
          const label = feature === "antilink" ? "AntiLink" : "Welcome";
          await sock.sendMessage(jid, { text: `${label} is now ${group[key] ? "ON" : "OFF"}.` });
          saveSettings();
          continue;
        }
        const hasLink = /(https?:\/\/|www\.|chat\.whatsapp\.com\/|t\.me\/)/i.test(text);
        if (group.antilink && hasLink && !senderIsAdmin) {
          try {
            await sock.sendMessage(jid, { delete: msg.key });
          } catch (error) {
            console.error("Could not delete link message:", error.message);
          }
          // Prefer a phone-number JID for visible mentions. LID IDs may need mapping.
          let taggedSender = senderInfo?.phoneNumber || senderInfo?.id || senderInfo?.jid || sender;
          const candidate = senderInfo?.id || sender;
          if (candidate?.endsWith("@lid")) {
            try {
              const mappedNumber = await sock.signalRepository?.lidMapping?.getPNForLID?.(candidate);
              if (mappedNumber) taggedSender = mappedNumber;
            } catch (error) {
              console.error("Could not resolve participant phone JID:", error.message);
            }
          }
          if (taggedSender) {
            taggedSender = jidNormalizedUser(taggedSender);
            const mentionNumber = taggedSender.split("@")[0].split(":")[0];
            await sock.sendMessage(jid, {
              text: `⚠️ चेतावनी

@${mentionNumber}, समूह में किसी भी प्रकार का लिंक साझा करना मना है।
कृपया आगे से समूह में लिंक न भेजें।

यदि आपने दोबारा लिंक साझा किया, तो आपको समूह से हटा दिया जाएगा और फिर दोबारा समूह में नहीं जोड़ा जाएगा।

कृपया समूह के नियमों का पालन करें।`,
              mentions: [taggedSender]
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

try {
  await startDashboard({
    getStatus: () => ({ connected: connectionStatus === "connected", status: connectionStatus }),
    getSettings: () => settings,
    updateSetting
  });
  const phone = await chooseAccount();
  rl.close();
  await startBot(phone);
} catch (error) {
  rl.close();
  console.error("Bot startup failed:", error);
  process.exitCode = 1;
}
