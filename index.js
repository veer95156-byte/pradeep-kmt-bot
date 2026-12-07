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


  const localCaptionPools = {
    shayari: {
      nature: [
        "हवाओं में आज कुछ अपना-सा एहसास है 🌿🍃\nपेड़ों की छाँव में दिल के करीब सुकून का वास है 🌳🤍\nकुदरत की इस खूबसूरती में हर पल कुछ खास है 🌼✨",
        "ये खुला आसमान और ये ठंडी हवा 🌤️🍃\nजैसे कह रहे हों, थोड़ा ठहर जा ज़रा 🌿\nहरियाली के बीच मिल जाता है दिल को रास्ता 🌱💚"
      ],
      love: [
        "कुछ एहसास कहने से पूरे नहीं होते ❤️🌹\nकुछ लोग दूर रहकर भी दूर नहीं होते 🫶\nदिल में जगह हो तो फासले मायने नहीं रखते 💞✨",
        "तेरी मुस्कान से दिन में उजाला रहे 😊❤️\nहर लम्हा खुशियों वाला और निराला रहे 🌸\nबस यूँ ही चेहरे पर ये प्यारा-सा नूर रहे ✨🥰"
      ],
      sad: [
        "कुछ खामोशियाँ भी बहुत कुछ कह जाती हैं 🌙💭\nमुस्कुराती आँखें भी कभी कहानी सुनाती हैं 🥀\nहर एहसास को लफ़्ज़ मिलें, ये ज़रूरी तो नहीं 🤍",
        "वक्त के साथ यादों का रंग बदलता नहीं 🍂\nकुछ एहसास दिल से कभी निकलता नहीं 💔\nचेहरा हँसता रहे, तो भी दिल सब बताता नहीं 🌧️"
      ],
      attitude: [
        "अपना अंदाज़ है, किसी की नकल नहीं 😎🔥\nजहाँ दिल कहे वहीं रुकते हैं, हर जगह हलचल नहीं 💯\nइज़्ज़त सबकी करते हैं, पर खुद से कम नहीं 👑✨"
      ],
      general: [
        "छोटी-छोटी खुशियों को जी भर के जी लीजिए 😊🌸\nहर अच्छे पल को यादों में सजा लीजिए ✨\nज़िंदगी फिर वही पल लौटाए, ये ज़रूरी तो नहीं ❤️🍃",
        "मुस्कुराहट से दिन की शुरुआत कीजिए 😊🌞\nदिल में उम्मीदों की एक बात रखिए 🌷\nरास्ते खुद खूबसूरत लगेंगे, बस नज़र में एहसास रखिए 💛"
      ]
    },
    jokes: {
      friends: [
        "दोस्त बोला – भाई, तू हर बार लेट क्यों आता है? 😂\nमैंने कहा – मैं वक्त की कद्र करता हूँ, इसलिए उसे जल्दी खत्म नहीं करता! 🤣\nवो बोला – मतलब? 🤔\nमैंने कहा – मतलब रास्ते में आराम से आता हूँ! 😎"
      ],
      funny: [
        "आज तय किया कि फोन कम चलाऊँगा 📱😌\nफिर फोन में नोटिफिकेशन आया – आपका स्क्रीन टाइम देखिए! 😂\nमैंने कहा, अभी इतना सच सुनने का मूड नहीं है भाई! 🤣🙈"
      ],
      general: [
        "मम्मी बोलीं – दिनभर फोन में क्या करते रहते हो? 📱😅\nमैंने कहा – दुनिया की जानकारी रखता हूँ! 🌍\nमम्मी बोलीं – अच्छा, तो बता धनिया कितने का आया? 🥬😂\nमैंने कहा – मम्मी, ये जानकारी अभी अपडेट नहीं हुई! 🤣"
      ]
    }
  };
  function pickLocalCaption(kind, theme) {
    const pool = localCaptionPools[kind]?.[theme] || localCaptionPools[kind]?.general || [];
    return pool[Math.floor(Math.random() * pool.length)] || "आज का पल अपने आप में खास है 😊✨";
  }
  const freshContentHistory = () => {
    settings.__global ??= {};
    settings.__global.freshContent ??= { imageUrls: [], captions: [] };
    return settings.__global.freshContent;
  };
  const shayariLines = [
    ["खामोश शाम में भी एक कहानी मिल जाती है 🌙","दिल से देखो तो हर चीज़ में रवानी मिल जाती है ✨","मुस्कुराते रहो, ज़िंदगी खुद सुहानी बन जाती है 🌸"],
    ["रास्ते बदलें तो क्या, हौसले वही रहने दो 🌿","हर नए सवेरे को उम्मीद से मिलने दो ☀️","खुशियों को छोटी बातों में खिलने दो 💛"],
    ["चाँदनी रात और ठंडी हवा का पैगाम है 🌙","हर पल को जी लेना ही ज़िंदगी का नाम है 🍃","आज की मुस्कान कल की खूबसूरत याद है 😊"],
    ["कुछ सपने आँखों में रोशनी भर जाते हैं ✨","कुछ लम्हे दिल में अपना घर कर जाते हैं 🤍","अच्छे एहसास उम्र भर साथ रह जाते हैं 🌷"],
    ["फूलों-सी खुशबू हर बात में रहने दो 🌺","दिल में थोड़ी-सी बरसात रहने दो 🌦️","ज़िंदगी खूबसूरत है, इसे मुस्कुराने दो 💚"],
    ["ना मंज़िल की जल्दी, ना सफ़र से शिकायत 🚶","हर दिन से सीखना ही है असली इनायत 🌼","अपने अंदाज़ में जीना ही है खूबसूरत आदत 😌"]
  ];
  const jokeLines = [
    "दोस्त: पढ़ाई कैसी चल रही है? 📚\nमैं: बिल्कुल Wi-Fi जैसी! 😂\nदोस्त: मतलब?\nमैं: कभी कनेक्ट होती है, कभी सिग्नल ही नहीं आता! 🤣",
    "मम्मी: फोन रखकर थोड़ा पढ़ भी लिया करो! 📱\nमैं: पढ़ ही तो रहा हूँ! 😇\nमम्मी: क्या?\nमैं: लोगों के स्टेटस! 😂",
    "टीचर: बताओ, मेहनत का फल क्या होता है? 🍎\nस्टूडेंट: सर, छुट्टी! 😁\nटीचर: वो कैसे?\nस्टूडेंट: मेहनत के बाद सबको वही चाहिए! 🤣",
    "दोस्त: तू इतना खुश कैसे रहता है? 😎\nमैं: उम्मीद कम रखता हूँ! 😂\nदोस्त: फिर?\nमैं: छोटी चीज़ भी सरप्राइज़ लगती है! 🤣",
    "अलार्म: उठ जाओ, सुबह हो गई! ⏰\nमैं: पाँच मिनट और! 😴\nअलार्म: ये पाँच मिनट कल भी बोले थे!\nमैं: पुरानी बातें मत दोहरा! 😂",
    "दिमाग: आज जल्दी सो जाना! 🧠\nफोन: बस एक वीडियो और! 📱\nसुबह: दोनों में से किसी ने मेरी बात नहीं मानी! 🤣"
  ];
  function makeFreshCaption(kind) {
    const history = freshContentHistory();
    const allShayariLines = shayariLines.flat();
    const jokeEndings = [
      "बस फिर क्या था, सब हँसने लगे! 😂",
      "उस दिन से ये बात याद रखी! 🤣",
      "जवाब सुनकर सबकी बोलती बंद हो गई! 😄",
      "और इसी को कहते हैं देसी टैलेंट! 😎",
      "कहानी यहीं खत्म, हँसी अभी बाकी है! 😁",
      "अब आप ही बताओ, गलती किसकी थी? 🙈"
    ];
    let caption = "";
    for (let attempt = 0; attempt < 40; attempt++) {
      if (kind === "shayari") {
        const chosen = [];
        while (chosen.length < 3) {
          const line = allShayariLines[Math.floor(Math.random() * allShayariLines.length)];
          if (!chosen.includes(line)) chosen.push(line);
        }
        caption = chosen.join("\n");
      } else {
        caption = jokeLines[Math.floor(Math.random() * jokeLines.length)] + "\n" +
          jokeEndings[Math.floor(Math.random() * jokeEndings.length)];
      }
      if (!history.captions.includes(caption)) break;
    }
    history.captions.push(caption);
    history.captions = history.captions.slice(-100);
    saveSettings();
    return caption;
  }
  async function getFreshCommonsImage(kind) {
    const history = freshContentHistory();
    const terms = kind === "jokes"
      ? ["funny cartoon illustration", "comic cartoon", "funny animal illustration"]
      : ["nature landscape", "flowers landscape", "sunset landscape", "mountain landscape"];
    for (let round = 0; round < terms.length; round++) {
      const term = terms[Math.floor(Math.random() * terms.length)];
      const api = new URL("https://commons.wikimedia.org/w/api.php");
      api.search = new URLSearchParams({
        action: "query", format: "json", origin: "*", generator: "search",
        gsrsearch: term, gsrnamespace: "6", gsrlimit: "30",
        prop: "imageinfo", iiprop: "url|extmetadata", iiurlwidth: "1000"
      }).toString();
      const response = await fetch(api, { headers: { "User-Agent": "PRADEEP-KMT-BOT/1.0" }, signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error("Wikimedia image search failed (" + response.status + ")");
      const data = await response.json();
      const pages = Object.values(data.query?.pages || {}).filter(p =>
        p.imageinfo?.[0]?.thumburl && /^image\/(jpeg|png|webp)$/i.test(p.imageinfo[0].mime || "") &&
        !history.imageUrls.includes(p.imageinfo[0].url)
      );
      if (!pages.length) continue;
      const page = pages[Math.floor(Math.random() * pages.length)];
      const info = page.imageinfo[0], meta = info.extmetadata || {};
      const license = meta.LicenseShortName?.value || "Wikimedia Commons";
      const artist = (meta.Artist?.value || "Wikimedia Commons contributor").replace(/<[^>]*>/g, "").slice(0, 160);
      const imageResponse = await fetch(info.thumburl, { signal: AbortSignal.timeout(25000) });
      if (!imageResponse.ok) continue;
      const buffer = Buffer.from(await imageResponse.arrayBuffer());
      if (!buffer.length || buffer.length > 12 * 1024 * 1024) continue;
      history.imageUrls.push(info.url);
      history.imageUrls = history.imageUrls.slice(-300);
      saveSettings();
      return { buffer, credit: "📷 स्रोत: Wikimedia Commons | " + artist + " | " + license + "\n" + page.title };
    }
    throw new Error("इस विषय की नई फोटो अभी नहीं मिली। थोड़ी देर बाद फिर कोशिश करें।");
  }
  async function sendFreshShayariOrJoke(jid, kind) {
    const caption = makeFreshCaption(kind);
    const image = await getFreshCommonsImage(kind);
    const text = caption.split("\n").map(line => "*" + line.replace(/\*/g, "").trim() + "*").join("\n");
    await sock.sendMessage(jid, { image: image.buffer, caption: text + "\n\n— PRADEEP KMT\n" + image.credit });
  }
  function getImageMessage(message){let m=message;while(m?.ephemeralMessage?.message)m=m.ephemeralMessage.message;while(m?.viewOnceMessage?.message)m=m.viewOnceMessage.message;return m?.imageMessage||null;}
  async function handlePhotoCaptionMessage(msg,jid,sender,incomingText){
    if(!getPhotoCaptionSettings().enabled||jid.endsWith("@g.us"))return false;
    const key=sender||jid,text=(incomingText||"").trim(),pending=pendingPhotoPosts.get(key);
    if(pending){
      if(/^cancel$/i.test(text)){pendingPhotoPosts.delete(key);await sock.sendMessage(jid,{text:"फोटो पोस्ट अनुरोध रद्द कर दिया गया।"});return true;}
      if(!/^\d+$/.test(text)){await sock.sendMessage(jid,{text:"ग्रुप चुनने के लिए सूची में दिया गया नंबर भेजें। रद्द करने के लिए cancel लिखें।"});return true;}
      const n=Number(text);if(n<1||n>pending.groups.length){await sock.sendMessage(jid,{text:"सही ग्रुप नंबर भेजें या cancel लिखें।"});return true;}
      const group=pending.groups[n-1];pendingPhotoPosts.delete(key);
      try{const meta=await sock.groupMetadata(group.id),normalized=jidNormalizedUser(key);const admin=meta.participants.some(p=>isAdmin(p)&&[p.id,p.jid,p.phoneNumber].filter(Boolean).some(x=>jidNormalizedUser(x)===normalized));if(!admin){await sock.sendMessage(jid,{text:"केवल उस ग्रुप के Admin ही वहाँ फोटो पोस्ट कर सकते हैं।"});return true;}const generated=pickLocalCaption(pending.kind,pending.theme)+"\n— PRADEEP KMT";const caption=generated.split("\n").map(line=>"*"+line.replace(/\*/g,"").trim()+"*").join("\n");await sock.sendMessage(group.id,{image:pending.buffer,caption});await sock.sendMessage(jid,{text:"✅ फोटो "+group.name+" ग्रुप में पोस्ट हो गई।"});}catch(e){console.error("Photo caption post failed:",e.message);const reason=e.message.includes("GEMINI_API_KEY")?"Termux की .env फ़ाइल में GEMINI_API_KEY सेट करें।":e.message.includes("Gemini API")?"Gemini API से कैप्शन नहीं बन पाया: "+e.message:"फोटो पोस्ट नहीं हो पाई। ग्रुप कनेक्शन और Admin अनुमति जाँचें।";await sock.sendMessage(jid,{text:"❌ "+reason});}return true;
    }
    if(!getImageMessage(msg.message))return false;
    const kind=/(shayari|शायरी)/i.test(text)?"shayari":/(jokes?|जोक्स?|मजाक|चुटकुले)/i.test(text)?"jokes":"";const theme=/nature|प्रकृति|nature|green|हरियाली/i.test(text)?"nature":/love|प्यार|मोहब्बत|romantic/i.test(text)?"love":/sad|दर्द|उदास|गम/i.test(text)?"sad":/attitude|swag|रौब/i.test(text)?"attitude":/friends|दोस्त|यार/i.test(text)?"friends":/funny|मस्ती|हंसी|मज़ाक/i.test(text)?"funny":"general";
    if(!kind){await sock.sendMessage(jid,{text:"फोटो के साथ Shayari या Jokes लिखें।"});return true;}
    try{
      const buffer=await downloadMediaMessage(msg,"buffer",{},{logger:pino({level:"silent"}),reuploadRequest:sock.updateMediaMessage});
      if(!Buffer.isBuffer(buffer)||buffer.length>12*1024*1024){await sock.sendMessage(jid,{text:"फोटो 12 MB से कम होनी चाहिए।"});return true;}
      const all=await getGroups(),groups=[];
      for(const g of all){try{const meta=await sock.groupMetadata(g.id),id=jidNormalizedUser(key);if(meta.participants.some(p=>isAdmin(p)&&[p.id,p.jid,p.phoneNumber].filter(Boolean).some(x=>jidNormalizedUser(x)===id)))groups.push(g);}catch{}}
      if(!groups.length){await sock.sendMessage(jid,{text:"आप जिन ग्रुप में Admin हैं, उनमें से कोई उपलब्ध नहीं मिला।"});return true;}
      pendingPhotoPosts.set(key,{buffer,kind,theme,groups});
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
        if (getPhotoCaptionSettings().enabled && /^(shayari|शायरी)$/i.test(text)) {
          try { await sendFreshShayariOrJoke(jid, "shayari"); }
          catch (error) { console.error("Fresh shayari failed:", error.message); await sock.sendMessage(jid, { text: "❌ नई शायरी/फोटो नहीं मिल पाई। थोड़ी देर बाद फिर कोशिश करें।" }); }
          continue;
        }
        if (getPhotoCaptionSettings().enabled && /^(jokes?|जोक्स?|मजाक|चुटकुले)$/i.test(text)) {
          try { await sendFreshShayariOrJoke(jid, "jokes"); }
          catch (error) { console.error("Fresh joke failed:", error.message); await sock.sendMessage(jid, { text: "❌ नया जोक/फोटो नहीं मिल पाया। थोड़ी देर बाद फिर कोशिश करें।" }); }
          continue;
        }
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
