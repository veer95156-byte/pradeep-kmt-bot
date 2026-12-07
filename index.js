import "dotenv/config";
import { startDashboard } from "./dashboard.js";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  jidNormalizedUser,
  downloadMediaMessage
} from "@whiskeysockets/baileys";
import pino from "pino";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const execFileAsync = promisify(execFile);
const mediaChoices = new Map();
const mediaBusy = new Set();
const pendingPhotoPosts = new Map();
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
function getMediaAccess() {
  settings.__global ??= {};
  settings.__global.mediaAccess ??= { publicEnabled: false, ownerEnabled: false };
  return settings.__global.mediaAccess;
}
function getPhotoCaptionSettings() { settings.__global ??= {}; settings.__global.photoCaption ??= { enabled: false }; return settings.__global.photoCaption; }
function updatePhotoCaptionEnabled(value) { if (typeof value !== "boolean") throw new Error("Invalid photo caption setting"); getPhotoCaptionSettings().enabled = value; saveSettings(); }
function updateMediaAccess(key, value) {
  if (!["publicEnabled", "ownerEnabled"].includes(key) || typeof value !== "boolean") throw new Error("Invalid media access setting");
  const access = getMediaAccess();
  access[key] = value;
  saveSettings();
}
async function getGroups() {
  if (!activeSocket || connectionStatus !== "connected") return [];
  const groups = await activeSocket.groupFetchAllParticipating();
  for (const [id, group] of Object.entries(groups)) {
    settings[id] ??= { antilink: false, welcome: false };
    settings[id].name = group.subject || settings[id].name || id;
    settings[id].canManageMembers = isOwnGroupAdmin(group);
  }
  saveSettings();
  return Object.entries(groups).map(([id, group]) => ({
    id,
    name: group.subject || settings[id]?.name || id,
    antilink: !!settings[id]?.antilink,
    welcome: !!settings[id]?.welcome,
    canManageMembers: !!settings[id]?.canManageMembers
  }));
}
let activeSocket;
async function getGroupAnalytics(groupId) {
  if (!activeSocket || connectionStatus !== "connected") throw new Error("Bot is not connected");
  if (typeof groupId !== "string" || !groupId.endsWith("@g.us")) throw new Error("Select a valid group");
  const metadata = await activeSocket.groupMetadata(groupId);
  const group = settings[groupId] || {};
  const stats = group.analytics || {};
  const countFor = (p, source) => [p.phoneNumber,p.id,p.jid].filter(Boolean).map(jidNormalizedUser).reduce((n,id)=>Math.max(n,Number(source?.[id]||0)),0);
  return {groupId,groupName:metadata.subject||group.name||groupId,memberCount:metadata.participants.length,adminCount:metadata.participants.filter(isAdmin).length,linkCount:Number(stats.linkTotal||0),deletedLinkCount:Number(stats.deletedLinkTotal||0),trackingSince:stats.since||null,members:metadata.participants.map(p=>({id:p.phoneNumber||p.id||p.jid,name:p.phoneNumber||p.id||p.jid||"Member",isAdmin:isAdmin(p),messages:countFor(p,stats.messages),links:countFor(p,stats.links),deletedLinks:countFor(p,stats.deletedLinks)}))};
}
async function getInactiveMembers(groupId) {
  if (!activeSocket || connectionStatus !== "connected") throw new Error("Bot is not connected");
  const metadata = await activeSocket.groupMetadata(groupId);
  const group = settings[groupId] || {};
  const activity = group.activity || {};
  const warned = group.inactiveWarnings || {};
  const now = Date.now();
  return metadata.participants.map(p => {
    const aliases = [p.phoneNumber, p.id, p.jid].filter(Boolean).map(jidNormalizedUser);
    const lastSeen = aliases.map(id => activity[id] || 0).reduce((a,b) => Math.max(a,b), 0);
    if (!lastSeen || now - lastSeen < 30 * 60 * 60 * 1000) return null;
    const memberId = p.id || p.jid || p.phoneNumber;
    const warningAt = aliases.map(id => warned[id] || 0).reduce((a,b) => Math.max(a,b), 0);
    return { id: memberId, label: p.phoneNumber || p.id || p.jid || "Member", lastSeen, warningAt, canWarn: true, canRemove: true };
  }).filter(Boolean);
}
async function getZeroPostMembers(groupId) {
  if (!activeSocket || connectionStatus !== "connected") throw new Error("Bot is not connected");
  if (typeof groupId !== "string" || !groupId.endsWith("@g.us")) throw new Error("Select a valid group");
  const metadata = await activeSocket.groupMetadata(groupId);
  if (!isOwnGroupAdmin(metadata)) throw new Error("यह विकल्प केवल उन्हीं ग्रुप में उपलब्ध है जहाँ आपका अकाउंट एडमिन है।");
  const activity = settings[groupId]?.activity || {};
  const ownIds = [activeSocket.user?.id, activeSocket.user?.jid].filter(Boolean).map(jidNormalizedUser);
  return metadata.participants.filter(p => {
    const aliases = [p.phoneNumber, p.id, p.jid].filter(Boolean).map(jidNormalizedUser);
    return !aliases.some(id => activity[id]);
  }).map(p => {
    const id = p.phoneNumber || p.id || p.jid;
    const aliases = [p.phoneNumber,p.id,p.jid].filter(Boolean).map(jidNormalizedUser);
    return { id, label: p.phoneNumber || p.id || p.jid || "Member", isAdmin: isAdmin(p), canRemove: !isAdmin(p) && !aliases.some(id => ownIds.includes(id)) };
  }).filter(m => m.id);
}
async function removeZeroPostMembers(groupId, memberIds) {
  if (!activeSocket || connectionStatus !== "connected") throw new Error("Bot is not connected");
  if (!Array.isArray(memberIds) || memberIds.length < 1 || memberIds.length > 10) throw new Error("Select 1 to 10 members");
  const metadata = await activeSocket.groupMetadata(groupId);
  if (!isOwnGroupAdmin(metadata)) throw new Error("आप इस ग्रुप के एडमिन नहीं हैं।");
  const zero = await getZeroPostMembers(groupId);
  const valid = memberIds.filter(id => zero.some(m => m.id === id && m.canRemove));
  if (valid.length !== memberIds.length) throw new Error("चुने गए सदस्यों में कोई एडमिन, आपका अपना अकाउंट, या अब 0-post न रहने वाला सदस्य है।");
  return activeSocket.groupParticipantsUpdate(groupId, valid, "remove");
}
const WARNING_TEMPLATES = {
  zero: {
    reminder: "📢 नमस्कार! आपने अभी तक समूह में कोई संदेश नहीं भेजा है। कृपया एक छोटा-सा परिचय या संदेश भेजकर अपनी उपस्थिति दर्ज करें। धन्यवाद।",
    friendly: "😊 यह समूह सभी सदस्यों की भागीदारी से अच्छा बनता है। आपसे अनुरोध है कि बातचीत में शामिल हों और अपनी राय साझा करें।",
    important: "⚠️ महत्वपूर्ण सूचना: आपकी ओर से अभी तक कोई संदेश रिकॉर्ड नहीं हुआ है। कृपया समूह के नियमों के अनुसार सक्रिय भागीदारी करें।",
    intro: "👋 सभी को नमस्कार! यदि आप नए हैं, तो कृपया समूह में अपना संक्षिप्त परिचय दें ताकि सभी सदस्य आपसे परिचित हो सकें।",
    final: "🔔 अंतिम स्मरण: कृपया समूह में अपनी सक्रियता दर्ज करने के लिए संदेश भेजें। यदि आप समूह में बने रहना चाहते हैं, तो कृपया जवाब दें।"
  },
  inactive: {
    reminder: "📢 आपने पिछले 30 घंटे से समूह में संदेश नहीं भेजा है। कृपया समय मिलने पर एक संदेश भेजकर अपनी सक्रियता बताएं।",
    friendly: "😊 आशा है आप ठीक होंगे! काफी समय से आपकी ओर से संदेश नहीं आया। कृपया समूह में अपनी उपस्थिति दर्ज कराएं।",
    important: "⚠️ सूचना: आपकी समूह गतिविधि 30 घंटे से दर्ज नहीं हुई है। कृपया अगले 12 घंटे में जवाब दें या एडमिन को सूचित करें।",
    checkin: "👋 एक छोटा-सा चेक-इन: क्या आप अभी भी इस समूह का हिस्सा बने रहना चाहते हैं? कृपया YES लिखकर जवाब दें।",
    final: "🔔 अंतिम स्मरण: आपकी गतिविधि 30 घंटे से दर्ज नहीं हुई है। कृपया अगले 12 घंटे में संदेश भेजें, अन्यथा एडमिन समूह सदस्यता की समीक्षा कर सकते हैं।"
  },
  group: {
    reminder: "📢 सभी सदस्यों से अनुरोध है कि कृपया समूह के नियमों का पालन करें और बातचीत को उपयोगी व सम्मानजनक बनाए रखें।",
    rules: "📌 समूह सूचना: अनावश्यक संदेश, स्पैम और असंबंधित सामग्री से बचें। सभी सदस्य शालीन भाषा का प्रयोग करें।",
    active: "😊 यह समूह आप सभी की भागीदारी से सक्रिय रहता है। कृपया चर्चा में सकारात्मक योगदान दें और एक-दूसरे का सम्मान करें।",
    important: "⚠️ महत्वपूर्ण सूचना: कृपया एडमिन द्वारा साझा किए गए निर्देशों और समूह के नियमों को ध्यान से पढ़ें और उनका पालन करें।",
    confirm: "🔔 सभी सदस्यों से अनुरोध है कि समूह में बने रहने और अपडेट पाने के लिए इस संदेश पर 👍 प्रतिक्रिया दें।"
  }
};
function getWarningText(type, key) {
  const text = WARNING_TEMPLATES[type]?.[key];
  if (!text) throw new Error("Select a valid message option");
  return text;
}
async function warnZeroPostMembers(groupId, memberIds, templateKey = "reminder") {
  if (!activeSocket || connectionStatus !== "connected") throw new Error("Bot is not connected");
  if (!Array.isArray(memberIds) || memberIds.length < 1 || memberIds.length > 10) throw new Error("Select 1 to 10 members");
  const zero = await getZeroPostMembers(groupId);
  const valid = memberIds.filter(id => zero.some(m => m.id === id));
  if (valid.length !== memberIds.length) throw new Error("Some selected members have posted since the list was loaded");
  const mentions = valid.map(id => jidNormalizedUser(id));
  const tags = mentions.map(id => "@" + id.split("@")[0].split(":")[0]);
  const text = "📣 0 POST MEMBER NOTICE\n\n" + tags.join(" ") + "\n\n" + getWarningText("zero", templateKey) + "\n\n— PRADEEP KMT BOT";
  await activeSocket.sendMessage(groupId, { text, mentions });
  return valid.length;
}
async function warnAllGroupMembers(groupId, templateKey = "reminder") {
  if (!activeSocket || connectionStatus !== "connected") throw new Error("Bot is not connected");
  if (typeof groupId !== "string" || !groupId.endsWith("@g.us")) throw new Error("Select a valid group");
  const metadata = await activeSocket.groupMetadata(groupId);
  const text = "📢 GROUP ANNOUNCEMENT\n\n@all\n\n" + getWarningText("group", templateKey) + "\n\n— PRADEEP KMT BOT";
  await activeSocket.sendMessage(groupId, { text, mentionAll: true });
  return metadata.participants.length;
}
async function warnInactiveMembers(groupId, memberIds, templateKey = "reminder") {
  if (!activeSocket || connectionStatus !== "connected") throw new Error("Bot is not connected");
  if (!Array.isArray(memberIds) || memberIds.length < 1 || memberIds.length > 10) throw new Error("Select 1 to 10 members");
  const inactive = await getInactiveMembers(groupId);
  const valid = memberIds.filter(id => inactive.some(m => m.id === id && m.canWarn));
  if (valid.length !== memberIds.length) throw new Error("Some selected members are no longer inactive");
  const mentions = valid.map(jidNormalizedUser);
  const tags = mentions.map(id => "@" + id.split("@")[0].split(":")[0]);
  const group = settings[groupId] ||= { antilink:false, welcome:false };
  group.inactiveWarnings ||= {};
  for (const id of valid) group.inactiveWarnings[jidNormalizedUser(id)] = Date.now();
  saveSettings();
  const text = "📣 INACTIVE MEMBER NOTICE (30h+)\n\n" + tags.join(" ") + "\n\n" + getWarningText("inactive", templateKey) + "\n\n— PRADEEP KMT BOT";
  await activeSocket.sendMessage(groupId, { text, mentions });
  return valid.length;
}
async function removeInactiveMembers(groupId, memberIds) {
  if (!activeSocket || connectionStatus !== "connected") throw new Error("Bot is not connected");
  if (!Array.isArray(memberIds) || memberIds.length < 1 || memberIds.length > 10) throw new Error("Select 1 to 10 members");
  const inactive = await getInactiveMembers(groupId);
  const valid = memberIds.filter(id => inactive.some(m => m.id === id));
  if (valid.length !== memberIds.length) throw new Error("Some selected members are no longer inactive for 30 hours");
  const result = await activeSocket.groupParticipantsUpdate(groupId, valid, "remove");
  const group = settings[groupId] || {};
  group.inactiveWarnings = group.inactiveWarnings || {};
  for (const id of valid) {
    delete group.inactiveWarnings[jidNormalizedUser(id)];
  }
  saveSettings();
  return result;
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
function isOwnGroupAdmin(metadata) {
  const own = [activeSocket?.user?.id, activeSocket?.user?.jid].filter(Boolean).map(jidNormalizedUser);
  return !!own.length && metadata.participants.some(p =>
    isAdmin(p) && [p.phoneNumber,p.id,p.jid].filter(Boolean).some(id => own.includes(jidNormalizedUser(id)))
  );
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
  activeSocket = sock;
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
          settings[id].canManageMembers = isOwnGroupAdmin(group);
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

  async function resolvePinterestShortUrl(rawUrl) {
    const parsed = new URL(rawUrl);
    if (!["pin.it","www.pin.it"].includes(parsed.hostname.toLowerCase())) return rawUrl;
    try {
      const response = await fetch(rawUrl, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(12000) });
      const finalUrl = new URL(response.url);
      if (!["pinterest.com","www.pinterest.com","pin.it","www.pin.it"].includes(finalUrl.hostname.toLowerCase())) {
        throw new Error("Unexpected Pinterest redirect host");
      }
      return response.url || rawUrl;
    } catch (error) {
      console.error("Pinterest short-link resolution failed:", error.message);
      return rawUrl;
    }
  }

  async function handleMediaRequest(chatId, senderId, incomingText) {
    const key = chatId + "|" + senderId;
    const pending = mediaChoices.get(key);
    if (pending) {
      const choice = incomingText.trim().toLowerCase();
      if (!["1","2","audio","video"].includes(choice)) {
        await sock.sendMessage(chatId, { text: "कृपया 1 (Audio) या 2 (Video) चुनें।" });
        return true;
      }
      mediaChoices.delete(key);
      const mode = ["1","audio"].includes(choice) ? "audio" : "video";
      if (mediaBusy.has(key)) { await sock.sendMessage(chatId,{text:"आपकी पिछली डाउनलोड रिक्वेस्ट अभी चल रही है।"}); return true; }
      mediaBusy.add(key);
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(),"pradeep-media-"));
      try {
        await sock.sendMessage(chatId,{text:"⏳ डाउनलोड शुरू हो रहा है। कृपया प्रतीक्षा करें..."});
        const output = path.join(dir, mode === "audio" ? "audio.%(ext)s" : "video.%(ext)s");
        const args = ["--no-playlist","--no-warnings","--no-progress","--max-filesize","45M","--restrict-filenames","-o",output];
        if (mode === "audio") args.push("-x","--audio-format","mp3","--audio-quality","5");
        else args.push("-f","best");
        const downloadUrl = await resolvePinterestShortUrl(pending.url);
        args.push(downloadUrl);
        await execFileAsync("yt-dlp",args,{timeout:240000,maxBuffer:2*1024*1024});
        const files = await fs.promises.readdir(dir);
        const candidates = files.filter(name => /\.(mp3|mp4|m4a|webm|mkv)$/i.test(name));
        const file = mode === "audio"
          ? (candidates.find(name => /\.mp3$/i.test(name)) || candidates[0])
          : (candidates.find(name => /\.mp4$/i.test(name)) || candidates.find(name => /\.(mkv|webm|m4a)$/i.test(name)) || candidates[0]);
        if (!file) throw new Error("Downloaded file was not found");
        let fullPath = path.join(dir,file);
        if (mode === "video" && !/\.mp4$/i.test(file)) {
          const convertedPath = path.join(dir,"PRADEEP-Video.mp4");
          await execFileAsync("ffmpeg",["-y","-i",fullPath,"-map","0:v:0","-map","0:a?","-c:v","libx264","-preset","veryfast","-pix_fmt","yuv420p","-c:a","aac","-movflags","+faststart",convertedPath],{timeout:180000,maxBuffer:2*1024*1024});
          fullPath = convertedPath;
        } else if (mode === "video") {
          const convertedPath = path.join(dir,"PRADEEP-Video.mp4");
          await execFileAsync("ffmpeg",["-y","-i",fullPath,"-map","0:v:0","-map","0:a?","-c:v","libx264","-preset","veryfast","-pix_fmt","yuv420p","-c:a","aac","-movflags","+faststart",convertedPath],{timeout:180000,maxBuffer:2*1024*1024});
          fullPath = convertedPath;
        }
        const stat = await fs.promises.stat(fullPath);
        if (stat.size > 45*1024*1024) throw new Error("Converted file is larger than WhatsApp upload limit");
        const buffer = await fs.promises.readFile(fullPath);
        if (mode === "audio") await sock.sendMessage(chatId,{audio:buffer,mimetype:"audio/mpeg",fileName:"PRADEEP-Audio.mp3"});
        else await sock.sendMessage(chatId,{video:buffer,mimetype:"video/mp4",fileName:"PRADEEP-Video.mp4"});
      } catch (error) {
        const detail = String(error.stderr || error.message || "Unknown error").split("\n").filter(Boolean).slice(-3).join("\n").slice(0,700);
        console.error("Media download failed:", detail);
        await sock.sendMessage(chatId,{text:"❌ डाउनलोड नहीं हो पाया। तकनीकी कारण:\n" + detail + "\nकेवल अपने या डाउनलोड की अनुमति वाले सार्वजनिक कंटेंट का उपयोग करें।"});
      } finally {
        mediaBusy.delete(key);
        await fs.promises.rm(dir,{recursive:true,force:true}).catch(()=>{});
      }
      return true;
    }
    const match = incomingText.match(/https?:\/\/[^\s]+/i);
    if (!match || !/(youtube\.com|youtu\.be|instagram\.com|facebook\.com|fb\.watch|tiktok\.com|pinterest\.com|pin\.it|x\.com|twitter\.com|vimeo\.com)/i.test(match[0])) return false;
    if (/chat\.whatsapp\.com|t\.me\//i.test(match[0])) return false;
    mediaChoices.set(key,{url:match[0].startsWith("www.") ? "https://" + match[0].replace(/[),.!?]+$/,"") : match[0].replace(/[),.!?]+$/,"")});
    await sock.sendMessage(chatId,{text:"आपको क्या चाहिए?\n\n1️⃣ Audio (MP3)\n2️⃣ Video (MP4)\n\nजवाब में 1 या 2 भेजें। केवल अपने या डाउनलोड की अनुमति वाले सार्वजनिक कंटेंट के लिए।"});
    return true;
  }


  const captionPools = {
    shayari: [
      "कभी छोटी-सी मुस्कान भी पूरे दिन को खास बना देती है 😊🌸\nकभी अपनों की एक बात दिल को सुकून दे जाती है 💕\nज़िंदगी बस ऐसे ही छोटे-छोटे पलों से खूबसूरत बन जाती है ✨🍃",
      "ना हर दिन एक जैसा होता है, ना हर मौसम एक-सा रहता है 🌦️\nकभी धूप हँसाती है, कभी बारिश कुछ याद दिलाती है 🌧️💭\nबस दिल में उम्मीद रखिए, हर शाम के बाद नई सुबह आती है 🌅❤️",
      "चेहरे की हँसी यूँ ही बरकरार रखिए 😊🌷\nछोटी-छोटी खुशियों से दिल को गुलज़ार रखिए 🌼\nलोग क्या कहते हैं, ये छोड़िए जनाब, अपने अंदाज़ में ज़िंदगी से प्यार रखिए ❤️✨",
      "कुछ लोग मिलते हैं तो दिन बन जाता है 🥰\nउनकी हँसी से हर माहौल खिल जाता है 🌸\nरिश्ते बड़े नहीं, दिल से निभाए जाएँ तो हर पल यादगार बन जाता है 🤗💖",
      "चाय की चुस्की हो और थोड़ी-सी बात हो ☕😊\nपास अपने हों तो क्या ही खास बात हो 🫶\nखुशी किसी बड़ी वजह की मोहताज नहीं, बस अपनों का साथ हो ❤️🌿",
      "वक्त बदलता है तो मौसम भी बदल जाते हैं 🍂\nकुछ चेहरे दूर होकर भी दिल में रह जाते हैं 💭\nयादें वही खूबसूरत हैं जो होंठों पर मुस्कान छोड़ जाते हैं 😊❤️",
      "सादगी से बढ़कर कोई श्रृंगार नहीं होता 🌼\nसच्चे दिल जैसा कोई उपहार नहीं होता 🤍\nजो हर हाल में मुस्कुरा दे, उससे खूबसूरत किरदार नहीं होता 😊✨",
      "रास्ते में धूप मिले तो थोड़ा ठहर जाना 🌤️\nहवा चले तो बेवजह मुस्कुरा जाना 🍃\nज़िंदगी भागने का नाम नहीं, कभी-कभी पल को जी लेना 🥰🌸",
      "हर बात का जवाब लफ़्ज़ों में दिया नहीं जाता 🤫\nहर एहसास दुनिया को बताया नहीं जाता 💗\nकुछ अपने होते हैं जिन्हें बस महसूस किया जाता है 🫶🌙",
      "खुश रहना भी अपने आप में कमाल है 😄\nमुश्किल दिनों में मुस्कुराना भी एक मिसाल है 🌻\nदिल साफ़ रखिए, बाकी ऊपर वाले का ख़याल है 🙏✨",
      "फूलों से सीखिए हर हाल में खिलते रहना 🌺\nहवाओं के संग थोड़ा-सा बहते रहना 🍃\nज़िंदगी खूबसूरत लगेगी, बस उम्मीदों का दीप जलाए रखना 🪔❤️",
      "मंज़िल मिले तो शुक्र मनाना, सफ़र मिले तो मुस्कुराना 🚶‍♀️✨\nअपने मिलें तो वक्त बिताना, याद आएँ तो हाल बताना 📱💕\nज़िंदगी छोटी-सी है जनाब, इसे प्यार से सजाना 😊🌷"
    ],
    jokes: [
      "दोस्त बोला – भाई, आजकल बड़ा समझदार हो गया है! 😎😂\nमैंने कहा – अनुभव ने सिखाया है कि हर बात का जवाब देना ज़रूरी नहीं। 🤫\nवो बोला – अच्छा! फिर उधार कब लौटाएगा? 💸🤣\nमैंने कहा – देखा, कुछ सवालों पर चुप रहना ही समझदारी है! 😂🙈",
      "मम्मी ने पूछा – फोन में दिनभर ऐसा क्या रहता है? 📱😅\nमैंने कहा – ज्ञान, जानकारी और दुनिया भर की खबरें! 🤓\nतभी मम्मी बोलीं – अच्छा, ज़रा सब्ज़ी वाले से धनिया भी ले आना। 🥬\nमैंने कहा – मम्मी, इतना ज्ञान इस काम में कहाँ लगाना था! 🤣😂",
      "दोस्त ने पूछा – तेरी सुबह इतनी देर से क्यों होती है? 😴\nमैंने कहा – मैं अलार्म से रोज़ मिलता हूँ, बस उठने की बात नहीं बनती। ⏰😂\nवो बोला – फिर अलार्म लगाता ही क्यों है? 🤔\nमैंने कहा – ताकि लगे कि ज़िंदगी में कुछ तो कंट्रोल में है! 🤣🙃",
      "पापा बोले – फोन छोड़ो और कुछ काम किया करो। 😄\nमैंने फोन रखकर पूछा – बताइए, कौन-सा काम करूँ? 🙋‍♂️\nपापा बोले – पहले ये बताओ, फोन कहाँ रखा है? 😑\nमैंने कहा – पापा, काम शुरू होने से पहले ही लोकेशन पूछताछ! 😂📱",
      "दुकानदार बोला – भाई साहब, थैला लाए हैं? 🛍️\nमैंने कहा – नहीं, आज तो बस देखने आया हूँ। 😇\nदुकानदार बोला – फिर जेब में सामान रखने की जगह क्यों बना रखी है? 😂\nमैंने कहा – आदत है भाई, उम्मीद लेकर चलता हूँ! 🤣😄",
      "दोस्त बोला – तू हर फोटो में इतना खुश कैसे दिखता है? 📸😁\nमैंने कहा – फोटो खिंचवाते वक्त तो खुश ही रहता हूँ। 😄\nवो बोला – और फोटो के बाद? 🤔\nमैंने कहा – फिर एडिटिंग वाले पर भरोसा रहता है! 🤣✨",
      "टीचर ने पूछा – बताओ, मेहनत का फल कैसा होता है? 📚\nमैंने कहा – मीठा होता है मैम! 😊\nटीचर खुश होकर बोलीं – बहुत अच्छे, उदाहरण दो। 👏\nमैंने कहा – छुट्टी के बाद मिलने वाली नींद! 😂😴",
      "दोस्त बोला – चल आज कुछ नया करते हैं! 😎\nमैंने कहा – बिल्कुल, आज जल्दी सोएँगे और सुबह जल्दी उठेंगे। 🌅\nवो बोला – कुछ मज़ेदार बोल यार! 😒\nमैंने कहा – अच्छा, फिर वही पुराना प्लान… कल से पक्का! 🤣😂",
      "ऑनलाइन शॉपिंग में मैंने लिखा – सिर्फ़ ज़रूरी सामान खरीदूँगा। 🛒😌\nपहला ऑफर आया तो दिल बोला – ये भी ज़रूरी है। 💳😂\nदूसरा ऑफर आया तो दिमाग बोला – मौका बार-बार नहीं आता। 🤯\nअब पार्सल देखकर घरवाले पूछ रहे हैं, ज़रूरत किसे थी? 🤣📦",
      "दोस्त ने पूछा – तेरी सबसे बड़ी ताकत क्या है? 💪😄\nमैंने कहा – मुश्किल समय में भी शांत रहना। 😌\nवो बोला – और सबसे बड़ी कमजोरी? 🤔\nमैंने कहा – समोसे सामने हों तो सारे उसूल भूल जाना! 😂🥟",
      "घर से आवाज़ आई – खाना लग गया, आ जाओ! 🍽️\nमैंने कहा – बस पाँच मिनट! ⏳\nदस मिनट बाद फिर आवाज़ आई – अब आ भी जाओ! 😅\nमैंने कहा – आ रहा हूँ, बस फोन को भी समझा रहा हूँ कि अब हमारा साथ यहीं तक था! 🤣📱",
      "दोस्त बोला – भाई, तेरे पास पैसे टिकते क्यों नहीं? 💸\nमैंने कहा – मैं उन्हें आज़ादी देना पसंद करता हूँ। 😌\nवो बोला – मतलब खर्च कर देता है? 😂\nमैंने कहा – नहीं भाई, बस पैसे अपनी मंज़िल खुद ढूँढ लेते हैं! 🤣🙈"
    ]
  };
  const captionHistory={shayari:new Set(),jokes:new Set()};
  function getImageMessage(message){let m=message;while(m?.ephemeralMessage?.message)m=m.ephemeralMessage.message;while(m?.viewOnceMessage?.message)m=m.viewOnceMessage.message;return m?.imageMessage||null;}
  function pickPhotoCaption(kind){let pool=captionPools[kind].filter(x=>!captionHistory[kind].has(x));if(!pool.length){captionHistory[kind].clear();pool=captionPools[kind];}const value=pool[Math.floor(Math.random()*pool.length)];captionHistory[kind].add(value);return value;}
  async function handlePhotoCaptionMessage(msg,jid,sender,incomingText){
    if(!getPhotoCaptionSettings().enabled||jid.endsWith("@g.us"))return false;
    const key=sender||jid,text=(incomingText||"").trim(),pending=pendingPhotoPosts.get(key);
    if(pending){
      if(/^cancel$/i.test(text)){pendingPhotoPosts.delete(key);await sock.sendMessage(jid,{text:"फोटो पोस्ट अनुरोध रद्द कर दिया गया।"});return true;}
      if(!/^\d+$/.test(text)){await sock.sendMessage(jid,{text:"ग्रुप चुनने के लिए सूची में दिया गया नंबर भेजें। रद्द करने के लिए cancel लिखें।"});return true;}
      const n=Number(text);if(n<1||n>pending.groups.length){await sock.sendMessage(jid,{text:"सही ग्रुप नंबर भेजें या cancel लिखें।"});return true;}
      const group=pending.groups[n-1];pendingPhotoPosts.delete(key);
      try{const meta=await sock.groupMetadata(group.id),normalized=jidNormalizedUser(key);const admin=meta.participants.some(p=>isAdmin(p)&&[p.id,p.jid,p.phoneNumber].filter(Boolean).some(x=>jidNormalizedUser(x)===normalized));if(!admin){await sock.sendMessage(jid,{text:"केवल उस ग्रुप के Admin ही वहाँ फोटो पोस्ट कर सकते हैं।"});return true;}const caption=pickPhotoCaption(pending.kind).split("\n").map(line=>"*"+line.trim()+"*").join("\n");await sock.sendMessage(group.id,{image:pending.buffer,caption});await sock.sendMessage(jid,{text:"✅ फोटो "+group.name+" ग्रुप में पोस्ट हो गई।"});}catch(e){console.error("Photo caption post failed:",e.message);await sock.sendMessage(jid,{text:"फोटो पोस्ट नहीं हो पाई। ग्रुप कनेक्शन और Admin अनुमति जाँचें।"});}return true;
    }
    if(!getImageMessage(msg.message))return false;
    const kind=/(shayari|शायरी)/i.test(text)?"shayari":/(jokes?|जोक्स?|मजाक|चुटकुले)/i.test(text)?"jokes":"";
    if(!kind){await sock.sendMessage(jid,{text:"फोटो के साथ Shayari या Jokes लिखें।"});return true;}
    try{
      const buffer=await downloadMediaMessage(msg,"buffer",{},{logger:pino({level:"silent"}),reuploadRequest:sock.updateMediaMessage});
      if(!Buffer.isBuffer(buffer)||buffer.length>15*1024*1024){await sock.sendMessage(jid,{text:"फोटो 15 MB से कम होनी चाहिए।"});return true;}
      const all=await getGroups(),groups=[];
      for(const g of all){try{const meta=await sock.groupMetadata(g.id),id=jidNormalizedUser(key);if(meta.participants.some(p=>isAdmin(p)&&[p.id,p.jid,p.phoneNumber].filter(Boolean).some(x=>jidNormalizedUser(x)===id)))groups.push(g);}catch{}}
      if(!groups.length){await sock.sendMessage(jid,{text:"आप जिन ग्रुप में Admin हैं, उनमें से कोई उपलब्ध नहीं मिला।"});return true;}
      pendingPhotoPosts.set(key,{buffer,kind,groups});
      await sock.sendMessage(jid,{text:"📸 किस ग्रुप में पोस्ट करनी है?\n\n"+groups.map((g,i)=>(i+1)+". "+g.name).join("\n")+"\n\nनंबर भेजें। 5 मिनट में अनुरोध हट जाएगा।"});
      const timer=setTimeout(()=>{if(pendingPhotoPosts.get(key)?.buffer===buffer)pendingPhotoPosts.delete(key);},300000);timer.unref?.();
    }catch(e){console.error("Photo caption preparation failed:",e.message);await sock.sendMessage(jid,{text:"फोटो पढ़ने में समस्या आई। दोबारा भेजें।"});}
    return true;
  }

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      if (!msg.message) continue;
      const jid = msg.key.remoteJid;
      if (!jid || jid === "status@broadcast") continue;
      const text = messageText(msg.message);
      const sender = msg.key.participant || (msg.key.fromMe ? sock.user?.id : jid);
      if (!jid.endsWith("@g.us")) {
        if (await handlePhotoCaptionMessage(msg, jid, sender, text)) continue;
        const mediaAccess = getMediaAccess();
        const mediaAllowed = mediaAccess.publicEnabled || (msg.key.fromMe && mediaAccess.ownerEnabled);
        if (text && mediaAllowed && await handleMediaRequest(jid,sender,text)) continue;
        continue;
      }
      const command = text.toLowerCase();
      try {
        const metadata = await sock.groupMetadata(jid);
        const normalizedSender = sender ? jidNormalizedUser(sender) : "";
        const senderInfo = metadata.participants.find(p => {
          const ids = [p.id, p.jid, p.phoneNumber].filter(Boolean);
          return ids.some(id => jidNormalizedUser(id) === normalizedSender);
        });
        const senderIsAdmin = isAdmin(senderInfo);
        const mediaAccess = getMediaAccess();
        const mediaAllowed = mediaAccess.publicEnabled || (msg.key.fromMe && mediaAccess.ownerEnabled);
        if (text && senderIsAdmin && mediaAllowed && await handleMediaRequest(jid,sender,text)) continue;
        settings[jid] ??= { antilink: false, welcome: false };
        settings[jid].name = metadata.subject || settings[jid].name || jid;
        const group = settings[jid];
        const activityId = senderInfo?.phoneNumber || senderInfo?.id || senderInfo?.jid || sender;
        if (activityId) {
          const activityJid = jidNormalizedUser(activityId);
          group.activity ??= {};
          group.activity[activityJid] = Date.now();
          if (group.inactiveWarnings) delete group.inactiveWarnings[activityJid];
          saveSettings();
        }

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
        const analyticsId = activityId ? jidNormalizedUser(activityId) : (sender ? jidNormalizedUser(sender) : "");
        group.analytics ||= { messages: {}, links: {}, deletedLinks: {}, linkTotal: 0, deletedLinkTotal: 0, since: Date.now() };
        group.analytics.messages ||= {}; group.analytics.links ||= {}; group.analytics.deletedLinks ||= {};
        if (analyticsId) {
          group.analytics.messages[analyticsId] = (group.analytics.messages[analyticsId] || 0) + 1;
          if (hasLink) { group.analytics.links[analyticsId] = (group.analytics.links[analyticsId] || 0) + 1; group.analytics.linkTotal = (group.analytics.linkTotal || 0) + 1; }
          saveSettings();
        }
        if (hasLink && !senderIsAdmin) {
          try {
            await sock.sendMessage(jid, { delete: msg.key });
            if (analyticsId) { group.analytics.deletedLinks[analyticsId] = (group.analytics.deletedLinks[analyticsId] || 0) + 1; group.analytics.deletedLinkTotal = (group.analytics.deletedLinkTotal || 0) + 1; saveSettings(); }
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
    getMediaAccess,
    updateMediaAccess,
    getPhotoCaptionSettings,
    updatePhotoCaptionEnabled,
    getGroups,
    updateSetting,
    getInactiveMembers,
    getZeroPostMembers,
    getGroupAnalytics,
    removeZeroPostMembers,
    warnZeroPostMembers,
    warnAllGroupMembers,
    warnInactiveMembers,
    removeInactiveMembers
  });
  const phone = await chooseAccount();
  rl.close();
  await startBot(phone);
} catch (error) {
  rl.close();
  console.error("Bot startup failed:", error);
  process.exitCode = 1;
}
