import "dotenv/config";
import { startDashboard, rotateDashboardAccessToken } from "./dashboard.js";
import { sendList as sendWhatsAppDropdown } from "baileys-buttons";
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  jidNormalizedUser,
  downloadMediaMessage,
  proto,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  getMediaKeys
} from "@whiskeysockets/baileys";
import pino from "pino";
import { Jimp } from "jimp";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  createSoundSticker,
  installSoundStickerCodec,
  registerPendingSoundSticker
} from "wa-sound-sticker";

const execFileAsync = promisify(execFile);

// WhatsApp sound stickers need a streamingSidecar calculated from the exact
// encrypted Ogg upload. prepareWAMessageMedia uploads the audio but does not
// populate this sticker-specific sidecar in every Baileys version.
async function buildSoundStickerStreamingSidecar(audioBuffer, audioMessage) {
  if (!audioMessage?.mediaKey || !audioMessage?.fileEncSha256) {
    throw new Error("Audio upload did not return mediaKey/fileEncSha256.");
  }
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(audioMessage.mediaKey), "audio");
  if (!iv || !cipherKey || !macKey) throw new Error("Could not derive WhatsApp audio media keys.");

  const cipher = crypto.createCipheriv("aes-256-cbc", cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(audioBuffer), cipher.final()]);
  const mac = crypto.createHmac("sha256", macKey).update(iv).update(encrypted).digest().subarray(0, 10);
  const encryptedHash = crypto.createHash("sha256").update(encrypted).update(mac).digest();
  const expectedHash = Buffer.from(audioMessage.fileEncSha256);
  if (encryptedHash.length !== expectedHash.length || !crypto.timingSafeEqual(encryptedHash, expectedHash)) {
    throw new Error("Uploaded audio encryption hash mismatch; refusing to send a broken sound sticker.");
  }

  const chunks = [];
  for (let offset = 0; offset < encrypted.length; offset += 64 * 1024) {
    const previous = offset === 0 ? iv : encrypted.subarray(offset - 16, offset);
    const chunk = encrypted.subarray(offset, offset + 64 * 1024);
    chunks.push(crypto.createHmac("sha256", macKey).update(previous).update(chunk).digest().subarray(0, 10));
  }
  return Buffer.concat(chunks);
}

const mediaChoices = new Map();
const mediaBusy = new Set();
const pendingPhotoPosts = new Map();
const photoPostTimers = new Map();
const AUTH_DIR = "./auth_info";
const SETTINGS_PATH = "./settings.json";
const rl = readline.createInterface({ input, output });
let connectionStatus = "starting";
let dashboardPhotoPostTrigger = null;
let dashboardPhotoPostStopTrigger = null;
const photoPostStopRequests = new Set();
let photoPostingProgress = { status: "idle", startedAt: null, finishedAt: null, total: 0, sent: 0, remaining: 0, elapsedMs: 0, etaMs: null, groups: [], message: "अभी कोई पोस्टिंग नहीं चल रही।" };
function getPhotoPostingProgress() {
  const now = Date.now();
  const elapsedMs = photoPostingProgress.startedAt ? Math.max(0, (photoPostingProgress.finishedAt || now) - photoPostingProgress.startedAt) : 0;
  const avgMs = photoPostingProgress.sent > 0 ? elapsedMs / photoPostingProgress.sent : null;
  const etaMs = photoPostingProgress.status === "completed" ? 0 : photoPostingProgress.status === "sending" && avgMs !== null ? Math.round(photoPostingProgress.remaining * avgMs) : photoPostingProgress.etaMs;
  return { ...photoPostingProgress, elapsedMs, etaMs, groups: photoPostingProgress.groups.map(group => ({ ...group })) };
}

const romanHindiSignals = new Set("hai hain ho hun hu kya kyun kyu ka ki ke ko se me mein mera meri mere tera teri tere tum tu aap main mai hum ham woh wo ye yeh jo jab tab kab nahi nahin na mat bhi hi aur or par pyar pyaar mohabbat ishq dil jaan zindagi khushi gham dard yaad sapna khwab raat din subah sham shaam chand chaand aankh aankhen nazar muskurahat hasi aansu rooh saath sath juda judai milna chahat pasand wafaa wafa bewafa intezar intezaar apna apni apne tumhara tumhari tumhare ehsaas khayal alfaaz baatein baat lamhe lamha pal har kabhi hamesha abhi phir bas sirf agar lekin".split(/\s+/));
function isEnglishOnlyShayari(text) {
  const clean = String(text || "").replace(/<[^>]*>/g, " ").replace(/[^\p{L}\p{M}]+/gu, " ").trim();
  if (!clean || /[\u0900-\u097F]/.test(clean)) return false;
  const words = clean.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length < 5) return false;
  return !words.some(word => romanHindiSignals.has(word));
}
function filterEnglishOnlyShayari(list) {
  if (!Array.isArray(list)) return { list: [], removed: 0 };
  const kept = list.filter(item => !isEnglishOnlyShayari(item));
  return { list: kept, removed: list.length - kept.length };
}
function parseNumberedShayariBlocks(rawText) {
  const lines = String(rawText || "").replace(/\r/g, "").split("\n");
  const entries = [];
  let started = false, currentNumber = null, current = [];
  const headingNumber = line => {
    const match = line.trim().match(/^\*{0,2}\s*(?:(?:SHAYARI|शायरी)\s*)?(\d{1,4})\s*\*{0,2}\s*(?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s*)*$/iu);
    return match ? Number(match[1]) : null;
  };
  const isDivider = line => {
    const plain = line.trim().replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "").replace(/\s/g, "");
    return plain.length >= 3 && /^[.\-_=·•━─═]+$/u.test(plain);
  };
  const flush = () => {
    const text = current.map(line => line.trim()
      .replace(/^\*+\s*/, "")
      .replace(/\*+(?=\s*[\p{Extended_Pictographic}\uFE0F\u200D]*\s*$)/u, ""))
      .join("\n").trim();
    if (text) entries.push({ number: currentNumber, text });
    current = [];
    currentNumber = null;
  };
  for (const rawLine of lines) {
    const number = headingNumber(rawLine);
    if (number !== null) {
      if (started) flush();
      started = true;
      currentNumber = number;
      continue;
    }
    if (!started || isDivider(rawLine)) continue;
    current.push(rawLine);
  }
  if (started) flush();
  return { found: started, entries };
}
function loadSettings() {
  try {
    const loaded = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));
    const saved = loaded.__global?.savedPhotoCaptions;
    let settingsChanged = false;
    loaded.__global ??= {};
    loaded.__global.usedSavedPhotoCaptions ??= { shayari: [], jokes: [] };
    loaded.__global.usedSavedPhotoCaptions.shayari ??= [];
    loaded.__global.usedSavedPhotoCaptions.jokes ??= [];
    if (saved && Array.isArray(saved.shayari)) {
      const filtered = filterEnglishOnlyShayari(saved.shayari);
      if (filtered.removed) {
        saved.shayari = filtered.list;
        console.log(`[Shayari Filter] Removed ${filtered.removed} English-only entries; kept Hindi, Roman Hindi and mixed entries.`);
        settingsChanged = true;
      }
    }
    if (settingsChanged) fs.writeFileSync(SETTINGS_PATH, JSON.stringify(loaded, null, 2));
    return loaded;
  } catch {
    return {};
  }
}
let settings = loadSettings();
function saveSettings() {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2));
}

// Module-level dashboard action: startDashboard is created outside startBot(),
// so its callback must resolve this function from the module scope.

const LICENSED_HINDI_MUSIC_PAGE = "https://abhishekchaudhary.com/ncs";
const LICENSED_HINDI_MUSIC_HOST = "abhishekchaudhary.com";
function getHindiSongSettings() {
  settings.__global ||= {};
  settings.__global.hindiSongSender ||= { used: [], groupIds: [] };
  const state = settings.__global.hindiSongSender;
  state.used = Array.isArray(state.used) ? state.used : [];
  state.groupIds = Array.isArray(state.groupIds) ? state.groupIds.filter(id => typeof id === "string" && id.endsWith("@g.us")) : [];
  return { groupIds: [...state.groupIds], usedCount: state.used.length, catalog: "Licensed Hindi/Urdu MP3" };
}
function updateHindiSongGroups(groupIds) {
  if (!Array.isArray(groupIds) || groupIds.length > 100 || groupIds.some(id => typeof id !== "string" || !id.endsWith("@g.us"))) throw new Error("Invalid group selection");
  settings.__global ||= {};
  settings.__global.hindiSongSender ||= { used: [], groupIds: [] };
  settings.__global.hindiSongSender.groupIds = [...new Set(groupIds)];
  saveSettings();
  return getHindiSongSettings();
}
async function getLicensedHindiCatalog() {
  const response = await fetch(LICENSED_HINDI_MUSIC_PAGE, {
    headers: { "User-Agent": "Mozilla/5.0 PRADEEP-KMT-BOT licensed-audio catalog", "Accept": "text/html" },
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error("Licensed music catalog unavailable (HTTP " + response.status + ").");
  const html = await response.text();
  if (html.length > 3000000 || !/Creative Commons Attribution 4\.0|CC BY 4\.0/i.test(html)) throw new Error("Catalog license could not be verified; no audio was downloaded.");
  const found = [];
  const seen = new Set();
  for (const match of html.matchAll(/href=["']([^"'<>]+\.mp3(?:\?[^"']*)?)["']/gi)) {
    let url;
    try { url = new URL(match[1], LICENSED_HINDI_MUSIC_PAGE); } catch { continue; }
    if (url.protocol !== "https:" || url.hostname !== LICENSED_HINDI_MUSIC_HOST || !url.pathname.startsWith("/media/audio/") || seen.has(url.href)) continue;
    seen.add(url.href);
    const slug = decodeURIComponent(path.basename(url.pathname, ".mp3"));
    const title = slug.replace(/[-_]+/g, " ").replace(/\b(v\d+)\b/gi, (_, v) => v.toUpperCase()).replace(/\s+/g, " ").trim();
    found.push({ title, url: url.href, slug });
  }
  if (found.length < 5) throw new Error("Catalog में अभी 5 सत्यापित MP3 नहीं मिले।");
  return found;
}
async function downloadLicensedHindiTrack(track) {
  const dir = path.join(process.cwd(), "licensed_music_cache");
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, track.slug + ".mp3");
  try {
    const stat = await fs.promises.stat(file);
    if (stat.size > 1024 && stat.size <= 20971520) return await fs.promises.readFile(file);
  } catch {}
  const response = await fetch(track.url, { headers: { "User-Agent": "Mozilla/5.0 PRADEEP-KMT-BOT audio download" }, signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error("MP3 download failed for " + track.title + " (HTTP " + response.status + ").");
  const type = response.headers.get("content-type") || "";
  const buffer = Buffer.from(await response.arrayBuffer());
  if ((!type.includes("audio") && !/\.mp3(?:\?|$)/i.test(track.url)) || buffer.length < 1024 || buffer.length > 20971520) throw new Error("Downloaded file failed audio validation: " + track.title);
  await fs.promises.writeFile(file, buffer);
  return buffer;
}
async function sendHindiSongs(category, groupIds) {
  if (!activeSocket || connectionStatus !== "connected") throw new Error("WhatsApp bot connected नहीं है।");
  if (category !== "licensed") throw new Error("केवल अनुमति-प्राप्त Licensed Hindi Songs कैटलॉग उपलब्ध है।");
  if (!Array.isArray(groupIds) || groupIds.length < 1 || groupIds.length > 50 || groupIds.some(id => typeof id !== "string" || !id.endsWith("@g.us"))) throw new Error("कम-से-कम एक और अधिकतम 50 ग्रुप चुनें।");
  const currentGroups = await getGroups();
  const allowed = new Set(currentGroups.map(g => g.id));
  const targets = [...new Set(groupIds)];
  if (!targets.length || targets.some(id => !allowed.has(id))) throw new Error("कुछ चुने हुए ग्रुप अब उपलब्ध नहीं हैं। ग्रुप सूची refresh करें।");
  settings.__global ||= {};
  settings.__global.hindiSongSender ||= { used: [], groupIds: [] };
  const global = settings.__global.hindiSongSender;
  global.used = Array.isArray(global.used) ? global.used : [];
  const catalog = await getLicensedHindiCatalog();
  const used = new Set(global.used);
  const available = catalog.filter(track => !used.has(track.url));
  if (available.length < 5) throw new Error("इस लाइसेंस प्राप्त कैटलॉग में अभी केवल " + available.length + " नए गाने बचे हैं।");
  const batch = available.slice(0, 5);
  const files = [];
  for (const track of batch) files.push({ track, buffer: await downloadLicensedHindiTrack(track) });
  let sentGroups = 0;
  for (const groupId of targets) {
    for (const { track, buffer } of files) {
      await activeSocket.sendMessage(groupId, {
        audio: buffer,
        mimetype: "audio/mpeg",
        ptt: false,
        fileName: track.slug + ".mp3",
        caption: "🎵 " + track.title + "\nSong: " + track.title + " by Abhishek Chaudhary\nSource: " + LICENSED_HINDI_MUSIC_PAGE + "\nLicense: CC BY 4.0 https://creativecommons.org/licenses/by/4.0/"
      });
      await new Promise(resolve => setTimeout(resolve, 1300));
    }
    sentGroups++;
    if (sentGroups === 1) {
      global.used.push(...batch.map(track => track.url));
      saveSettings();
    }
  }
  return { sentGroups, songs: batch.map(track => track.title), remaining: Math.max(0, catalog.length - global.used.length), format: "MP3 audio" };
}

function clearShayariAutoComments() {
  settings.__global ||= {};
  const current = settings.__global.shayariAutoComments;
  const count = Array.isArray(current) ? current.length : 0;
  settings.__global.shayariAutoComments = [];
  settings.__global.shayariReplyHistory = {};
  saveSettings();
  return count;
}


function getWatermarkText() {
  const saved = settings.__global?.watermark;
  return typeof saved === "string" && saved.trim()
    ? saved.trim()
    : "> _🦋⃝⃪꯭⃕⃔ 🇵‌ʀᴀ֟͜ᴅᴇᴇ֟͜ᴘ🩷⎯꯭᪳ᥫ᭡_";
}
function updateSetting(id, key, value) {
  settings[id] ??= { antilink: false, welcome: false };
  settings[id][key] = value;
  saveSettings();
}
function updateWelcomeMessage(id, message) {
  if (typeof id !== "string" || !id.endsWith("@g.us")) throw new Error("Invalid group");
  if (typeof message !== "string" || message.length > 1500) throw new Error("Welcome message must be 1500 characters or less");
  settings[id] ??= { antilink: false, welcome: false };
  settings[id].welcomeMessage = message.trim();
  saveSettings();
}
function getMediaAccess() {
  settings.__global ??= {};
  settings.__global.mediaAccess ??= { publicEnabled: false, ownerEnabled: false };
  return settings.__global.mediaAccess;
}
function getPhotoCaptionSettings() {
  settings.__global ??= {};
  settings.__global.photoCaption ??= { enabled: false };
  const saved = settings.__global.savedPhotoCaptions || { shayari: [], jokes: [] };
  const pools = settings.__global.shayariPhotoPools || {};
  const photoQueueCount = Object.values(pools).reduce((total, list) => total + (Array.isArray(list) ? list.length : 0), 0);
  const photoTargetGroupIds = Array.isArray(settings.__global.photoTargetGroupIds) ? settings.__global.photoTargetGroupIds : [];
  const postingGapSeconds = [3, 6, 9, 12].includes(Number(settings.__global.photoCaption.postingGapSeconds)) ? Number(settings.__global.photoCaption.postingGapSeconds) : 3;
  return { ...settings.__global.photoCaption, postingGapSeconds, photoTargetGroupIds, shayariCount: (saved.shayari || []).length, jokesCount: (saved.jokes || []).length, photoQueueCount };
}

function getImportSettings() { settings.__global ??= {}; settings.__global.webImport ??= { sources: [], running: false, totalImported: 0, lastStatus: "idle" }; return settings.__global.webImport; }
function getImportSnapshot() { const state=getImportSettings(); return { running:!!state.running,totalImported:Number(state.totalImported)||0,sources:(state.sources||[]).map(s=>({id:s.id,url:s.url,category:s.category,totalImported:Number(s.totalImported)||0,pagesRead:Number(s.pagesRead)||0,pagesQueued:Number(s.pagesQueued)||0,currentPage:s.currentPage||"",lastChecked:s.lastChecked||null,status:s.status||"waiting",lastError:s.lastError||""})) }; }
function addImportSource(url,category) {
 if(typeof url!=="string"||url.length>500||!["shayari","jokes"].includes(category))throw new Error("Invalid source");
 let parsed;try{parsed=new URL(url.trim())}catch{throw new Error("Chrome से कॉपी किया हुआ valid website URL डालें।")}
 if(!["http:","https:"].includes(parsed.protocol)||!parsed.hostname.includes("."))throw new Error("केवल public website का http/https link मान्य है।");
 if(["localhost","127.0.0.1","0.0.0.0"].includes(parsed.hostname)||parsed.hostname.endsWith(".local"))throw new Error("यह website address स्वीकार नहीं है।");
 const state=getImportSettings();if(state.sources.some(s=>s.url===parsed.href))throw new Error("यह website पहले से जुड़ी हुई है।");
 state.sources.push({id:crypto.randomUUID(),url:parsed.href,category,totalImported:0,lastChecked:null,status:"waiting",lastError:"",seenIds:[]});saveSettings();return getImportSnapshot();
}
function decodeXmlEntities(value) { return String(value||"").replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n)||32)); }
async function discoverWebsiteSources() {
 const state=getImportSettings(), found=[], errors=[];
 const searches=[
  {category:"shayari",q:"हिंदी शायरी"},
  {category:"shayari",q:"Hindi shayari blog"},
  {category:"shayari",q:"Hinglish shayari"},
  {category:"jokes",q:"हिंदी चुटकुले"},
  {category:"jokes",q:"Hindi jokes blog"},
  {category:"jokes",q:"Hinglish jokes"}
 ];
 const known=new Set(state.sources.map(s=>{try{return new URL(s.url).hostname.replace(/^www\./,"")}catch{return s.url}}));
 for(const item of searches){
  try{
   const rssUrl="https://news.google.com/rss/search?q="+encodeURIComponent(item.q)+"&hl=hi&gl=IN&ceid=IN:hi";
   const response=await fetch(rssUrl,{headers:{"User-Agent":"Mozilla/5.0 (compatible; PRADEEP-KMT-BOT/1.0; RSS-discovery)","Accept":"application/rss+xml, application/xml, text/xml"},signal:AbortSignal.timeout(15000),redirect:"follow"});
   if(!response.ok)throw new Error("RSS HTTP "+response.status);
   const xml=await response.text();if(xml.length>1500000)throw new Error("RSS response too large");
   for(const itemXml of xml.match(/<item\b[\s\S]*?<\/item>/gi)||[]){
    const title=decodeXmlEntities((itemXml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)||[])[1]||"");
    const sourceTag=(itemXml.match(/<source\b([^>]*)>([\s\S]*?)<\/source>/i)||[]);
    const sourceName=decodeXmlEntities(sourceTag[2]||"");
    const sourceUrlMatch=(sourceTag[1]||"").match(/url=["']([^"']+)["']/i);
    const rawLink=decodeXmlEntities(sourceUrlMatch?.[1]||"").trim();
    if(!rawLink)continue;
    let target;try{target=new URL(rawLink)}catch{continue}
    if(!["http:","https:"].includes(target.protocol)||/^(news\.google\.com|google\.com)$/i.test(target.hostname))continue;
    target.hash="";target.search="";
    const host=target.hostname.replace(/^www\./,"");
    if(known.has(host))continue;
    if(state.sources.length+found.length>=50)break;
    known.add(host);
    found.push({url:target.href,category:item.category,title:(title+" · "+sourceName).slice(0,160)});
   }
  }catch(error){errors.push(item.q+": "+String(error.message||error).slice(0,100));}
 }
 for(const item of found){
  try{addImportSource(item.url,item.category);const source=state.sources[state.sources.length-1];if(source)source.discoveredTitle=item.title;}
  catch{}
 }
 state.discoveryLastRun=new Date().toISOString();
 state.discoveryFound=(Number(state.discoveryFound)||0)+found.length;
 saveSettings();
 return {added:found.length,errors:errors.slice(0,4),snapshot:getImportSnapshot()};
}
function decodeWebHtml(value) {
 return value.replace(/<script[\s\S]*?<\/script>/gi," ").replace(/<style[\s\S]*?<\/style>/gi," ")
 .replace(/<br\s*\/?>/gi,"\n").replace(/<\/(p|div|li|h[1-6]|blockquote)>/gi,"\n")
 .replace(/<[^>]*>/g," ").replace(/&nbsp;/g," ").replace(/&amp;/g,"&").replace(/&lt;/g,"<")
 .replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'")
 .replace(/[ \t]+/g," ").replace(/ *\n */g,"\n").replace(/\n{3,}/g,"\n\n").trim();
}
function isRealContentText(text,category) {
 const clean=text.replace(/\s+/g," ").trim(), lower=clean.toLowerCase();
 if(clean.length<35||clean.length>1000)return false;
 if(/(love shayari|shayari in hindi|shayari for girlfriend|best shayari|sad shayari|hindi shayari|romantic shayari|latest shayari|read more|click here|share this|follow us|subscribe|privacy policy|terms and conditions)/i.test(clean))return false;
 if(/^(home|about us|contact us|menu|search|categories|archives|next|previous)\b/i.test(clean))return false;
 if(category==="shayari"){
  const lines=text.split(/\n+/).map(x=>x.trim()).filter(x=>x.length>=3);
  const hasPoetryBreaks=lines.length>=2&&lines.length<=8;
  const hasPoeticPunctuation=(clean.match(/[।!?]/g)||[]).length>=1;
  const hasDevanagari=/[\u0900-\u097F]/.test(clean);
  if (isEnglishOnlyShayari(clean)) return false;
  return hasPoetryBreaks&&(hasDevanagari||hasPoeticPunctuation||clean.length<260);
 }
 const jokeSignals=/(एक बार|एक आदमी|एक दिन|पति|पत्नी|डॉक्टर|टीचर|चुटकुला|जोक|प्रश्न|सवाल|जवाब|फिर बोला|फिर कह)/i.test(clean);
 const dialogue=/(?:^|\s)(?:प्रश्न|उत्तर|टीचर|छात्र|डॉक्टर|मरीज|पति|पत्नी)\s*:/i.test(clean);
 return jokeSignals||dialogue;
}
function extractPaginationUrls(html,pageUrl,host) {
 const found=new Set(),base=new URL(pageUrl);
 for(const match of html.matchAll(/<a\b([^>]*?)href\s*=\s*["']([^"']+)["']([^>]*)>([\s\S]*?)<\/a>/gi)){
  const attrs=(match[1]+" "+match[3]).toLowerCase(),label=decodeWebHtml(match[4]).toLowerCase(),href=match[2];
  let u;try{u=new URL(href,pageUrl)}catch{continue}
  if(u.hostname!==host||!["http:","https:"].includes(u.protocol))continue;
  if(/\.(jpg|jpeg|png|gif|webp|pdf|zip|mp4)(?:$|\?)/i.test(u.pathname))continue;
  const isNext=/rel\s*=\s*["'][^"']*\bnext\b/i.test(attrs)||/\b(next|older|अगला|पुराना)\b/i.test(label)||/\/page\/\d+\/?$/i.test(u.pathname)||/[?&](page|paged|p)=\d+/i.test(u.search);
  const isPageNumber=/^\d{1,4}$/.test(label)&&(/[?&](page|paged|p)=\d+/i.test(u.search)||/\/page\/\d+\/?$/i.test(u.pathname)||/pagination|page-numbers/i.test(attrs));
  if(isNext||isPageNumber){u.hash="";found.add(u.href);}
 }
 return [...found];
}
async function fetchPublicHtml(url) {
 const response=await fetch(url,{headers:{"User-Agent":"Mozilla/5.0 (compatible; PRADEEP-KMT-BOT/1.0; public-page-reader)","Accept":"text/html,application/xhtml+xml"},signal:AbortSignal.timeout(15000),redirect:"follow"});
 if(response.status===429)throw new Error("Website ने rate limit लगाया है; कुछ देर बाद दोबारा कोशिश करें।");
 if(!response.ok)throw new Error("Website unavailable (HTTP "+response.status+").");
 const type=response.headers.get("content-type")||"";if(!type.includes("text/html")&&!type.includes("application/xhtml+xml"))throw new Error("यह HTML webpage नहीं है।");
 const html=await response.text();if(html.length>3000000)throw new Error("Webpage 3 MB से बड़ा है; import रोक दिया गया।");
 return html;
}
async function importWebsiteSource(source) {
 const first=new URL(source.url),host=first.hostname;
 const queue=[first.href],visited=new Set(),saved=settings.__global.savedPhotoCaptions||(settings.__global.savedPhotoCaptions={shayari:[],jokes:[]});
 saved[source.category]||=[];
 const seen=new Set(source.seenIds||[]),contentSeen=new Set(saved[source.category].map(x=>String(x).replace(/\s+/g," ").trim().toLowerCase()));
 let added=0,matched=0,pagesRead=0;
 const maxPages=100;
 while(queue.length&&pagesRead<maxPages){
  const pageUrl=queue.shift();if(visited.has(pageUrl))continue;visited.add(pageUrl);
  let html;try{html=await fetchPublicHtml(pageUrl);}catch(error){if(pagesRead===0)throw error;source.lastError=String(error.message||"Page read failed").slice(0,180);continue;}
  pagesRead++;source.pagesRead=pagesRead;source.status="reading";source.lastError="";
  const matches=[...html.matchAll(/<(p|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi)];
  const candidates=matches.map(m=>decodeWebHtml(m[2])).filter(t=>isRealContentText(t,source.category));
  matched+=candidates.length;
  for(const content of candidates){
   const key=content.replace(/\s+/g," ").trim().toLowerCase();
   const id=crypto.createHash("sha256").update(source.category+"|"+key).digest("hex");
   if(seen.has(id)||contentSeen.has(key))continue;
   seen.add(id);saved[source.category].push(content);contentSeen.add(key);added++;
  }
  for(const next of extractPaginationUrls(html,pageUrl,host)){if(!visited.has(next)&&!queue.includes(next)&&visited.size+queue.length<maxPages)queue.push(next);}
  source.pagesQueued=queue.length;source.pagesVisited=pagesRead;source.currentPage=pageUrl;saveSettings();
 }
 source.seenIds=[...seen].slice(-10000);source.totalImported=(Number(source.totalImported)||0)+added;source.pagesRead=pagesRead;source.pagesQueued=queue.length;source.currentPage="";source.lastChecked=new Date().toISOString();source.status=queue.length?"partial":"active";
 if(queue.length)source.lastError="100 पेज की सीमा तक पढ़े; अगली बार आगे के पेज जाँचे जा सकते हैं।";
 else if(!matched)source.lastError=source.category==="shayari"?"पढ़े गए पेजों पर शायरी नहीं मिली।":"पढ़े गए पेजों पर जोक्स नहीं मिले।";
 else source.lastError="";
 const state=getImportSettings();state.totalImported=(Number(state.totalImported)||0)+added;saveSettings();
 return {added,checked:matched,pagesRead,remaining:queue.length};
}
let webImportTimer=null,webImportBusy=false;
async function runWebsiteImport(){const state=getImportSettings();if(webImportBusy)return {skipped:true};webImportBusy=true;let added=0;try{for(const source of state.sources){try{const result=await importWebsiteSource(source);added+=result.added;}catch(error){source.status="error";source.lastError=String(error.message||"Import failed").slice(0,240);source.lastChecked=new Date().toISOString();saveSettings();}}return {added,snapshot:getImportSnapshot()};}finally{webImportBusy=false;}}
function startWebsiteImport(){const state=getImportSettings();if(!state.sources.length)throw new Error("पहले Chrome से website link जोड़ें।");state.running=true;saveSettings();if(webImportTimer)clearInterval(webImportTimer);runWebsiteImport().catch(error=>console.error("[Website Import]",error.message));webImportTimer=setInterval(()=>{if(getImportSettings().running)runWebsiteImport().catch(error=>console.error("[Website Import]",error.message));},15*60*1000);return getImportSnapshot();}
function clearWebsiteImportHistory(){const state=getImportSettings();for(const source of state.sources){source.seenIds=[];source.totalImported=0;source.lastError="";source.status="waiting";}state.totalImported=0;saveSettings();return getImportSnapshot();}
function stopWebsiteImport(){const state=getImportSettings();state.running=false;saveSettings();if(webImportTimer){clearInterval(webImportTimer);webImportTimer=null;}return getImportSnapshot();}

function updatePhotoCaptionEnabled(value) { if (typeof value !== "boolean") throw new Error("Invalid photo caption setting"); settings.__global ??= {}; settings.__global.photoCaption ??= {}; settings.__global.photoCaption.enabled = value; saveSettings(); }
function updatePhotoPostingGap(value) { const seconds = Number(value); if (![3, 6, 9, 12].includes(seconds)) throw new Error("Posting gap must be 3, 6, 9, or 12 seconds"); settings.__global ??= {}; settings.__global.photoCaption ??= {}; settings.__global.photoCaption.postingGapSeconds = seconds; saveSettings(); return seconds; }
function updatePhotoTargetGroups(ids) {
  if (!Array.isArray(ids) || ids.length > 200 || ids.some(id => typeof id !== "string" || !id.endsWith("@g.us"))) throw new Error("Invalid group selection");
  settings.__global ??= {};
  settings.__global.photoTargetGroupIds = [...new Set(ids)];
  saveSettings();
}
function getThankYouSettings() { settings.__global ??= {}; const c=settings.__global.thankYouAutoReply||{}; return {enabled:!!c.enabled,groupIds:Array.isArray(c.groupIds)?c.groupIds:[]}; }
function getShayariReplySettings() { settings.__global ??= {}; const c=settings.__global.shayariAutoReply||{}; return { enabled:c.enabled===true, groupIds:Array.isArray(c.groupIds)?c.groupIds:[], commentCount:Array.isArray(settings.__global.shayariAutoComments)?settings.__global.shayariAutoComments.length:0 }; }
function updateShayariReplySettings(enabled,groupIds) { if(typeof enabled!=="boolean"||!Array.isArray(groupIds)||groupIds.length>200||groupIds.some(id=>typeof id!=="string"||!id.endsWith("@g.us"))) throw new Error("Invalid Shayari Reply settings"); settings.__global ??= {}; settings.__global.shayariAutoReply ??= {}; settings.__global.shayariAutoReply.enabled=enabled; settings.__global.shayariAutoReply.groupIds=[...new Set(groupIds)]; saveSettings(); }
function updateThankYouSettings(enabled,groupIds) {
  if(typeof enabled!=="boolean"||!Array.isArray(groupIds)||groupIds.length>200||groupIds.some(id=>typeof id!=="string"||!id.endsWith("@g.us"))) throw new Error("Invalid Thank You settings");
  settings.__global??={}; settings.__global.thankYouAutoReply={enabled,groupIds:[...new Set(groupIds)]}; saveSettings();
}
function getStickerSettings() {
  settings.__global ??= {};
  const c=settings.__global.stickerAutomation||{};
  const library=Array.isArray(settings.__global.stickerLibrary)?settings.__global.stickerLibrary:[];
  return {collectionGroupIds:Array.isArray(c.collectionGroupIds)?c.collectionGroupIds:[],replyEnabled:c.replyEnabled===true,replyGroupIds:Array.isArray(c.replyGroupIds)?c.replyGroupIds:[],soundStickerGroupIds:Array.isArray(c.soundStickerGroupIds)?c.soundStickerGroupIds:[],libraryCount:library.length};
}
function updateStickerSettings(section,enabled,groupIds) {
  if(!["collection","reply","sound"].includes(section)||typeof enabled!=="boolean"||!Array.isArray(groupIds)||groupIds.length>200||groupIds.some(id=>typeof id!=="string"||!id.endsWith("@g.us")))throw new Error("Invalid sticker settings");
  settings.__global ??= {};const c=settings.__global.stickerAutomation||{};
  if(section==="collection")c.collectionGroupIds=[...new Set(groupIds)];
  else if(section==="sound")c.soundStickerGroupIds=[...new Set(groupIds)];
  else {c.replyEnabled=enabled;c.replyGroupIds=[...new Set(groupIds)];}
  settings.__global.stickerAutomation=c;saveSettings();
}
function getSharedShayariLibrary() {
  settings.__global ??= {};
  settings.__global.savedPhotoCaptions ??= { shayari: [], jokes: [] };
  settings.__global.usedSavedPhotoCaptions ??= { shayari: [], jokes: [] };
  const pending = Array.isArray(settings.__global.savedPhotoCaptions.shayari) ? settings.__global.savedPhotoCaptions.shayari : [];
  const used = Array.isArray(settings.__global.usedSavedPhotoCaptions.shayari) ? settings.__global.usedSavedPhotoCaptions.shayari : [];
  const ownerKey = jidNormalizedUser(activeSocket?.user?.id || "");
  const format = settings.__global.shayariFormatByOwner?.[ownerKey] || "italic";
  return { pending: pending.map((text, index) => ({ id: index, text })), usedCount: used.length, format, watermark: getWatermarkText() };
}
function consumeSharedShayari(text, source = "shayari-maker") {
  if (typeof text !== "string" || !text.trim()) throw new Error("शायरी चुनें।");
  settings.__global ??= {};
  settings.__global.savedPhotoCaptions ??= { shayari: [], jokes: [] };
  settings.__global.usedSavedPhotoCaptions ??= { shayari: [], jokes: [] };
  const pending = settings.__global.savedPhotoCaptions.shayari;
  const index = Array.isArray(pending) ? pending.indexOf(text) : -1;
  if (index < 0) throw new Error("यह शायरी पहले ही इस्तेमाल हो चुकी है या लाइब्रेरी में उपलब्ध नहीं है।");
  const [consumed] = pending.splice(index, 1);
  settings.__global.usedSavedPhotoCaptions.shayari ||= [];
  settings.__global.usedSavedPhotoCaptions.shayari.push({ text: consumed, usedAt: Date.now(), source });
  saveSettings();
  return { text: consumed, remaining: pending.length, usedCount: settings.__global.usedSavedPhotoCaptions.shayari.length };
}
function clearSavedShayari() {
  settings.__global ??= {};
  settings.__global.savedPhotoCaptions ??= { shayari: [], jokes: [] };
  settings.__global.usedSavedPhotoCaptions ??= { shayari: [], jokes: [] };
  const removed = settings.__global.savedPhotoCaptions.shayari.length;
  settings.__global.savedPhotoCaptions.shayari = [];
  // Used History is retained when pending Shayari is cleared.
  saveSettings();
  return removed;
}
async function importDashboardShayari(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) throw new Error("पहले Shayari paste करें।");
  if (rawText.length > 7000) throw new Error("एक बार में अधिकतम 7000 characters import करें।");
  const parsed = parseNumberedShayariBlocks(rawText);
  let entries = parsed.entries;
  if (!parsed.found) {
    const blocks = [];
    let current = [];
    const isDivider = line => {
      const plain = line.trim().replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "").replace(/\s/g, "");
      return plain.length >= 3 && /^[.\-_=·•━─═]+$/u.test(plain);
    };
    const flush = () => {
      const text = current.join("\n").trim();
      if (text) blocks.push({ number: null, text });
      current = [];
    };
    for (const line of rawText.replace(/\r/g, "").split("\n")) {
      if (!line.trim() || isDivider(line)) flush();
      else current.push(line.trim());
    }
    flush();
    entries = blocks;
  }
  if (!entries.length) throw new Error("कोई Shayari पहचान में नहीं आई। हर Shayari को SHAYARI 01 जैसी numbered heading से अलग करें।");
  const numbered = entries.map(x => x.number).filter(Number.isInteger);
  const numberCounts = new Map();
  for (const n of numbered) numberCounts.set(n, (numberCounts.get(n) || 0) + 1);
  const uniqueNumbers = [...numberCounts.keys()].sort((a,b)=>a-b);
  const missingNumbers = [];
  if (uniqueNumbers.length) for (let n=uniqueNumbers[0]; n<=uniqueNumbers[uniqueNumbers.length-1]; n++) if (!numberCounts.has(n)) missingNumbers.push(n);
  const duplicateNumbers = [...numberCounts.entries()].filter(([,count])=>count>1).map(([n])=>n);
  const seriesText = uniqueNumbers.length ? "सीरीज़: " + uniqueNumbers[0] + " से " + uniqueNumbers[uniqueNumbers.length-1] : "सीरीज़: नंबर नहीं मिले";
  const missingText = missingNumbers.length ? missingNumbers.join(", ") : "कोई नहीं";
  const duplicateText = duplicateNumbers.length ? duplicateNumbers.join(", ") : "कोई नहीं";
  settings.__global ??= {};
  settings.__global.savedPhotoCaptions ??= { shayari: [], jokes: [] };
  settings.__global.dashboardImportedShayari ??= [];
  const list = settings.__global.savedPhotoCaptions.shayari;
  const dashboardImports = settings.__global.dashboardImportedShayari;
  const normalize = value => String(value).toLocaleLowerCase("hi").replace(/[\p{P}\p{S}\s]+/gu, "");
  const hasEmoji = value => /[\p{Extended_Pictographic}\uFE0F]/u.test(value);
  const known = new Map(list.map((value,index)=>[normalize(value),index]));
  let added = 0, duplicates = 0, emojiUpdated = 0;
  for (const entry of entries) {
    const item = entry.text.trim(), key = normalize(item);
    if (!key) continue;
    if (known.has(key)) {
      duplicates++;
      const index = known.get(key);
      if (hasEmoji(item) && !hasEmoji(list[index])) { list[index] = item; emojiUpdated++; }
      continue;
    }
    list.push(item);
    dashboardImports.push(item);
    known.set(key,list.length-1);
    added++;
  }
  saveSettings();
  const result = { recognized:entries.length, numberedHeadings:numbered.length, series:seriesText, missingNumbers:missingText, duplicateNumbers:duplicateText, added, emojiUpdated, duplicates, total:list.length };
  try {
    const socket = activeSocket;
    const ownerJid = socket?.user?.id ? jidNormalizedUser(socket.user.id) : "";
    if (socket && ownerJid) {
      await socket.sendMessage(ownerJid, { text:
        "✅ SHAYARI इम्पोर्ट पूरा।\n" +
        "पहचानी गई रचनाएँ: " + result.recognized.toString().padStart(3,"0") + "\n" +
        "नंबर वाली हेडिंग: " + result.numberedHeadings.toString().padStart(3,"0") + "\n" +
        result.series + "\n" +
        "छूटे नंबर: " + result.missingNumbers + "\n" +
        "दोहराए नंबर: " + result.duplicateNumbers + "\n" +
        "नई जोड़ी गईं: " + result.added.toString().padStart(3,"0") + "\n" +
        "इमोजी सहित अपडेट हुईं: " + result.emojiUpdated + "\n" +
        "डुप्लीकेट रचनाएँ: " + result.duplicates + "\n" +
        "कुल सेव: " + result.total.toString().padStart(3,"0")
      });
    }
  } catch (error) { console.error("[Dashboard Shayari Import] Self-chat report failed:", error.message); }
  return result;
}
function clearDashboardImportedShayari() {
  settings.__global ??= {};
  const tracked = settings.__global.dashboardImportedShayari;
  if (!Array.isArray(tracked) || !tracked.length) return 0;
  const list = settings.__global.savedPhotoCaptions?.shayari || [];
  const counts = new Map();
  for (const item of tracked) counts.set(item, (counts.get(item) || 0) + 1);
  const kept = list.filter(item => {
    const count = counts.get(item) || 0;
    if (count > 0) { counts.set(item, count - 1); return false; }
    return true;
  });
  const removed = list.length - kept.length;
  settings.__global.savedPhotoCaptions.shayari = kept;
  const used = settings.__global.usedSavedPhotoCaptions?.shayari;
  if (Array.isArray(used)) settings.__global.usedSavedPhotoCaptions.shayari = used.filter(item => !tracked.includes(item));
  settings.__global.dashboardImportedShayari = [];
  saveSettings();
  return removed;
}
function importDashboardPhoto(data) {
  if (!data || typeof data.base64 !== "string" || data.base64.length > 14 * 1024 * 1024) throw new Error("एक फोटो 10 MB से छोटी होनी चाहिए।");
  const mime = String(data.mime || "").toLowerCase();
  const ext = mime === "image/png" ? ".png" : mime === "image/webp" ? ".webp" : mime === "image/jpeg" ? ".jpg" : "";
  if (!ext) throw new Error("केवल JPG, PNG और WEBP फोटो मान्य हैं।");
  const buffer = Buffer.from(data.base64, "base64");
  if (!buffer.length || buffer.length > 10 * 1024 * 1024) throw new Error("एक फोटो 10 MB से छोटी होनी चाहिए।");
  settings.__global ??= {};
  settings.__global.shayariPhotoPools ??= {};
  const ownerKey = jidNormalizedUser(activeSocket?.user?.id || "");
  if (!ownerKey) throw new Error("पहले WhatsApp bot connect करें।");
  const pool = settings.__global.shayariPhotoPools[ownerKey] ||= [];
  fs.mkdirSync("./shayari_photos", { recursive: true });
  const filename = "imported_" + Date.now() + "_" + crypto.randomBytes(5).toString("hex") + ext;
  fs.writeFileSync(path.join("./shayari_photos", filename), buffer, { flag: "wx" });
  pool.push(filename);
  settings.__global.dashboardImportedPhotos ??= [];
  settings.__global.dashboardImportedPhotos.push(filename);
  saveSettings();
  return { imported: 1, totalImported: settings.__global.dashboardImportedPhotos.length, photoQueueCount: Object.values(settings.__global.shayariPhotoPools).reduce((n, list) => n + (Array.isArray(list) ? list.length : 0), 0) };
}
function clearImportedDashboardPhotos() {
  settings.__global ??= {};
  const imported = new Set(Array.isArray(settings.__global.dashboardImportedPhotos) ? settings.__global.dashboardImportedPhotos : []);
  let removed = 0;
  for (const [owner, files] of Object.entries(settings.__global.shayariPhotoPools || {})) {
    if (!Array.isArray(files)) continue;
    settings.__global.shayariPhotoPools[owner] = files.filter(filename => {
      if (!imported.has(filename)) return true;
      if (typeof filename === "string" && path.basename(filename) === filename) {
        try { fs.unlinkSync(path.join("./shayari_photos", filename)); } catch {}
      }
      removed++;
      return false;
    });
  }
  settings.__global.dashboardImportedPhotos = [];
  saveSettings();
  return { removed, totalImported: 0 };
}
function clearQueuedPhotos() {
  settings.__global ??= {};
  settings.__global.shayariPhotoPools ??= {};
  let removed = 0;
  for (const [owner, files] of Object.entries(settings.__global.shayariPhotoPools)) {
    if (!Array.isArray(files)) continue;
    for (const filename of files) {
      if (typeof filename !== "string" || path.basename(filename) !== filename) continue;
      const filePath = path.join("./shayari_reply_photos", filename);
      try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (error) { console.error("Could not remove queued photo:", error.message); }
      removed++;
    }
    settings.__global.shayariPhotoPools[owner] = [];
  }
  saveSettings();
  return removed;
}
function updateMediaAccess(key, value) {
  if (!["publicEnabled", "ownerEnabled"].includes(key) || typeof value !== "boolean") throw new Error("Invalid media access setting");
  const access = getMediaAccess();
  access[key] = value;
  saveSettings();
}
let cachedGroups = null;
let cachedGroupsAt = 0;
let groupsFetchInFlight = null;
const GROUPS_CACHE_TTL_MS = 15 * 1000;

async function getGroups({ forceRefresh = false } = {}) {
  if (!activeSocket || connectionStatus !== "connected") return cachedGroups || [];
  const cacheFresh = cachedGroups && Date.now() - cachedGroupsAt < GROUPS_CACHE_TTL_MS;
  if (!forceRefresh && cacheFresh) return cachedGroups;
  if (groupsFetchInFlight) return groupsFetchInFlight;

  groupsFetchInFlight = (async () => {
    let groups;
    try {
      groups = await activeSocket.groupFetchAllParticipating();
    } catch (error) {
      // WhatsApp may temporarily rate-limit group metadata. Keep previously
      // known groups visible, but exclude groups where the bot was removed/left.
      const tracking = getGroupPostTrackingStore() || {};
      const knownGroups = Object.keys(settings || {})
        .filter(id => id.endsWith("@g.us"))
        .filter(id => !["LEFT", "REMOVE"].includes(String(tracking[id]?.departureStatus || "").toUpperCase()))
        .map(id => ({
          id,
          name: settings[id]?.name || tracking[id]?.name || id,
          antilink: !!settings[id]?.antilink,
          welcome: !!settings[id]?.welcome,
          welcomeMessage: settings[id]?.welcomeMessage || "",
          canManageMembers: !!settings[id]?.canManageMembers,
          stale: true
        }));
      if (knownGroups.length) {
        cachedGroups = knownGroups;
        cachedGroupsAt = Date.now();
        console.warn("[Groups] WhatsApp group fetch rate-limited; showing saved known groups:", knownGroups.length);
        return cachedGroups;
      }
      throw error;
    }
    for (const [id, group] of Object.entries(groups)) {
      settings[id] ??= { antilink: false, welcome: false };
      settings[id].name = group.subject || settings[id].name || id;
      settings[id].canManageMembers = isOwnGroupAdmin(group);
      ensureGroupPostTracking(id, group.subject || settings[id].name || id);
    }
    saveSettings();
    cachedGroups = Object.entries(groups).map(([id, group]) => ({
      id,
      name: group.subject || settings[id]?.name || id,
      antilink: !!settings[id]?.antilink,
      welcome: !!settings[id]?.welcome,
      welcomeMessage: settings[id]?.welcomeMessage || "",
      canManageMembers: !!settings[id]?.canManageMembers
    }));
    cachedGroupsAt = Date.now();
    return cachedGroups;
  })();

  try {
    return await groupsFetchInFlight;
  } finally {
    groupsFetchInFlight = null;
  }
}
let activeSocket;
function getGroupPostTrackingStore() {
  settings.__global ??= {};
  settings.__global.groupPostStats ??= {};
  return settings.__global.groupPostStats;
}
function getIndiaDateKey(timestamp = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}
function ensureGroupPostTracking(groupId, name) {
  if (typeof groupId !== "string" || !groupId.endsWith("@g.us")) return null;
  const store = getGroupPostTrackingStore();
  if (!store[groupId] || typeof store[groupId] !== "object") {
    const now = Date.now();
    store[groupId] = { count: 0, dailyCounts: {}, joinedAt: now, trackingSince: now, seenIds: [] };
  }
  const entry = store[groupId];
  entry.count = Math.max(0, Number(entry.count) || 0);
  entry.dailyCounts = entry.dailyCounts && typeof entry.dailyCounts === "object" ? entry.dailyCounts : {};
  entry.seenIds = Array.isArray(entry.seenIds) ? entry.seenIds : [];
  if (name) entry.name = String(name).slice(0, 200);
  return entry;
}
function recordOwnGroupPost(message, groupId) {
  if (!message?.key?.fromMe || !message?.key?.id || !groupId?.endsWith("@g.us")) return false;
  const entry = ensureGroupPostTracking(groupId, settings[groupId]?.name || groupId);
  if (!entry || entry.seenIds.includes(message.key.id)) return false;
  const postedAt = Number(message.messageTimestamp) ? Number(message.messageTimestamp) * 1000 : Date.now();
  const dayKey = getIndiaDateKey(postedAt);
  entry.count += 1;
  entry.dailyCounts[dayKey] = Math.max(0, Number(entry.dailyCounts[dayKey]) || 0) + 1;
  entry.lastPostAt = postedAt;
  entry.seenIds.push(message.key.id);
  if (entry.seenIds.length > 10000) entry.seenIds.splice(0, entry.seenIds.length - 8000);
  const cutoffKey = getIndiaDateKey(Date.now() - 60 * 86400000);
  for (const key of Object.keys(entry.dailyCounts)) if (key < cutoffKey) delete entry.dailyCounts[key];
  saveSettings();
  return true;
}
function getGroupPostStats(activeGroupIds = null) {
  const store = getGroupPostTrackingStore();
  const today = getIndiaDateKey();
  let changed = false;
  for (const [id, entry] of Object.entries(store)) {
    if (entry?.departureDate && entry.departureDate < today) { delete store[id]; changed = true; }
  }
  if (changed) saveSettings();
  const activeSet = activeGroupIds ? new Set(activeGroupIds) : null;
  const groups = Object.entries(store).filter(([id, entry]) => id.endsWith("@g.us") && entry && typeof entry === "object" && !entry.departureStatus && (!activeSet || activeSet.has(id))).map(([id, entry]) => ({
    id, name: entry.name || settings[id]?.name || id,
    count: Math.max(0, Number(entry.count) || 0),
    todayCount: Math.max(0, Number(entry.dailyCounts?.[today]) || 0), today,
    joinedAt: Number(entry.joinedAt) || null, trackingSince: Number(entry.trackingSince) || null, lastPostAt: Number(entry.lastPostAt) || null
  })).sort((a,b)=>b.todayCount-a.todayCount||a.name.localeCompare(b.name));
  const departed = Object.entries(store).filter(([id, entry]) => id.endsWith("@g.us") && entry?.departureStatus && entry.departureDate === today).map(([id, entry]) => ({
    id, name: entry.name || settings[id]?.name || id, status: entry.departureStatus, date: entry.departureDate
  }));
  return { groups, departed };
}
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
async function getParticipantActivityAliases(...ids) {
  const aliases = new Set(ids.filter(Boolean).map(id => jidNormalizedUser(id)));
  for (const id of [...aliases]) {
    if (!id.endsWith("@lid")) continue;
    try {
      const phoneJid = await activeSocket?.signalRepository?.lidMapping?.getPNForLID?.(id);
      if (phoneJid) aliases.add(jidNormalizedUser(phoneJid));
    } catch (error) {
      console.error("Could not resolve member activity alias:", error.message);
    }
  }
  return [...aliases];
}
async function getZeroPostMembers(groupId) {
  if (!activeSocket || connectionStatus !== "connected") throw new Error("Bot is not connected");
  if (typeof groupId !== "string" || !groupId.endsWith("@g.us")) throw new Error("Select a valid group");
  const metadata = await activeSocket.groupMetadata(groupId);
  if (!isOwnGroupAdmin(metadata)) throw new Error("यह विकल्प केवल उन्हीं ग्रुप में उपलब्ध है जहाँ आपका अकाउंट एडमिन है।");
  const activity = settings[groupId]?.activity || {};
  const ownIds = await getParticipantActivityAliases(activeSocket.user?.id, activeSocket.user?.jid);
  const checkedMembers = await Promise.all(metadata.participants.map(async p => ({
    participant: p,
    aliases: await getParticipantActivityAliases(p.phoneNumber, p.id, p.jid)
  })));
  return checkedMembers.filter(({ aliases }) => !aliases.some(id => Number(activity[id] || 0) > 0)).map(({ participant: p, aliases }) => {
    // Use WhatsApp's canonical participant JID for actions; phoneNumber is display-only.
    const id = p.id || p.jid || p.phoneNumber;
    const label = p.phoneNumber || p.id || p.jid || "Member";
    return { id, label, isAdmin: isAdmin(p), canRemove: !isAdmin(p) && !aliases.some(alias => ownIds.includes(alias)) };
  }).filter(m => m.id);
}
async function removeZeroPostMembers(groupId, memberIds) {
  if (!activeSocket || connectionStatus !== "connected") throw new Error("Bot is not connected");
  if (typeof groupId !== "string" || !groupId.endsWith("@g.us")) throw new Error("Select a valid group");
  if (!Array.isArray(memberIds) || memberIds.length < 1 || memberIds.length > 10) throw new Error("Select 1 to 10 members");
  const metadata = await activeSocket.groupMetadata(groupId);
  if (!isOwnGroupAdmin(metadata)) throw new Error("बॉट अकाउंट इस ग्रुप का एडमिन नहीं है।");
  const zero = await getZeroPostMembers(groupId);
  const selected = memberIds.map(id => zero.find(m => m.id === id && m.canRemove));
  if (selected.some(m => !m)) throw new Error("चुने गए सदस्यों की पहचान बदल गई है या वे हटाने योग्य नहीं हैं। 0 POST सूची फिर से लोड करें।");
  const targets = selected.map(m => m.id);
  const results = await activeSocket.groupParticipantsUpdate(groupId, targets, "remove");
  const failed = (Array.isArray(results) ? results : []).filter(r => Number(r.status) !== 200);
  if (failed.length) {
    const details = failed.map(r => (r.jid || r.content?.attrs?.jid || "member") + ": status " + (r.status || "unknown")).join(", ");
    throw new Error("WhatsApp ने कुछ सदस्यों को नहीं हटाया: " + details);
  }
  return { count: Array.isArray(results) ? results.filter(r => Number(r.status) === 200).length : targets.length, results };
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
  if (typeof groupId !== "string" || !groupId.endsWith("@g.us")) throw new Error("Select a valid group");
  if (!Array.isArray(memberIds) || memberIds.length < 1 || memberIds.length > 10) throw new Error("Select 1 to 10 members");
  const metadata = await activeSocket.groupMetadata(groupId);
  if (!isOwnGroupAdmin(metadata)) throw new Error("बॉट अकाउंट इस ग्रुप का एडमिन नहीं है।");
  const zero = await getZeroPostMembers(groupId);
  const selected = memberIds.map(id => zero.find(m => m.id === id));
  if (selected.some(m => !m)) throw new Error("चुने गए सदस्यों की पहचान बदल गई है। 0 POST सूची फिर से लोड करें।");
  const mentions = await Promise.all(selected.map(async m => {
    let id = jidNormalizedUser(m.id);
    if (id.endsWith("@lid")) {
      try {
        const phoneJid = await activeSocket.signalRepository?.lidMapping?.getPNForLID?.(id);
        if (phoneJid) id = jidNormalizedUser(phoneJid);
      } catch (error) {
        console.error("[0 POST] Could not resolve mention phone JID:", error.message);
      }
    }
    return id;
  }));
  const tags = mentions.map(id => "@" + id.split("@")[0].split(":")[0]);
  const text = "📣 0 POST MEMBER NOTICE\n\n" + tags.join(" ") + "\n\n" + getWarningText("zero", templateKey) + "\n\n— PRADEEP KMT BOT";
  try {
    const sent = await activeSocket.sendMessage(groupId, { text, mentions });
    if (!sent?.key?.id) throw new Error("WhatsApp ने message ID वापस नहीं दिया।");
    return { count: selected.length, messageId: sent.key.id };
  } catch (error) {
    console.error("[0 POST] Warning send failed:", error);
    throw new Error("Warning नहीं भेजी गई: " + (error.message || "WhatsApp send failed"));
  }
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
  return (m?.listResponseMessage?.singleSelectReply?.selectedRowId ||
    m?.conversation || m?.extendedTextMessage?.text ||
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
  const credsPath = path.join(AUTH_DIR, "creds.json");
  const authExists = fs.existsSync(credsPath);
  if (authExists) {
    try {
      const savedCreds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
      if (savedCreds.registered === true) {
        console.log("Saved WhatsApp session found. Reusing it; no pairing code needed.");
        return "";
      }
      console.log("Saved pairing session found but it is not registered yet.");
    } catch (error) {
      console.error("Could not read saved WhatsApp credentials:", error.message);
    }
    const answer = (await rl.question(
      "Type 1 to continue with the saved session, or 2 to switch number: "
    )).trim();
    if (answer === "2") {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      console.log("Local session cleared. If needed, unlink the old device from WhatsApp > Linked devices.");
    }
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
  // Send all bot status notices to the owner's actual WhatsApp self-chat.
  // Try normalized phone JID, LID, and the current self-chat route in order.
  async function sendOwnerNotice(text, fallbackJid = null, label = "notice") {
    const candidates = [sock.user?.id, sock.user?.lid, fallbackJid]
      .filter(Boolean).map(id => jidNormalizedUser(id));
    const targets = [...new Set(candidates)];
    let lastError = null;
    for (const target of targets) {
      try {
        const result = await sock.sendMessage(target, { text });
        console.log("[Owner Notice] Delivered:", label, "to", target, "messageId:", result?.key?.id || "accepted");
        return result;
      } catch (error) {
        lastError = error;
        console.error("[Owner Notice] Failed for", target, label + ":", error?.message || error);
      }
    }
    throw lastError || new Error("No valid owner self-chat JID is available.");
  }
  sock.ev.on("creds.update", saveCreds);
  const shortShayariComments = ["वाह! ❤️","लाजवाब! ✨","खूबसूरत! 🌹","शानदार! 🔥","कमाल! 💯","बेमिसाल! 🦋","उम्दा! ❤️","अद्भुत! 🌸","प्यारा! 🥰","नायाब! 💫","मनमोहक! 🌷","बेहतरीन! 👌","दिलकश! ❤️","मोहक! 🌺","अनमोल! 💎","सुकून! 🤍","भावपूर्ण! 🥹","सुंदर! 🌼","अविस्मरणीय! ✨","प्रशंसनीय! 👏","जादुई! 🪄","निराला! 🦚","प्रभावशाली! 🔥","उत्कृष्ट! ❤️","मनभावन! 🌹","Beautiful! ❤️","Amazing! ✨","Lovely! 🌸","Perfect! 💯","Gorgeous! 🦋","Stunning! 🌹","Brilliant! 🔥","Wonderful! 💫","Magical! 🪄","Fantastic! ❤️","Awesome! 😍","Precious! 💎","Elegant! 🌷","Mesmerizing! ✨","Impressive! 👌","Superb! 🔥","Charming! 🥰","Flawless! 💖","Heartfelt! 🤍","Phenomenal! 🌟","Priceless! 💎","Graceful! 🌺","Exceptional! 💯","Speechless! 🥹","Fabulous! ❤️"];
  settings.__global ||= {};
  if (!Array.isArray(settings.__global.shayariAutoComments)) {
    settings.__global.shayariAutoComments = shortShayariComments.slice();
    saveSettings();
  }
  function getShayariAutoComments() {
    const comments = settings.__global?.shayariAutoComments;
    return Array.isArray(comments) ? comments.filter(line => typeof line === "string" && line.trim()) : [];
  }
  function addShayariAutoComments(rawText) {
    const incoming = String(rawText || "").replace(/\r/g, "").split("\n").map(line => line.trim()).filter(Boolean);
    if (!incoming.length) return { added: 0, duplicates: 0, total: getShayariAutoComments().length };
    const saved = getShayariAutoComments().slice();
    const known = new Set(saved.map(line => line.toLocaleLowerCase()));
    let added = 0, duplicates = 0;
    for (const line of incoming) {
      if (line.length > 220) throw new Error("हर कमेंट 220 अक्षरों से छोटा रखें।");
      const key = line.toLocaleLowerCase();
      if (known.has(key)) { duplicates++; continue; }
      if (saved.length >= 5000) throw new Error("कमेंट सीमा 5000 है।");
      known.add(key); saved.push(line); added++;
    }
    settings.__global.shayariAutoComments = saved;
    saveSettings();
    return { added, duplicates, total: saved.length };
  }
  function clearShayariAutoComments() {
    const count = getShayariAutoComments().length;
    settings.__global ||= {};
    settings.__global.shayariAutoComments = [];
    settings.__global.shayariReplyHistory = {};
    saveSettings();
    return count;
  }
  const shayariThemeWords = {
    love: "प्यार मोहब्बत इश्क़ इश्क ishq love दिल दिलबर चाहत चahat सनम साजन जान जुदाई मिलन वफा वफ़ा बेवफा इंतजार इंतज़ार यादें याद ख्वाब ख़्वाब धड़कन रिश्ता अपना yours beloved heart romance forever",
    sad: "दर्द गम ग़म उदासी तन्हाई अकेला अकेली आंसू आँसू रोना बिछड़ना जुदाई खामोशी ख़ामोशी टूटना यादें याद बीता अतीत इंतजार इंतज़ार bewafa alone lonely tears pain broken sorrow missing silence memories loss",
    friendship: "दोस्ती दोस्त यारी यार मित्र साथी दोस्ती दोस्ताना दोस्ती दोस्त friends friendship buddy together साथी याराना",
    motivation: "हौसला मेहनत मंजिल मंज़िल सपने सपना उम्मीद कोशिश जीत हार सफलता जिंदगी ज़िंदगी आगे बढ़ना खुद भरोसा रास्ता सफर संघर्ष मेहनत strength dream success courage believe journey rise",
    nature: "कुदरत प्रकृति मौसम बारिश बरसात हवा आसमान चांद चाँद सूरज सितारे फूल पेड़ नदी पहाड़ शाम सुबह रात बादल धरती nature rain sky moon stars flower breeze sunshine"
  };
  function unwrapCaptionMessage(message) {
    let m=message;
    for(let i=0;i<6;i++){
      if(m?.ephemeralMessage?.message){m=m.ephemeralMessage.message;continue;}
      if(m?.viewOnceMessage?.message){m=m.viewOnceMessage.message;continue;}
      if(m?.viewOnceMessageV2?.message){m=m.viewOnceMessageV2.message;continue;}
      break;
    }
    const media=m?.imageMessage||m?.videoMessage;
    return media ? String(media.caption||"").trim() : "";
  }
  function classifyShayariCaption(caption) {
    const clean=String(caption||"").replace(/https?:\/\/\S+/gi," ").replace(/@\S+/g," ").trim();
    const words=clean.toLowerCase().match(/[\p{L}\p{M}]+/gu)||[];
    if(clean.length<18||clean.length>1200||words.length<5)return null;
    const devanagari=/[\u0900-\u097F]/.test(clean);
    const romanWords=words.filter(w=>romanHindiSignals.has(w)).length;
    const englishWords=words.filter(w=>/^[a-z]+$/i.test(w)).length;
    const hasRomanHindi=romanWords>=2;
    const hasEnglish=englishWords>=5;
    const lang=devanagari?"hi":hasRomanHindi&&hasEnglish?"mix":hasRomanHindi?"mix":hasEnglish?"en":null;
    if(!lang)return null;
    const lines=clean.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
    const poeticShape=lines.length>=2 || /[।!?…]/.test(clean);
    if(!poeticShape && words.length<9)return null;
    const normalized=clean.toLowerCase();
    let theme="general",best=0;
    for(const [name,raw] of Object.entries(shayariThemeWords)){
      const count=raw.split(/\s+/).filter(word=>word.length>1&&normalized.includes(word)).length;
      if(count>best){best=count;theme=name;}
    }
    return {lang,theme,text:clean};
  }
  function classifyStickerTimeCategory(ocrText) {
    const normalized=String(ocrText||"").toLowerCase().replace(/[^a-z\u0900-\u097f]/g,"");
    if(/goodmorning|morning|शुभप्रभात|सुप्रभात/.test(normalized))return "morning";
    if(/goodafternoon|afternoon|शुभदोपहर|नमस्कार/.test(normalized))return "afternoon";
    if(/goodevening|evening|शुभसंध्या/.test(normalized))return "evening";
    if(/goodnight|night|शुभरात्रि|शुभरात्री/.test(normalized))return "night";
    // Only positively recognized non-time reactions may be used at any hour.
    if(/wow|nice|super|great|वाह|शानदार|बेहतरीन|अच्छा|अच्छी|सहीकहा|lovely|excellent/.test(normalized))return "general";
    return "unknown";
  }
  async function saveStickerToLibrary(msg,source) {
    try {
      const wrapped=unwrapStickerPayload(msg.message);
      const media=wrapped?.stickerMessage;
      if(!media)return false;
      const buffer=await downloadMediaMessage(msg,"buffer",{});
      if(!Buffer.isBuffer(buffer)||!buffer.length||buffer.length>2*1024*1024)return false;
      const hash=crypto.createHash("sha256").update(buffer).digest("hex");
      settings.__global ||= {};const library=settings.__global.stickerLibrary ||= [];
      if(library.some(item=>item.hash===hash)){console.log("[Sticker Library] Duplicate sticker skipped.",{source});return false;}
      if(library.length>=300){console.warn("[Sticker Library] 300 sticker limit reached.");return false;}
      fs.mkdirSync("./sticker_library",{recursive:true});
      const id=crypto.randomUUID(),file=id+".webp";
      const stickerPath=path.join("./sticker_library",file);
      fs.writeFileSync(stickerPath,buffer,{mode:0o600});
      // Read visible sticker text when Tesseract OCR is installed; otherwise keep it as a general reaction.
      let ocrText="";
      try { const result=await execFileAsync("tesseract",[stickerPath,"stdout","-l","eng+hin"],{timeout:12000,maxBuffer:256*1024});ocrText=String(result.stdout||"").trim(); }
      catch(error) { try { const result=await execFileAsync("tesseract",[stickerPath,"stdout","-l","eng"],{timeout:10000,maxBuffer:256*1024});ocrText=String(result.stdout||"").trim(); } catch(ocrError) { console.warn("[Sticker OCR] Tesseract unavailable; sticker saved as general reaction. Install with: pkg install tesseract"); } }
      const timeCategory=classifyStickerTimeCategory(ocrText);
      library.push({id,file,hash,animated:!!media.isAnimated,source,ocrText,timeCategory,addedAt:Date.now()});
      saveSettings();
      console.log("[Sticker Library] Saved",source,"sticker",id);
      return true;
    } catch(error) { console.error("[Sticker Library] Save failed:",error.message);return false; }
  }
  async function collectGroupSticker(msg,groupId) {
    const config=getStickerSettings();
    if(msg?.key?.fromMe)return false;
    const wrapped=unwrapStickerPayload(msg?.message);
    if(!wrapped?.stickerMessage)return false;
    if(!config.collectionGroupIds.includes(groupId)){
      console.log("[Sticker Library] Group sticker ignored: collection is not enabled for this group.",{groupId});
      return false;
    }
    console.log("[Sticker Library] Group sticker detected.",{groupId,animated:!!wrapped.stickerMessage.isAnimated});
    return saveStickerToLibrary(msg,"group");
  }
  function unwrapStickerPayload(message) {
    let wrapped=message;
    for(let i=0;i<8;i++){
      if(wrapped?.ephemeralMessage?.message)wrapped=wrapped.ephemeralMessage.message;
      else if(wrapped?.viewOnceMessage?.message)wrapped=wrapped.viewOnceMessage.message;
      else if(wrapped?.viewOnceMessageV2?.message)wrapped=wrapped.viewOnceMessageV2.message;
      else if(wrapped?.viewOnceMessageV2Extension?.message)wrapped=wrapped.viewOnceMessageV2Extension.message;
      else if(wrapped?.documentWithCaptionMessage?.message)wrapped=wrapped.documentWithCaptionMessage.message;
      else break;
    }
    return wrapped;
  }
  function isOwnerSelfChat(jid) {
    const user=sock.user||{};
    const candidates=[user.id,user.lid,user.phoneNumber,user.jid].filter(v=>typeof v==="string"&&v.includes("@"));
    const target=String(jid||"");
    if(!target||target.endsWith("@g.us"))return false;
    const normalizedTarget=jidNormalizedUser(target);
    const exact=candidates.some(candidate=>{
      try{return jidNormalizedUser(candidate)===normalizedTarget;}catch{return false;}
    });
    if(exact)return true;
    // WhatsApp may expose the same self-chat as a PN JID with a device suffix.
    const pnDigits=value=>{
      const raw=String(value||"");
      if(!raw.endsWith("@s.whatsapp.net")&&!raw.endsWith("@c.us"))return "";
      return raw.split("@")[0].split(":")[0].replace(/\\D/g,"");
    };
    const targetDigits=pnDigits(target);
    return !!targetDigits&&candidates.some(candidate=>pnDigits(candidate)===targetDigits);
  }
  async function importPersonalChatSticker(msg,jid) {
    const wrapped=unwrapStickerPayload(msg?.message);
    if(!wrapped?.stickerMessage)return false;
    if(!isOwnerSelfChat(jid)){
      console.log("[Sticker Library] Sticker ignored: this chat did not match the bot account's self-chat.",{remoteJid:jid,fromMe:!!msg?.key?.fromMe,ownerIdAvailable:!!sock.user?.id,ownerLidAvailable:!!sock.user?.lid});
      return false;
    }
    console.log("[Sticker Library] Self-chat sticker received.",{remoteJid:jid,fromMe:!!msg?.key?.fromMe,animated:!!wrapped.stickerMessage.isAnimated});
    return saveStickerToLibrary(msg,"personal-chat");
  }
  const selfChatSoundStickerJobs = new Set();
  function unwrapVideoPayload(message) {
    let wrapped=message;
    for(let i=0;i<8;i++){
      if(wrapped?.ephemeralMessage?.message)wrapped=wrapped.ephemeralMessage.message;
      else if(wrapped?.viewOnceMessage?.message)wrapped=wrapped.viewOnceMessage.message;
      else if(wrapped?.viewOnceMessageV2?.message)wrapped=wrapped.viewOnceMessageV2.message;
      else if(wrapped?.viewOnceMessageV2Extension?.message)wrapped=wrapped.viewOnceMessageV2Extension.message;
      else if(wrapped?.documentWithCaptionMessage?.message)wrapped=wrapped.documentWithCaptionMessage.message;
      else break;
    }
    return wrapped?.videoMessage || null;
  }
  async function makeSelfChatSoundSticker(msg,jid,source="self") {
    if(source==="self" && !msg?.key?.fromMe)return false;
    if(source==="self" && !isOwnerSelfChat(jid)){
      if(unwrapVideoPayload(msg?.message))console.warn("[Sound Sticker] Outgoing video skipped: self-chat JID did not match bot account.",{remoteJid:jid,fromMe:!!msg?.key?.fromMe,ownerId:sock.user?.id,ownerLid:sock.user?.lid,ownerPhone:sock.user?.phoneNumber});
      return false;
    }
    if(source==="group" && (!jid?.endsWith("@g.us") || msg?.key?.fromMe || !getStickerSettings().soundStickerGroupIds.includes(jid)))return false;
    const video=unwrapVideoPayload(msg.message);
    if(!video)return false;
    const messageId=String(msg.key.id||"");
    if(!messageId || selfChatSoundStickerJobs.has(messageId))return true;
    selfChatSoundStickerJobs.add(messageId);
    let tempDir=null;
    try {
      console.log(source==="self"?"[Sound Sticker] Self-chat video detected; creating native audio sticker.":"[Sound Sticker] Selected-group video detected; creating native audio sticker.",{groupId:source==="group"?jid:undefined});
      const videoBuffer=await downloadMediaMessage(msg,"buffer",{});
      if(!Buffer.isBuffer(videoBuffer)||!videoBuffer.length||videoBuffer.length>64*1024*1024) {
        throw new Error("वीडियो खाली है या 64 MB से बड़ा है।");
      }
      tempDir=fs.mkdtempSync(path.join(os.tmpdir(),"pkm-sound-sticker-"));
      const mime=String(video.mimetype||"video/mp4");
      const ext=mime.includes("3gpp")?".3gp":mime.includes("quicktime")?".mov":".mp4";
      const videoPath=path.join(tempDir,"source"+ext);
      fs.writeFileSync(videoPath,videoBuffer,{mode:0o600});
      // Encode the video audio in two passes. A direct single-pass mono Opus
      // encode is known to produce stickers that show the sound icon but fail
      // with "Couldn't play sticker sound" on some WhatsApp Android clients.
      const audioSeconds=Math.max(0.5,Math.min(9.9,Number(video.seconds)||9.9));
      const stereoAudioPath=path.join(tempDir,"audio-stereo.ogg");
      const audioPath=path.join(tempDir,"audio-mono.ogg");
      await execFileAsync("ffmpeg",[
        "-y","-hide_banner","-loglevel","error","-i",videoPath,
        "-t",audioSeconds.toFixed(3),"-map","0:a:0","-vn","-sn","-dn",
        "-ac","2","-ar","48000","-c:a","libopus","-b:a","64k",
        "-application","audio","-f","ogg",stereoAudioPath
      ],{timeout:60000,maxBuffer:4*1024*1024});
      await execFileAsync("ffmpeg",[
        "-y","-hide_banner","-loglevel","error","-i",stereoAudioPath,
        "-map","0:a:0","-vn","-sn","-dn","-ac","1","-ar","48000",
        "-c:a","libopus","-b:a","32k","-application","audio",
        "-f","ogg",audioPath
      ],{timeout:60000,maxBuffer:4*1024*1024});
      const audioBuffer=fs.readFileSync(audioPath);
      if(!audioBuffer.length||audioBuffer.length>950000)throw new Error("Encoded Ogg/Opus audio is empty or exceeds WhatsApp's sound-sticker limit.");

      // Create the animated WebP separately, without sound-sha256 EXIF.
      // The audio is linked in the protobuf AudioMessage field instead.
      const visual=await createSoundSticker({
        filePath:videoPath,
        emojis:["🔊"],
        packName:"PRADEEP KMT",
        publisher:"",
        fit:"contain",
        durationSec:audioSeconds,
        maxDurationSec:audioSeconds
      });
      installSoundStickerCodec(proto);

      const uploadOptions={upload:sock.waUploadToServer,logger:sock.logger,jid};
      const [stickerPrepared,audioPrepared]=await Promise.all([
        prepareWAMessageMedia({
          sticker:visual.webpBuffer,
          isAnimated:true,
          width:visual.width,
          height:visual.height
        },uploadOptions),
        prepareWAMessageMedia({
          audio:audioBuffer,
          mimetype:"audio/ogg; codecs=opus",
          ptt:false,
          seconds:1
        },uploadOptions)
      ]);
      const audioMessage=audioPrepared?.audioMessage;
      if(!stickerPrepared?.stickerMessage||!audioMessage)throw new Error("WhatsApp media upload did not return sticker/audio messages.");
      audioMessage.seconds=Math.max(1,Math.ceil(audioSeconds));
      audioMessage.streamingSidecar=await buildSoundStickerStreamingSidecar(audioBuffer,audioMessage);

      const userJid=sock.authState?.creds?.me?.id||sock.user?.id;
      if(!userJid)throw new Error("WhatsApp socket user ID is unavailable.");
      const outgoing=generateWAMessageFromContent(jid,stickerPrepared,{userJid});
      const stickerMessage=outgoing?.message?.stickerMessage;
      if(!stickerMessage||!outgoing?.key?.id)throw new Error("Could not build the outgoing sound-sticker message.");
      // Keep field 24 at zero; omit optional field 25 and sound-sha256 EXIF.
      // The embedded AudioMessage includes the verified streamingSidecar.
      registerPendingSoundSticker(stickerMessage,{
        audioBytes:proto.Message.AudioMessage.encode(audioMessage).finish(),
        premium:0,
        emojis:""
      });
      await sock.relayMessage(jid,outgoing.message,{messageId:outgoing.key.id});

      console.log("[Sound Sticker] Native sound sticker sent.",{
        target:jid,source,messageId:outgoing.key.id,audioSeconds,
        webpBytes:visual.webpBuffer.length,audioBytes:audioBuffer.length,
        streamingSidecarBytes:audioMessage.streamingSidecar.length,
        soundSha256Present:false
      });
      return true;
    } catch(error) {
      console.error("[Sound Sticker] Self-chat conversion failed:",error?.stack||error);
      if(source==="self"){
        try{await sock.sendMessage(jid,{text:"⚠️ Sound Sticker नहीं बन पाया: "+String(error?.message||error).slice(0,220)});}
        catch(notifyError){console.error("[Sound Sticker] Could not send failure notice:",notifyError.message);}
      }
      return true;
    } finally {
      if(tempDir)try{fs.rmSync(tempDir,{recursive:true,force:true});}catch{}
      setTimeout(()=>selfChatSoundStickerJobs.delete(messageId),10*60*1000).unref?.();
      if(selfChatSoundStickerJobs.size>500)selfChatSoundStickerJobs.clear();
    }
  }
  async function replyWithCollectedSticker(msg,groupId) {
    const config=getStickerSettings();
    if(!config.replyEnabled||!config.replyGroupIds.includes(groupId)||msg?.key?.fromMe)return false;
    // Accept shayari sent as a plain text message or as an image/video caption.
    const caption=unwrapCaptionMessage(msg.message);
    const shayariText=caption||messageText(msg.message);
    if(!shayariText||!classifyShayariCaption(shayariText))return false;
    const messageId=String(msg?.key?.id||"");if(!messageId)return false;
    settings.__global ||= {};const g=settings.__global;
    g.stickerReplySeen ||= {};g.stickerReplyLastSentAt ||= {};g.stickerReplyUsed ||= {};
    const seen=g.stickerReplySeen[groupId] ||= [];if(seen.includes(messageId))return false;
    if(Date.now()-(Number(g.stickerReplyLastSentAt[groupId])||0)<8000)return false;
    const library=(g.stickerLibrary||[]).filter(item=>fs.existsSync(path.join("./sticker_library",item.file)));
    if(!library.length)return false;
    // Re-check older library entries that were saved before OCR classification existed.
    let libraryChanged=false;
    for(const item of library){
      if(!item.timeCategory||item.timeCategory==="general"||item.timeCategory==="unknown"){
        try{
          const result=await execFileAsync("tesseract",[path.join("./sticker_library",item.file),"stdout","-l","eng+hin","--psm","11"],{timeout:10000,maxBuffer:256*1024});
          const text=String(result.stdout||"").trim();
          const category=classifyStickerTimeCategory(text);
          item.ocrText=text;
          item.timeCategory=category;
          libraryChanged=true;
          console.log("[Sticker OCR] Reclassified saved sticker.",{stickerId:item.id,timeCategory:category,ocrText:text.slice(0,100)});
        }catch(error){
          item.timeCategory="unknown";
          libraryChanged=true;
          console.warn("[Sticker OCR] Could not classify saved sticker; excluded from replies.",{stickerId:item.id,error:error.message});
        }
      }
    }
    if(libraryChanged)saveSettings();
    const hour=Number(new Intl.DateTimeFormat("en-IN",{timeZone:"Asia/Kolkata",hour:"2-digit",hourCycle:"h23"}).format(new Date()));
    const timeCategory=hour>=4&&hour<12?"morning":hour>=12&&hour<17?"afternoon":hour>=17&&hour<21?"evening":"night";
    const timeSpecific=library.filter(item=>item.timeCategory===timeCategory);
    const general=library.filter(item=>item.timeCategory==="general");
    // Never fall back to an unknown or time-mismatched greeting.
    const eligible=[...timeSpecific,...general];
    if(!eligible.length){
      console.warn("[Sticker Auto Reply] No sticker classified for current time; skipped to prevent wrong greeting.",{timeCategory,librarySize:library.length});
      return false;
    }
    const used=g.stickerReplyUsed[groupId] ||= [];
    let choices=eligible.filter(item=>!used.includes(item.id));
    if(!choices.length){used.length=0;choices=eligible;}
    const selected=choices[crypto.randomInt(choices.length)];
    try {
      const buffer=fs.readFileSync(path.join("./sticker_library",selected.file));
      await sock.sendMessage(groupId,{sticker:buffer},{quoted:msg});
      used.push(selected.id);seen.push(messageId);
      if(seen.length>500)seen.splice(0,seen.length-400);
      if(used.length>library.length)used.splice(0,used.length-library.length);
      g.stickerReplyLastSentAt[groupId]=Date.now();saveSettings();
      console.log("[Sticker Auto Reply]",{groupId,messageId,stickerId:selected.id});
      return true;
    } catch(error){console.error("[Sticker Auto Reply] Failed:",error.message);return false;}
  }
  async function replyToPhotoShayari(msg, groupId) {
    const config=getShayariReplySettings();
    if(!config.enabled||!config.groupIds.includes(groupId)||msg?.key?.fromMe)return false;
    const caption=unwrapCaptionMessage(msg.message);
    const detected=classifyShayariCaption(caption);
    if(!detected)return false;
    // If a member replies to one of the owner's tracked posts with a shayari photo,
    // answer in-thread with a random photo and shayari from the owner's self-chat library.
    let wrappedMessage = msg.message;
    for (let i = 0; i < 8; i++) {
      if (wrappedMessage?.ephemeralMessage?.message) { wrappedMessage = wrappedMessage.ephemeralMessage.message; continue; }
      if (wrappedMessage?.viewOnceMessage?.message) { wrappedMessage = wrappedMessage.viewOnceMessage.message; continue; }
      if (wrappedMessage?.viewOnceMessageV2?.message) { wrappedMessage = wrappedMessage.viewOnceMessageV2.message; continue; }
      break;
    }
    const replyContext = wrappedMessage?.imageMessage?.contextInfo
      || wrappedMessage?.videoMessage?.contextInfo
      || wrappedMessage?.extendedTextMessage?.contextInfo
      || wrappedMessage?.documentMessage?.contextInfo;
    const quotedPostId = String(replyContext?.stanzaId || "");
    const ownPostIds = getGroupPostTrackingStore()?.[groupId]?.seenIds || [];
    if (quotedPostId && ownPostIds.includes(quotedPostId)) {
      const g = settings.__global ||= {};
      g.shayariPhotoReplySeen ||= {};
      const messageId = String(msg?.key?.id || "");
      const seen = g.shayariPhotoReplySeen[groupId] ||= [];
      if (!messageId || seen.includes(messageId)) return false;
      const lastSent = Number(g.shayariPhotoReplyLastSentAt?.[groupId]) || 0;
      if (Date.now() - lastSent < 8000) return false;
      const ownerKey = jidNormalizedUser(sock.user?.id || "");
      const photos = (g.shayariReplyPhotoLibrary?.[ownerKey] || []).filter(name => typeof name === "string" && fs.existsSync(path.join("./shayari_reply_photos", name)));
      const captions = (g.savedPhotoCaptions?.shayari || []).filter(line => typeof line === "string" && line.trim());
      if (!photos.length || !captions.length) {
        console.warn("[Shayari Photo Reply] Owner library is empty.", { groupId, photos: photos.length, captions: captions.length });
        return false;
      }
      const filename = photos[crypto.randomInt(photos.length)];
      const originalCaption = captions[crypto.randomInt(captions.length)];
      const filePath = path.join("./shayari_reply_photos", filename);
      try {
        const imageBuffer = fs.readFileSync(filePath);
        const format = g.shayariFormatByOwner?.[ownerKey] || "italic";
        const formattedCaption = originalCaption.split(/\r?\n/).map(line => {
          const clean = line.trim().replace(/^>+\s*/, "").replace(/\*/g, "").replace(/^_+|_+$/g, "").trim();
          if (!clean) return "";
          if (format === "bold") return "*" + clean + "*";
          if (format === "quote") return "> " + clean;
          return "_" + clean + "_";
        }).join("\n") + "\n\n\n" + getWatermarkText();
        const lower = filename.toLowerCase();
        const mime = lower.endsWith(".png") ? "image/png" : lower.endsWith(".webp") ? "image/webp" : "image/jpeg";
        await sock.sendMessage(groupId, { image: imageBuffer, mimetype: mime, caption: formattedCaption }, { quoted: msg });
        seen.push(messageId);
        if (seen.length > 500) seen.splice(0, seen.length - 400);
        g.shayariPhotoReplyLastSentAt ||= {};
        g.shayariPhotoReplyLastSentAt[groupId] = Date.now();
        saveSettings();
        console.log("[Shayari Photo Reply] Sent in reply to owner's post.", { groupId, quotedPostId, messageId, filename });
        return true;
      } catch (error) {
        console.error("[Shayari Photo Reply] Failed:", error.message);
        return false;
      }
    }
    const g=settings.__global ||= {};
    g.shayariReplyHistory ||= {};
    g.shayariReplySeenMessages ||= {};
    g.shayariReplyLastSentAt ||= {};
    const messageId=String(msg?.key?.id||"");
    if(!messageId)return false;
    const seen=g.shayariReplySeenMessages[groupId] ||= [];
    if(seen.includes(messageId))return false;
    const now=Date.now();
    if(now-(Number(g.shayariReplyLastSentAt[groupId])||0)<8000)return false;
    const history=g.shayariReplyHistory[groupId] ||= [];
    const pool=getShayariAutoComments();
    if (!pool.length) return false;
    const recentComments=history.slice(-25);
    const choices=pool.filter(line=>!recentComments.includes(line));
    const replyPool=choices.length?choices:pool;
    const reply=replyPool[crypto.randomInt(replyPool.length)];
    const replyOwnerKey=jidNormalizedUser(sock.user?.id||"");
    const activeReplyFormat=settings.__global?.shayariFormatByOwner?.[replyOwnerKey]||"italic";
    const cleanReply=String(reply).replace(/^>+\s*/,"").trim();
    const formattedReply=activeReplyFormat==="bold"?"*"+cleanReply+"*":activeReplyFormat==="quote"?"> "+cleanReply:"_"+cleanReply+"_";
    try {
      await sock.sendMessage(groupId,{text:formattedReply},{quoted:msg});
      seen.push(messageId);if(seen.length>500)seen.splice(0,seen.length-400);
      history.push(reply);if(history.length>100)history.splice(0,history.length-80);
      g.shayariReplyLastSentAt[groupId]=now;
      saveSettings();
      console.log("[Shayari Auto Comment]",{groupId,theme:detected.theme,language:detected.lang,messageId});
      return true;
    } catch(error) {
      console.error("[Shayari Auto Comment] Failed:",error.message);
      return false;
    }
  }
  const thankYouLines=[
    "आपके प्यारे जवाब के लिए दिल से धन्यवाद! ❤️🙏",
    "इतना सारा प्यार देने के लिए बहुत शुक्रिया! 🥰✨",
    "आपकी प्रतिक्रिया ने दिल खुश कर दिया, धन्यवाद! 💖",
    "आपका साथ और अपनापन हमेशा खास है! बहुत आभार 🤗🌸",
    "मेरे मैसेज पर इतना प्यारा जवाब देने के लिए शुक्रिया! ❤️",
    "आपकी सराहना मेरे लिए बहुत मायने रखती है! 🙏💐",
    "दिल से आभार! ऐसे ही अपना प्यार बनाए रखिएगा 😊💕",
    "आपके खूबसूरत एहसास और जवाब के लिए धन्यवाद! 🌹",
    "इतनी प्यारी प्रतिक्रिया के लिए बहुत-बहुत शुक्रिया! 😍",
    "आपका प्यार मिला, यही बहुत है! दिल से धन्यवाद 🤍✨",
    "जवाब में इतना अपनापन देने के लिए आभारी हूँ! 🫶",
    "आपकी मौजूदगी और प्यार दोनों अनमोल हैं! धन्यवाद 🌷",
    "मेरे शब्दों को इतना प्यार देने के लिए शुक्रिया! 💝",
    "आपका ये प्यारा जवाब याद रहेगा, बहुत धन्यवाद! 😊❤️",
    "स्नेह और सम्मान के लिए दिल से आभार! 🙏🌼",
    "आपकी एक प्रतिक्रिया भी बहुत खुशी दे जाती है! शुक्रिया 🥳",
    "इतना खूबसूरत साथ देने के लिए धन्यवाद! 💗🤗",
    "आपके प्यार भरे जवाब के लिए बहुत सारा आभार! 🌺",
    "दिल खुश कर दिया आपने! बहुत-बहुत धन्यवाद 😄❤️",
    "आपकी कद्र और प्यार के लिए दिल से शुक्रिया! ✨🙏",
    "आपका प्यारा साथ यूँ ही बना रहे, बहुत धन्यवाद! 💚",
    "आपकी प्रतिक्रिया हमारे लिए अनमोल है! 🌟🙏",
    "इतने स्नेह से जवाब देने के लिए आभार! 🌷",
    "आपका हर शब्द खुशियाँ दे जाता है, शुक्रिया! 😊💖",
    "आपने जवाब देकर दिल जीत लिया! बहुत धन्यवाद! 🏆❤️",
    "आपके अपनापन भरे शब्दों के लिए आभारी हूँ! 🤗",
    "आपका प्यार और भरोसा यूँ ही बना रहे! 💕",
    "आपकी तरफ से मिला यह स्नेह बहुत खास है! 🌹",
    "इतनी अच्छी प्रतिक्रिया के लिए दिल से शुक्रिया! 🙏✨",
    "आपका संदेश पढ़कर बहुत खुशी हुई! धन्यवाद! 😍",
    "आपका समर्थन हमेशा हौसला बढ़ाता है! 💪💚",
    "आपके समय और प्यार दोनों का शुक्रिया! ⏳❤️",
    "आपकी बातों में जो अपनापन है, उसके लिए आभार! 🌸",
    "बहुत खूब! आपके प्यारे जवाब के लिए धन्यवाद! 👏😊",
    "आपका स्नेह हमारे लिए सबसे खूबसूरत तोहफा है! 🎁💖",
    "आपने याद रखा, इसके लिए दिल से धन्यवाद! 🫶",
    "आपकी प्रतिक्रिया से दिन और भी अच्छा हो गया! ☀️",
    "इतना सम्मान देने के लिए आपका बहुत आभार! 🙏🌺",
    "आपका साथ हिम्मत और खुशी दोनों देता है! 💚",
    "आपके प्यारे शब्दों को दिल से स्वीकार करता हूँ, शुक्रिया! ❤️",
    "आपकी सकारात्मक प्रतिक्रिया के लिए धन्यवाद! 🌈",
    "आपका यह स्नेह हमेशा याद रहेगा! बहुत आभार! 🌼",
    "आप जैसे साथियों का प्यार ही खास बनाता है! 😊💕",
    "आपकी शुभ भावना और सहयोग के लिए धन्यवाद! 🌻",
    "आपका जवाब बहुत अच्छा लगा, दिल से शुक्रिया! 😄",
    "आपके विश्वास और अपनेपन को नमन, धन्यवाद! 🙏💫",
    "आपका प्यार यूँ ही मिलता रहे, बहुत-बहुत आभार! ❤️🌹",
    "आपकी प्यारी प्रतिक्रिया के लिए दिल से धन्यवाद! 🌺😊",
    "आपका स्नेह और सहयोग हमारे लिए बहुत कीमती है! 💖🙏",
    "इतने अच्छे शब्दों के लिए आपका तहेदिल से शुक्रिया! ✨🌷"
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
    
  ];
  async function sendThankYou(groupId,senderId,eventKey,quotedMsg){
    const c=getThankYouSettings(); if(!c.enabled||!c.groupIds.includes(groupId)||!senderId)return;
    const g=settings.__global||{}, seen=g.thankYouSentKeys||[], key=[groupId,senderId,eventKey].join("|"); if(seen.includes(key))return;
    let mentionJid=jidNormalizedUser(senderId);
    if(mentionJid.endsWith("@lid")){
      try{
        const mapped=await sock.signalRepository?.lidMapping?.getPNForLID?.(mentionJid);
        if(mapped)mentionJid=jidNormalizedUser(mapped);
      }catch(err){console.error("Thank You mention JID mapping:",err.message);}
    }
    const mentionNumber=mentionJid.split("@")[0].split(":")[0];
    g.thankYouLastLineIndex ||= {};
    const lineKey=groupId+"|"+jidNormalizedUser(senderId);
    const previous=g.thankYouLastLineIndex[lineKey];
    let lineIndex=Math.floor(Math.random()*thankYouLines.length);
    if(thankYouLines.length>1)while(lineIndex===previous)lineIndex=Math.floor(Math.random()*thankYouLines.length);
    const text="@"+mentionNumber+" "+thankYouLines[lineIndex];
    await sock.sendMessage(groupId,{text,mentions:[mentionJid]},{quoted:quotedMsg});
    g.thankYouLastLineIndex[lineKey]=lineIndex;
    g.thankYouSentKeys=seen; seen.push(key); if(seen.length>1000)g.thankYouSentKeys=seen.slice(-800); saveSettings();
  }
  function contextOf(message){let m=message;while(m?.ephemeralMessage?.message)m=m.ephemeralMessage.message;while(m?.viewOnceMessage?.message)m=m.viewOnceMessage.message;return m?.extendedTextMessage?.contextInfo||m?.imageMessage?.contextInfo||m?.videoMessage?.contextInfo||{};}
  async function handleThankYouMention(msg,groupId,senderId){
    if(msg?.key?.fromMe)return; const c=getThankYouSettings();if(!c.enabled||!c.groupIds.includes(groupId))return;
    const ctx=contextOf(msg.message), own=[sock.user?.id,sock.user?.jid].filter(Boolean).map(jidNormalizedUser);
    const tracked=settings.__global?.thankYouOwnPosts?.[groupId]||[];
    const repliedToOwnPost=!!ctx.stanzaId&&tracked.includes(ctx.stanzaId);
    const tagged=(ctx.mentionedJid||[]).some(id=>own.includes(jidNormalizedUser(id)));
    if(repliedToOwnPost) await sendThankYou(groupId,senderId,"reply:"+(msg.key?.id||ctx.stanzaId||Date.now()),msg);
  }
  sock.ev.on("messages.reaction",async events=>{for(const e of (Array.isArray(events)?events:[events]))try{
    const target=e?.key||e?.reaction?.key, groupId=target?.remoteJid, reactor=e?.reaction?.key?.participant||e?.participant;
    if(!target?.fromMe||!groupId?.endsWith("@g.us")||!reactor)continue;
    const tracked=settings.__global?.thankYouOwnPosts?.[groupId]||[];
    if(target.id&&tracked.includes(target.id))await sendThankYou(groupId,reactor,"reaction:"+target.id+":"+jidNormalizedUser(reactor));
  }catch(err){console.error("Thank You reaction handler:",err.message)}});

  sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
    if (connection === "open") {
      connectionStatus = "connected";
      console.log("PRADEEP KMT BOT connected successfully.");
      try {
        await sendOwnerNotice("✅ PRADEEP KMT BOT WhatsApp से सफलतापूर्वक कनेक्ट हो गया है।\nDashboard अब इस्तेमाल कर सकते हैं।", null, "connection");
      } catch (notifyError) {
        console.error("[Connection] Personal chat notification failed on every JID:", notifyError?.message || notifyError);
      }
      // Initialize dashboard photo queue actions immediately on WhatsApp connection.
      // This uses a harmless synthetic self-chat event and sends no WhatsApp message.
      try {
        const ownerJid = sock.user?.id;
        if (ownerJid) await handlePhotoCaptionMessage({ key: { fromMe: true }, message: {} }, ownerJid, ownerJid, "");
      } catch (initError) { console.error("Photo dashboard initialization failed:", initError.message); }
      try {
        const groups = await sock.groupFetchAllParticipating();
        for (const [id, group] of Object.entries(groups)) {
          settings[id] ??= { antilink: false, welcome: false };
          settings[id].name = group.subject || settings[id].name || id;
          settings[id].canManageMembers = isOwnGroupAdmin(group);
        }
        settings.__global ??= {};
        // Move any photos queued under older sender/chat keys into the owner's
        // self-chat queue so existing photos remain sendable after owner-only mode.
        const ownPhotoOwnerKey = jidNormalizedUser(sock.user?.id || "");
        if (ownPhotoOwnerKey) {
          settings.__global.shayariPhotoPools ??= {};
          const pools = settings.__global.shayariPhotoPools;
          const legacyPhotos = [];
          for (const [poolOwner, files] of Object.entries(pools)) {
            if (Array.isArray(files) && poolOwner !== ownPhotoOwnerKey) legacyPhotos.push(...files);
          }
          if (legacyPhotos.length) {
            const ownPool = Array.isArray(pools[ownPhotoOwnerKey]) ? pools[ownPhotoOwnerKey] : [];
            pools[ownPhotoOwnerKey] = [...new Set([...ownPool, ...legacyPhotos])];
            for (const poolOwner of Object.keys(pools)) {
              if (poolOwner !== ownPhotoOwnerKey) pools[poolOwner] = [];
            }
            saveSettings();
            console.log("Moved existing queued photos into the owner's self-chat queue:", legacyPhotos.length);
          }
        }
        if (!settings.__global.photoGroupsDashboardV1) {
          // Clear any legacy hard-coded destination once; the owner now chooses
          // destinations exclusively from the dashboard.
          settings.__global.photoTargetGroupIds = [];
          settings.__global.photoGroupsDashboardV1 = true;
          saveSettings();
        }
        console.log("WhatsApp groups refreshed for dashboard photo destination selection:", Object.keys(groups).length);
      } catch (error) { console.error("Could not load group list:", error.message); }
      // Keep only the latest dashboard link in the owner's self-chat.
      try {
        const ownerJid = sock.user?.id || sock.user?.lid;
        // Read the current Quick Tunnel URL from the separate Termux session log.
        // The URL changes whenever cloudflared is restarted, so never reuse a hard-coded URL.
        let panelUrl = String(process.env.DASHBOARD_PUBLIC_URL || "").trim();
        try {
          const tunnelLogPath = path.join(process.cwd(), "cloudflared.log");
          const tunnelLog = fs.readFileSync(tunnelLogPath, "utf8");
          const tunnelUrls = tunnelLog.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/gi) || [];
          if (tunnelUrls.length) panelUrl = tunnelUrls[tunnelUrls.length - 1];
        } catch (tunnelLogError) {
          console.warn("[Owner Menu] Could not read cloudflared.log:", tunnelLogError?.message || tunnelLogError);
        }
        if (ownerJid && panelUrl.startsWith("https://")) {
          const menuJid = jidNormalizedUser(ownerJid);
          settings.__global ||= {};
          const previousLink = settings.__global.latestDashboardLink;
          if (previousLink?.key?.id && previousLink?.remoteJid) {
            try {
              await sock.sendMessage(previousLink.remoteJid, {
                delete: {
                  remoteJid: previousLink.remoteJid,
                  fromMe: true,
                  id: previousLink.key.id,
                  participant: previousLink.key.participant
                }
              });
              console.log("[Owner Menu] Previous dashboard link message deleted.");
            } catch (deleteError) {
              console.warn("[Owner Menu] Could not delete previous dashboard link:", deleteError?.message || deleteError);
            }
          }
          const accessToken = crypto.randomBytes(32).toString("hex");
          rotateDashboardAccessToken(accessToken);
          const accessUrl = new URL(panelUrl);
          accessUrl.pathname = "/access";
          accessUrl.search = "";
          accessUrl.searchParams.set("key", accessToken);
          const sentLink = await sock.sendMessage(menuJid, {
            text: "🟢 नया और वर्तमान Dashboard Link — केवल इसी लिंक का उपयोग करें।\n\n✨ PRADEEP KMT BOT — PREMIUM CONTROL PANEL\n\n🌐 OPEN PREMIUM PANEL:\n" + accessUrl.toString() + "\n\n🔒 सुरक्षा: यह निजी लिंक है। इसे किसी के साथ साझा न करें। हर नई WhatsApp connection पर पुराना access link अमान्य हो जाता है।\n\n⚠️ यदि चैट में इससे ऊपर कोई पुराना Dashboard Link दिखे, तो उसे इस्तेमाल न करें। केवल इस मैसेज में दिया गया नया लिंक खोलें।\n\nनोट: HTTPS Tunnel चालू होना आवश्यक है।"
          });
          if (sentLink?.key?.id) {
            settings.__global.latestDashboardLink = {
              remoteJid: menuJid,
              key: { id: sentLink.key.id, participant: sentLink.key.participant || undefined },
              createdAt: Date.now()
            };
            saveSettings();
          }
          console.log("[Owner Menu] New private dashboard link sent to self-chat.");
        } else {
          console.error("[Owner Menu] Dashboard public URL missing or not HTTPS.");
        }
      } catch (menuError) {
        console.error("[Owner Menu] Could not send premium panel link:", menuError?.message || menuError);
      }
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
  function buildExtraCaptions(kind, theme) {
    if (kind === "shayari") {
      const lines = {
        nature: [
          ["सुबह की हवा में एक अलग-सी ताज़गी है 🌿", "ढलती शाम भी आज कुछ कह रही है 🌅", "खुला आसमान मन को हल्का कर जाता है ☁️"],
          ["पेड़ों के बीच थोड़ा वक्त बिताया कीजिए 🍃", "कभी खुद के साथ भी बैठा कीजिए 🌱", "कुदरत के रंग रोज़ नया सुकून देते हैं 🌼"],
          ["हर मौसम का अपना एक अंदाज़ होता है 🌦️", "हर नज़ारे में एक छोटी-सी कहानी है 🌳", "सुकून अक्सर छोटी बातों में मिल जाता है 🤍"],
          ["हवा चली तो कुछ पुरानी बातें याद आईं 🍂", "आज फिज़ा में कुछ अपनापन-सा लगा 🌸", "ये नज़ारा देर तक याद रहने वाला है ✨"]
        ],
        love: [
          ["कुछ लोग बिना वजह भी खास लगते हैं ❤️", "किसी की हँसी दिन बना देती है 😊", "सच्चे एहसास शोर नहीं करते 💞"],
          ["बात छोटी हो, एहसास सच्चा होना चाहिए 🌹", "रिश्तों में थोड़ा अपनापन ज़रूरी है 🫶", "दिल से निभाई बात हमेशा याद रहती है ❤️"],
          ["मुस्कान की वजह बनना भी खूबसूरत है ✨", "किसी का ख्याल रखना भी मोहब्बत है 🌷", "पास होना ही नहीं, समझना भी ज़रूरी है 🤍"]
        ],
        sad: [
          ["कुछ बातें दिल में ही रह जाती हैं 🌙", "हर मुस्कान के पीछे खुशी हो, ज़रूरी नहीं 🥀", "वक्त बहुत कुछ सिखा जाता है 🍂"],
          ["कभी-कभी खामोशी बेहतर जवाब होती है 🤍", "कुछ यादें मौसम की तरह लौट आती हैं 🌧️", "हर एहसास को शब्द मिलें, ज़रूरी नहीं 💭"],
          ["जो पल बीत गए, वो याद बनकर रहते हैं 🍁", "दिल की बातें हर किसी से कही नहीं जातीं 🌙", "धीरे-धीरे हर बात समझ आने लगती है ✨"]
        ],
        attitude: [
          ["अपनी राह खुद चुनना अच्छा लगता है 😎", "हर बात पर जवाब देना ज़रूरी नहीं 🔥", "काम ऐसा हो कि पहचान खुद बने 👑"],
          ["सादगी भी अपना अलग रुतबा रखती है 💯", "इज़्ज़त देना जानते हैं, लेना भी 😌", "अपना अंदाज़ ही अपनी पहचान है ✨"]
        ],
        general: [
          ["आज का दिन अपने नाम कीजिए 😊", "छोटी खुशियों को हल्के में मत लीजिए 🌸", "जो पास है, उसकी कद्र कीजिए ❤️"],
          ["हर दिन कुछ नया सिखा जाता है 🌿", "अच्छे लम्हों को खुलकर जी लिया कीजिए ✨", "ज़िंदगी का मज़ा सफर में भी है 🍃"],
          ["मुस्कुराने की वजह खुद ढूँढ लिया कीजिए 😊", "उम्मीद का दिया जलाए रखिए 🌼", "अच्छा वक्त छोटी बातों से बनता है 🤍"],
          ["रास्ते बदलें तो नज़रिये भी बदलते हैं 🌤️", "थोड़ा ठहरना भी कभी ज़रूरी होता है 🍀", "हर दिन को एक नया मौका समझिए 💛"]
        ]
      };
      return (lines[theme] || lines.general).map(set => set.join("\n"));
    }
    const jokeSets = [
      ["दोस्त बोला, आजकल बड़े शांत रहते हो।", "मैंने कहा, फोन की बैटरी और मेरी हिम्मत दोनों लो हैं। 😂"],
      ["मम्मी ने पूछा, पढ़ाई कैसी चल रही है?", "मैंने कहा, किताबें तो खुली हैं… अब उनसे बात भी शुरू करनी है। 😅"],
      ["दोस्त ने कहा, तू इतना खुश कैसे रहता है?", "मैंने कहा, परेशानियाँ भी सोचती होंगी इसे बाद में देखते हैं। 🤣"],
      ["दुकानदार बोला, कुछ और दिखाऊँ?", "मैंने कहा, पहले जो लिया है उसका बिल देखकर संभल तो जाऊँ। 😂"],
      ["आज अलार्म से पक्का वादा किया था कि जल्दी उठूँगा।", "अलार्म बजा तो मैंने उसे ही snooze करके समझा दिया। 😴"],
      ["दोस्त बोला, तेरे प्लान का क्या हुआ?", "मैंने कहा, प्लान तैयार है… बस उस पर काम करने का प्लान बनाना है। 🤭"],
      ["घर से आवाज़ आई, फोन छोड़कर थोड़ा बाहर भी देखो।", "मैंने खिड़की खोली और कहा, देखा… मौसम भी ऑनलाइन है। 😂"],
      ["किसी ने पूछा, इतना सोचते क्यों हो?", "मैंने कहा, दिमाग खाली छोड़ दूँ तो खुद ही मीटिंग बुला लेता है। 😄"]
    ];
    return jokeSets.map(pair => pair.join("\n"));
  }
  function buildGeneratedCaptions(kind, theme) {
    if (kind === "shayari") {
      const first = [
        "हर सुबह एक नई उम्मीद लेकर आती है", "रास्तों में भी खूबसूरती मिल जाती है",
        "छोटी खुशियों में बड़ा सुकून छिपा होता है", "वक्त हर दिन कुछ नया सिखाता है",
        "मुस्कान से मुश्किल पल भी आसान लगते हैं", "खुद पर भरोसा हो तो सफर अच्छा लगता है",
        "खामोशी में भी कई एहसास रहते हैं", "आसमान देखकर हौसले बढ़ जाते हैं",
        "अच्छे विचारों से दिन संवर जाता है", "हर लम्हा अपनी कहानी कह जाता है",
        "दिल साफ हो तो रिश्ते खूबसूरत लगते हैं", "उम्मीदों से जीवन रोशन रहता है",
        "कुदरत के रंग मन को छू जाते हैं", "मेहनत से सपनों को रास्ता मिलता है",
        "कुछ यादें हमेशा साथ चलती हैं", "अपना अंदाज़ ही पहचान बन जाता है"
      ];
      const middle = [
        "बस नज़र में थोड़ा उजाला रखिए", "दिल में सच्चाई का दीप जलाए रखिए",
        "हर हाल में अपना हौसला बनाए रखिए", "बीते कल से सीखकर आगे बढ़ते रहिए",
        "अपनों के लिए थोड़ा वक्त निकालिए", "अपने सपनों को करीब बनाए रखिए",
        "चेहरे पर प्यारी मुस्कान सजाए रखिए", "हर मोड़ पर सब्र से काम लीजिए",
        "अच्छे लम्हों को दिल में बसाए रखिए", "खुद से किया वादा निभाते रहिए",
        "रिश्तों में अपनापन बनाए रखिए", "हर दिन को खुलकर जीते रहिए",
        "मन में नई उमंग जगाए रखिए", "अपने काम से पहचान बनाते रहिए",
        "दिल की बातों को प्यार से समझिए", "छोटी बातों में खुशियाँ ढूँढते रहिए"
      ];
      const last = [
        "मंज़िल भी मिलेगी और सुकून भी मिलेगा।", "यही अंदाज़ आपको सबसे अलग रखेगा।",
        "फिर हर दिन यादगार बनता चला जाएगा।", "क्योंकि बेहतर कल आज से ही बनता है।",
        "और सफर अपने आप खूबसूरत हो जाएगा।", "यही छोटी बातें जीवन खास बनाती हैं।",
        "फिर हर मुश्किल आसान लगने लगेगी।", "यही तो जीने का असली हुनर है।",
        "और चेहरे पर रौनक बनी रहेगी।", "क्योंकि उम्मीद कभी बेकार नहीं जाती।",
        "यही एहसास दिल को मजबूत बनाता है।", "और हर पल में नई चमक आ जाएगी।",
        "यही सोच आगे बढ़ना सिखाती है।", "फिर खुशियाँ खुद रास्ता ढूँढ लेंगी।",
        "और यादों में मीठापन रह जाएगा।", "यही आपकी सबसे प्यारी पहचान होगी।"
      ];
      const out = [];
      for (let i=0;i<first.length;i++) for (let j=0;j<middle.length;j++) for (let k=0;k<last.length;k++) {
        out.push(first[i] + " ✨\n" + middle[j] + " 🌿\n" + last[k] + " 🤍");
      }
      return out;
    }
    const setups = [
      "दोस्त ने पूछा, इतना आराम क्यों करते हो?",
      "मम्मी ने पूछा, फोन में क्या देख रहे हो?",
      "टीचर ने पूछा, होमवर्क कहाँ है?",
      "दोस्त बोला, तेरे प्लान का क्या हुआ?",
      "दुकानदार ने पूछा, और कुछ चाहिए?",
      "अलार्म बोला, उठ जाओ सुबह हो गई!",
      "पापा ने पूछा, पढ़ाई कैसी चल रही है?",
      "दोस्त ने पूछा, इतना खुश कैसे रहते हो?",
      "किसी ने पूछा, जिम कब से जा रहे हो?",
      "मम्मी बोलीं, कमरा साफ कर लो!",
      "दोस्त बोला, तू हमेशा लेट क्यों आता है?",
      "फोन ने कहा, अब मुझे थोड़ा आराम दे दो!"
    ];
    const replies = [
      "मैंने कहा, मेहनत करने से पहले ऊर्जा बचा रहा हूँ! 😂",
      "मैंने कहा, ज्ञान ले रहा हूँ… बस अभी मनोरंजन वाला अध्याय खुला है! 🤣",
      "मैंने कहा, होमवर्क दिमाग में सेव है, बस फाइल मिल नहीं रही! 😅",
      "मैंने कहा, प्लान तैयार है… अब उस पर काम करने का प्लान बना रहा हूँ! 🤭",
      "मैंने कहा, पहले बिल देखकर हिम्मत तो जुटा लूँ! 😂",
      "मैंने कहा, पाँच मिनट और… ये पाँच मिनट रोज़ आते हैं! 😴",
      "मैंने कहा, किताबें खुली हैं, अब पढ़ाई भी शुरू हो जाएगी! 😄",
      "मैंने कहा, टेंशन को बताया है बाद में आना! 🤣",
      "मैंने कहा, अभी तो जूते खरीदने की तैयारी चल रही है! 😎",
      "मैंने कहा, सफाई शुरू करने से पहले सामान फैलाना ज़रूरी है! 😂",
      "मैंने कहा, मैं लेट नहीं, बाकी लोग जल्दी आ जाते हैं! 😁",
      "मैंने कहा, पहले चार्जर ढूँढने में मदद कर दो! 🔋"
    ];
    const tags = ["😂", "🤣", "😅", "🤭", "😎", "😁", "🙈", "😄"];
    const out = [];
    for (let i=0;i<setups.length;i++) for (let j=0;j<replies.length;j++) {
      out.push(setups[i] + "\n" + replies[(j+i)%replies.length] + " " + tags[(i+j)%tags.length]);
    }
    return out;
  }
  function pickLocalCaption(kind, theme) {
    const pool = [...(localCaptionPools[kind]?.[theme] || localCaptionPools[kind]?.general || []), ...buildExtraCaptions(kind, theme), ...buildGeneratedCaptions(kind, theme)];
    const globalSettings = settings.__global ||= {};
    globalSettings.usedPhotoCaptions ||= [];
    const available = pool.filter(caption => !globalSettings.usedPhotoCaptions.includes(caption));
    if (!available.length) return null;
    const chosen = available[Math.floor(Math.random() * available.length)];
    globalSettings.usedPhotoCaptions.push(chosen);
    saveSettings();
    return chosen;
  }
  function getImageMessage(message){let m=message;while(m?.ephemeralMessage?.message)m=m.ephemeralMessage.message;while(m?.viewOnceMessage?.message)m=m.viewOnceMessage.message;return m?.imageMessage||null;}
  // Offline highlight helper: select at most three meaningful Hindi/English words.
  // This is local heuristic formatting; it does not call an AI service or require an API key.
  function smartHighlightShayariLine(line) {
    const clean = String(line || "").trim().replace(/^>+\s*/, "").replace(/\*/g, "").replace(/^_+|_+$/g, "").trim();
    if (!clean) return "";
    const stopWords = new Set(("और या लेकिन मगर तो ही भी है हैं था थी थे हो हूँ हूं की के का को में से पर तक यह ये वो वह मैं हम तुम आप मेरा मेरी मेरे तुम्हारा तुम्हारी तुम्हारे अपना अपनी अपने कोई कुछ सभी बहुत अब फिर जब तब क्यों कैसे क्या कहाँ जहां जिसे जिसने जिसका जिसकी जिनकी जिनके नहीं मत ना न").split(/\s+/));
    const matches = [...clean.matchAll(/[\p{L}\p{M}]+/gu)];
    const candidates = matches.map((match, index) => ({
      index, word: match[0], start: match.index, end: match.index + match[0].length,
      score: [...match[0]].length
    })).filter(item => [...item.word].length >= 4 && !stopWords.has(item.word.toLowerCase()));
    const chosen = [];
    const seen = new Set();
    for (const item of candidates.sort((a, b) => b.score - a.score || a.index - b.index)) {
      const key = item.word.toLowerCase();
      if (seen.has(key)) continue;
      chosen.push(item);
      seen.add(key);
      if (chosen.length === 3) break;
    }
    chosen.sort((a, b) => a.start - b.start);
    let output = "";
    let cursor = 0;
    for (const item of chosen) {
      output += clean.slice(cursor, item.start) + "*" + clean.slice(item.start, item.end) + "*";
      cursor = item.end;
    }
    return output + clean.slice(cursor);
  }
  async function handlePhotoCaptionMessage(msg,jid,sender,incomingText){
    // Photo queue and saved captions are owner-only: accept only messages
    // sent by this WhatsApp account itself (self-chat / fromMe messages).
    if (!msg?.key?.fromMe) return false;
    if(jid.endsWith("@g.us"))return false;
    const ownJids = [sock.user?.id, sock.user?.lid]
      .filter(Boolean).map(id => jidNormalizedUser(id));
    const remoteJids = [jid, msg.key?.remoteJidAlt]
      .filter(Boolean).map(id => jidNormalizedUser(id));
    // WhatsApp may identify the same self-chat with a phone JID or a LID.
    // Match either official account identifier, while still rejecting other chats.
    if (!ownJids.some(id => remoteJids.includes(id))) {
      if (/^WATERMARK(?:\\s|$)/i.test(incomingText || "")) {
        console.warn("[Watermark] Ignored command: self-chat JID did not match account IDs.", {
          remoteJid: jid, remoteJidAlt: msg.key?.remoteJidAlt || null,
          ownJid: sock.user?.id || null, ownLid: sock.user?.lid || null
        });
      }
      return false;
    }
    // Always use the canonical phone JID as the storage key so dashboard imports
    // and self-chat commands address the exact same photo queue (never the LID alias).
    const ownerJid = jidNormalizedUser(sock.user?.id || remoteJids.find(id => ownJids.includes(id)) || ownJids[0]);
    const ownerKey = ownerJid;
    const notifyJid = jid;
    const text=(incomingText||"").trim();
    const globalSettings=settings.__global ||= {};
    globalSettings.shayariPhotoPools ||= {};
    const commentsCommand = text.match(/^(?:कमेंट्स|COMMENTS)(?:[ \t]*\n([\s\S]*))?$/iu);
    if (commentsCommand) {
      const commentText = commentsCommand[1] || "";
      if (!commentText.trim()) {
        await sock.sendMessage(notifyJid,{text:"📝 कमेंट जोड़ने के लिए ऐसे भेजें:\nकमेंट्स\nपहला कमेंट ❤️\nदूसरा कमेंट ✨\nतीसरा कमेंट 🌸\nहर लाइन एक अलग कमेंट मानी जाएगी।"});
      } else {
        try {
          const result = addShayariAutoComments(commentText);
          await sock.sendMessage(notifyJid,{text:"✅ कमेंट इम्पोर्ट पूरा।\nपहचाने गए: "+commentText.split(/\r?\n/).filter(x=>x.trim()).length+"\nनए जोड़े गए: "+result.added+"\nडुप्लीकेट: "+result.duplicates+"\nकुल सेव कमेंट्स: "+result.total});
        } catch(error) {
          await sock.sendMessage(notifyJid,{text:"❌ कमेंट सेव नहीं हुए: "+error.message});
        }
      }
      return true;
    }
    const pending=globalSettings.pendingMenuInput;
    if(pending?.ownerKey===ownerKey && pending.type==="welcome" && text && !text.startsWith("BOTMENU:")){
      updateWelcomeMessage(pending.groupId,text);
      delete globalSettings.pendingMenuInput;
      saveSettings();
      await sock.sendMessage(notifyJid,{text:"✅ Welcome message अपडेट हो गया।"});
      return true;
    }
    const imageMessage=getImageMessage(msg.message);
    globalSettings.savedPhotoCaptions ||= {shayari:[],jokes:[]};
    globalSettings.usedSavedPhotoCaptions ||= {shayari:[],jokes:[]};
    globalSettings.photoCaptionModeByOwner ||= {};
    let photoPool=globalSettings.shayariPhotoPools[ownerKey] ||= [];

    // Owner-only WhatsApp dropdown menu. Every row is handled locally in this self-chat.
    async function sendOwnerMenu(page = "home", extra = "") {
      const groups = ["groups","group","picker"].includes(page) ? await getGroups({forceRefresh:true}) : [];
      const caption = getPhotoCaptionSettings();
      const thankYou = getThankYouSettings();
      const shayariReply = getShayariReplySettings();
      const media = getMediaAccess();
      const homeRows = [
        {id:"BOTMENU:POSTING",title:"📸 PHOTO POSTING",description:"Start / Stop / Group selection / Gap"},
        {id:"BOTMENU:SHAYARI",title:"✍️ SHAYARI & CAPTIONS",description:"Format / Mode / Import / Clear"},
        {id:"BOTMENU:AUTOMATION",title:"⚙️ AUTO REPLY",description:"Thank You / Shayari reply / Group selection"},
        {id:"BOTMENU:GROUPS",title:"🛡️ GROUP SECURITY",description:"AntiLink / Welcome / Custom message"},
        {id:"BOTMENU:MEMBERS",title:"👥 MEMBER TOOLS",description:"Inactive / 0 POST / Warnings"},
        {id:"BOTMENU:ANALYTICS",title:"📊 GROUP ANALYTICS",description:"Messages / Links / Group activity"},
        {id:"BOTMENU:IMPORT",title:"🌐 WEB IMPORT",description:"Website sources / Import status"},
        {id:"BOTMENU:MEDIA",title:"⬇️ MEDIA ACCESS",description:"Owner / Public download controls"},
        {id:"BOTMENU:WATERMARK",title:"💧 WATERMARK",description:"Change photo watermark"},
        {id:"BOTMENU:STATUS",title:"✨ BOT STATUS",description:"Connection / Queue / Posting progress"}
      ];
      const menus = {
        home:{text:"✦ PRADEEP KMT BOT ✦\nPREMIUM CONTROL CENTER\n\nअपने Dashboard के फीचर्स यहाँ से कंट्रोल करें।",title:"✦ MAIN CONTROL ✦",buttonText:"OPEN CONTROL CENTER",rows:homeRows},
        posting:{text:"📸 PHOTO POSTING CONTROL\n\nPosting: "+(caption.enabled?"ON":"OFF")+"  •  Gap: "+caption.postingGapSeconds+" sec\nSelected groups: "+caption.photoTargetGroupIds.length+"\nQueue: "+caption.photoQueueCount, title:"PHOTO POSTING",buttonText:"POSTING CONTROL",rows:[
          {id:"BOTMENU:START",title:"▶️ START POSTING",description:"Selected groups में queued photos भेजें"},
          {id:"BOTMENU:STOP",title:"⏹️ STOP POSTING",description:"अगली पोस्ट रोकें"},
          {id:"BOTMENU:CAPTION_TOGGLE",title:"📝 CAPTION ON / OFF",description:"अभी "+(caption.enabled?"ON":"OFF")},
          {id:"BOTMENU:PICKER:photo:0",title:"🎯 SELECT POSTING GROUPS",description:"हर ग्रुप को अलग ON/OFF करें"},
          ...[3,6,9,12].map(n=>({id:"BOTMENU:GAP_"+n,title:"⏱️ GAP "+n+" SECONDS",description:n===caption.postingGapSeconds?"अभी चुना हुआ":"Posting interval सेट करें"})),
          {id:"BOTMENU:CLEAR_QUEUE",title:"🗑️ CLEAR PHOTO QUEUE",description:"Queued photos हटाएँ"},
          {id:"BOTMENU:HOME",title:"⬅️ MAIN MENU",description:"मुख्य मेन्यू"}
        ]},
        shayari:{text:"✍️ SHAYARI & CAPTION STUDIO\n\nCaption mode: "+(globalSettings.photoCaptionModeByOwner?.[ownerKey]||"shayari")+"\nSaved Shayari: "+caption.shayariCount+" • Jokes: "+caption.jokesCount,title:"CAPTION STUDIO",buttonText:"SHAYARI OPTIONS",rows:[
          {id:"BOTMENU:FORMAT_B",title:"𝐁 BOLD FORMAT",description:"पूरी शायरी Bold"},
          {id:"BOTMENU:FORMAT_I",title:"𝑰 ITALIC FORMAT",description:"पूरी शायरी Italic"},
          {id:"BOTMENU:FORMAT_Q",title:"❝ QUOTE FORMAT",description:"Quote style"},
          {id:"BOTMENU:MODE_SHAYARI",title:"🌙 SHAYARI MODE",description:"Photo पर शायरी"},
          {id:"BOTMENU:MODE_JOKES",title:"😄 JOKES MODE",description:"Photo पर jokes"},
          {id:"BOTMENU:IMPORT_SHAYARI",title:"📥 IMPORT SHAYARI",description:"अगले संदेश में शायरी भेजें"},
          {id:"BOTMENU:CLEAR_SHAYARI",title:"🗑️ CLEAR SAVED SHAYARI",description:"Confirmation के बाद हटाएँ"},
          {id:"BOTMENU:HOME",title:"⬅️ MAIN MENU",description:"मुख्य मेन्यू"}
        ]},
        automation:{text:"⚙️ AUTO REPLY CONTROL\n\nThank You: "+(thankYou.enabled?"ON":"OFF")+" • Groups: "+thankYou.groupIds.length+"\nShayari Reply: "+(shayariReply.enabled?"ON":"OFF")+" • Groups: "+shayariReply.groupIds.length,title:"AUTO REPLY",buttonText:"AUTOMATION OPTIONS",rows:[
          {id:"BOTMENU:THANKYOU_TOGGLE",title:"🙏 THANK YOU ON / OFF",description:"अभी "+(thankYou.enabled?"ON":"OFF")},
          {id:"BOTMENU:PICKER:thankyou:0",title:"🎯 THANK YOU GROUPS",description:"Reply किन groups में चले"},
          {id:"BOTMENU:SHAYARI_REPLY_TOGGLE",title:"✍️ SHAYARI REPLY ON / OFF",description:"अभी "+(shayariReply.enabled?"ON":"OFF")},
          {id:"BOTMENU:PICKER:shayari:0",title:"🎯 SHAYARI REPLY GROUPS",description:"Reply किन groups में चले"},
          {id:"BOTMENU:HOME",title:"⬅️ MAIN MENU",description:"मुख्य मेन्यू"}
        ]},
        groups:{text:"🛡️ GROUP SECURITY\nहर group की AntiLink और Welcome सेटिंग अलग-अलग नियंत्रित करें।",title:"GROUP SECURITY",buttonText:"SELECT GROUP",rows:[
          ...groups.slice(0,7).map((g,i)=>({id:"BOTMENU:GROUP:"+Buffer.from(g.id).toString("base64url"),title:(g.name||"Group "+(i+1)).slice(0,24),description:"AntiLink "+(settings[g.id]?.antilink?"ON":"OFF")+" • Welcome "+(settings[g.id]?.welcome?"ON":"OFF")})),
          ...(groups.length>7?[{id:"BOTMENU:GROUPPAGE:"+((Number(globalSettings.menuSecurityPage)||0)+1),title:"➡️ MORE GROUPS",description:"अगले groups"}]:[]),
          {id:"BOTMENU:HOME",title:"⬅️ MAIN MENU",description:"मुख्य मेन्यू"}
        ]},
        media:{text:"⬇️ MEDIA ACCESS\nOwner download: "+(media.ownerEnabled?"ON":"OFF")+"\nPublic download: "+(media.publicEnabled?"ON":"OFF"),title:"MEDIA ACCESS",buttonText:"MEDIA SETTINGS",rows:[
          {id:"BOTMENU:MEDIA_OWNER",title:"👤 OWNER DOWNLOAD",description:"Toggle owner access"},
          {id:"BOTMENU:MEDIA_PUBLIC",title:"🌐 PUBLIC DOWNLOAD",description:"Toggle public access"},
          {id:"BOTMENU:HOME",title:"⬅️ MAIN MENU",description:"मुख्य मेन्यू"}
        ]},
        picker:{text:"🎯 "+({photo:"PHOTO POSTING GROUPS",thankyou:"THANK YOU REPLY GROUPS",shayari:"SHAYARI REPLY GROUPS"}[extra]||"GROUP SELECTOR")+"\nएक बार में एक group चुनें और नीचे Send दबाएँ। सूची फिर आएगी; पहले चुने हुए groups ✓ बने रहेंगे। जितने चाहें groups चुन सकते हैं।",title:"GROUP SELECTOR",buttonText:"SELECT GROUP",rows:(()=>{
          const page=Number(globalSettings.menuGroupPage||0);
          const startAt=page*7;
          const selected=extra==="photo"?caption.photoTargetGroupIds:extra==="thankyou"?thankYou.groupIds:shayariReply.groupIds;
          const items=groups.slice(startAt,startAt+7).map((g,i)=>({id:"BOTMENU:PICK:"+extra+":"+Buffer.from(g.id).toString("base64url"),title:(selected.includes(g.id)?"✅ ":"▫️ ")+(g.name||"Group "+(startAt+i+1)).slice(0,20),description:selected.includes(g.id)?"Selected — tap to turn OFF":"Not selected — tap to turn ON"}));
          if(startAt>0)items.push({id:"BOTMENU:PICKPAGE:"+extra+":"+(page-1),title:"⬅️ PREVIOUS GROUPS",description:"पिछले groups"});
          if(startAt+7<groups.length)items.push({id:"BOTMENU:PICKPAGE:"+extra+":"+(page+1),title:"➡️ NEXT GROUPS",description:"अगले groups"});
          items.push({id:"BOTMENU:"+({photo:"POSTING",thankyou:"AUTOMATION",shayari:"AUTOMATION"}[extra]||"HOME"),title:"↩️ BACK",description:"पिछले मेन्यू पर लौटें"});
          return items;
        })()},
        group:{text:"🛡️ "+(groups.find(g=>g.id===extra)?.name||"GROUP SETTINGS")+"\nSecurity controls",title:"GROUP SETTINGS",buttonText:"GROUP OPTIONS",rows:[
          {id:"BOTMENU:TOGGLE:antilink:"+Buffer.from(extra).toString("base64url"),title:"🔗 ANTILINK "+(settings[extra]?.antilink?"ON":"OFF"),description:"इस group में link control"},
          {id:"BOTMENU:TOGGLE:welcome:"+Buffer.from(extra).toString("base64url"),title:"👋 WELCOME "+(settings[extra]?.welcome?"ON":"OFF"),description:"नए members का स्वागत"},
          {id:"BOTMENU:WELCOME_TEXT:"+Buffer.from(extra).toString("base64url"),title:"📝 WELCOME MESSAGE",description:"Custom welcome text बदलें"},
          {id:"BOTMENU:GROUPS",title:"⬅️ GROUP LIST",description:"दूसरा group चुनें"},
          {id:"BOTMENU:HOME",title:"🏠 MAIN MENU",description:"मुख्य मेन्यू"}
        ]}
      };
      const menu=menus[page]||menus.home;
      await sendWhatsAppDropdown(sock,notifyJid,{text:menu.text,title:menu.title,buttonText:menu.buttonText,footer:"PRADEEP KMT BOT  •  PREMIUM CONTROL",ai:false,sections:[{title:menu.title,rows:menu.rows.slice(0,10)}]});
    }
    if (text.startsWith("BOTMENU:")) {
      const action=text.slice("BOTMENU:".length).trim();
      try {
        if(action==="HOME") await sendOwnerMenu("home");
        else if(action==="POSTING") await sendOwnerMenu("posting");
        else if(action==="SHAYARI") await sendOwnerMenu("shayari");
        else if(action==="AUTOMATION") await sendOwnerMenu("automation");
        else if(action==="GROUPS") await sendOwnerMenu("groups");
        else if(action==="MEDIA") await sendOwnerMenu("media");
        else if(action==="MEMBERS"||action==="ANALYTICS"||action==="IMPORT") await sock.sendMessage(notifyJid,{text:"यह विभाग अगली build में जोड़ा जाएगा। अभी इसके सभी controls Dashboard में उपलब्ध हैं।"});
        else if(action.startsWith("PICKER:")) { const [,kind,p]=action.split(":"); globalSettings.menuGroupPage=Number(p)||0; await sendOwnerMenu("picker",kind); }
        else if(action.startsWith("PICKPAGE:")) { const [,kind,p]=action.split(":"); globalSettings.menuGroupPage=Math.max(0,Number(p)||0); await sendOwnerMenu("picker",kind); }
        else if(action.startsWith("PICK:")) {
          const [,kind,encoded]=action.split(":"); const groupId=Buffer.from(encoded,"base64url").toString("utf8");
          const available=await getGroups(); if(!available.some(g=>g.id===groupId)) throw new Error("Group अब उपलब्ध नहीं है।");
          if(kind==="photo"){const ids=getPhotoCaptionSettings().photoTargetGroupIds;updatePhotoTargetGroups(ids.includes(groupId)?ids.filter(x=>x!==groupId):[...ids,groupId]);}
          else if(kind==="thankyou"){const c=getThankYouSettings();updateThankYouSettings(c.enabled,c.groupIds.includes(groupId)?c.groupIds.filter(x=>x!==groupId):[...c.groupIds,groupId]);}
          else if(kind==="shayari"){const c=getShayariReplySettings();updateShayariReplySettings(c.enabled,c.groupIds.includes(groupId)?c.groupIds.filter(x=>x!==groupId):[...c.groupIds,groupId]);}
          else throw new Error("Unknown group selection");
          await sendOwnerMenu("picker",kind);
        }
        else if(action.startsWith("GROUPPAGE:")) { const p=Number(action.split(":")[1])||0; globalSettings.menuSecurityPage=Math.max(0,p); await sendOwnerMenu("groups"); }
        else if(action==="START"){const result=await dashboardPhotoPostTrigger();await sock.sendMessage(notifyJid,{text:"✅ Posting start request भेजा गया। Queue: "+(result?.queued??photoPool.length)});await sendOwnerMenu("posting");}
        else if(action==="STOP"){await dashboardPhotoPostStopTrigger();await sock.sendMessage(notifyJid,{text:"⏹️ Posting stop request भेजा गया।"});await sendOwnerMenu("posting");}
        else if(action.startsWith("FORMAT_")){const f=({FORMAT_B:"bold",FORMAT_I:"italic",FORMAT_Q:"quote"})[action];if(!f)throw new Error("Invalid format");globalSettings.shayariFormatByOwner||={};globalSettings.shayariFormatByOwner[ownerKey]=f;saveSettings();await sendOwnerMenu("shayari");}
        else if(action==="MODE_SHAYARI"||action==="MODE_JOKES"){globalSettings.photoCaptionModeByOwner[ownerKey]=action==="MODE_JOKES"?"jokes":"shayari";saveSettings();await sendOwnerMenu("shayari");}
        else if(action==="CAPTION_TOGGLE"){updatePhotoCaptionEnabled(!getPhotoCaptionSettings().enabled);await sendOwnerMenu("posting");}
        else if(action.startsWith("GAP_")){updatePhotoPostingGap(Number(action.slice(4)));await sendOwnerMenu("posting");}
        else if(action==="CLEAR_QUEUE"){await sock.sendMessage(notifyJid,{text:"⚠️ पुष्टि के लिए CLEAR QUEUE लिखें।"});}
        else if(action==="IMPORT_SHAYARI"){await sock.sendMessage(notifyJid,{text:"📥 अगला संदेश अपनी शायरी भेजें।"});}
        else if(action==="CLEAR_SHAYARI"){await sock.sendMessage(notifyJid,{text:"⚠️ पुष्टि के लिए CLEAR SHAYARI लिखें।"});}
        else if(action==="THANKYOU_TOGGLE"){const c=getThankYouSettings();updateThankYouSettings(!c.enabled,c.groupIds);await sendOwnerMenu("automation");}
        else if(action==="SHAYARI_REPLY_TOGGLE"){const c=getShayariReplySettings();updateShayariReplySettings(!c.enabled,c.groupIds);await sendOwnerMenu("automation");}
        else if(action==="MEDIA_OWNER"||action==="MEDIA_PUBLIC"){const key=action==="MEDIA_OWNER"?"ownerEnabled":"publicEnabled";updateMediaAccess(key,!getMediaAccess()[key]);await sendOwnerMenu("media");}
        else if(action.startsWith("GROUP:")){const id=Buffer.from(action.slice(6),"base64url").toString("utf8");if(!(await getGroups()).some(g=>g.id===id))throw new Error("Group not found");await sendOwnerMenu("group",id);}
        else if(action.startsWith("TOGGLE:")){const [,key,encoded]=action.split(":");const id=Buffer.from(encoded,"base64url").toString("utf8");if(!["antilink","welcome"].includes(key)||!id.endsWith("@g.us"))throw new Error("Invalid group setting");updateSetting(id,key,!settings[id]?.[key]);await sendOwnerMenu("group",id);}
        else if(action.startsWith("WELCOME_TEXT:")){const id=Buffer.from(action.slice(13),"base64url").toString("utf8");globalSettings.pendingMenuInput={ownerKey,type:"welcome",groupId:id};await sock.sendMessage(notifyJid,{text:"📝 अब अगला संदेश इस group का नया Welcome Message होगा (1500 अक्षर तक)।"});}
        else if(action==="WATERMARK"){await sock.sendMessage(notifyJid,{text:"💧 नया watermark सेट करने के लिए भेजें:\nWATERMARK\nआपका नया watermark"});}
        else if(action==="STATUS"){const p=getPhotoPostingProgress();await sock.sendMessage(notifyJid,{text:"✨ BOT STATUS\nConnection: "+connectionStatus+"\nPosting: "+p.status+"\nQueue: "+photoPool.length+"\nProgress: "+p.sent+"/"+p.total+"\n"+(p.message||"")});await sendOwnerMenu("home");}
        else await sendOwnerMenu("home");
      } catch(e){await sock.sendMessage(notifyJid,{text:"❌ Action नहीं हुई: "+(e?.message||e)});}
      return true;
    }

    // One-letter self-chat commands select the format for future photo shayari.
    const formatCommands = { B: "bold", I: "italic", Q: "quote" };
    if (text.length === 1 && Object.prototype.hasOwnProperty.call(formatCommands, text.toUpperCase())) {
      globalSettings.shayariFormatByOwner ||= {};
      const selectedFormat = formatCommands[text.toUpperCase()];
      globalSettings.shayariFormatByOwner[ownerKey] = selectedFormat;
      saveSettings();
      const formatNames = { bold: "Bold", italic: "Italic", quote: "Quote" };
      await sock.sendMessage(notifyJid, { text: "✅ Shayari format एक्टिव: " + formatNames[selectedFormat] + "\nअब आगे की फोटो शायरी इसी स्टाइल में जाएगी।" });
      return true;
    }

    if (/^WATERMARK\s*$/i.test(text)) {
      await sock.sendMessage(notifyJid, { text: "अपना watermark सेट करने के लिए इस format में भेजें:\nWATERMARK\nआपका watermark" });
      return true;
    }
    const watermarkMatch = text.match(/^WATERMARK\s*\n([\s\S]+)$/i);
    if (watermarkMatch) {
      const nextWatermark = watermarkMatch[1].trim();
      if (!nextWatermark || nextWatermark.length > 300) {
        await sock.sendMessage(notifyJid, { text: "❌ Watermark खाली नहीं हो सकता और 300 अक्षरों से अधिक नहीं होना चाहिए।" });
        return true;
      }
      globalSettings.watermark = nextWatermark;
      saveSettings();
      await sock.sendMessage(notifyJid, { text: "✅ Watermark अपडेट हो गया। नया watermark:\n\n" + nextWatermark });
      return true;
    }

    if (/^CLEAR QUEUE$/i.test(text)) {
      const removed = clearQueuedPhotos();
      photoPool = globalSettings.shayariPhotoPools[ownerKey] ||= [];
      await sock.sendMessage(notifyJid, { text: "🗑️ Photo Queue साफ़ हो गई। हटाई गई फोटो: " + removed });
      return true;
    }
    if (/^CLEAR SHAYARI$/i.test(text)) {
      const removed = clearSavedShayari();
      await sock.sendMessage(notifyJid, { text: "🗑️ Saved Shayari हटाई गई: " + removed });
      return true;
    }
    const saveMatch=text.match(/^SAVE\s+(SHAYARI|JOKES)\s*\n([\s\S]+)$/i);
    const headingLine = /^\s*\*{0,2}\s*(?:SHAYARI\s*)?\d{1,3}\s*\*{0,2}(?:\s+[\p{Extended_Pictographic}\uFE0F\u200D]+)?\s*$/u;
    const hasShayariBlocks = text.split(/\r?\n/).some(line => /^\s*\*{0,2}\s*SHAYARI\s+\d{1,3}\s*\*{0,2}/iu.test(line));
    const numberedShayari = text.split(/\r?\n/).some(line => headingLine.test(line));
    if(saveMatch||hasShayariBlocks||numberedShayari){
      const kind=saveMatch?saveMatch[1].toLowerCase():"shayari";
      const raw=saveMatch?saveMatch[2]:text;
      let entries;
      if(saveMatch){
        entries=raw.split(/\r?\n\s*(?:---+|[━─═_]{3,})\s*\r?\n/).map(x=>x.trim()).filter(Boolean);
      } else {
        entries = parseNumberedShayariBlocks(raw).entries.map(entry => entry.text);
      }
      if(!entries.length){
        await sock.sendMessage(notifyJid,{text:"शायरी/जोक्स सेव करने के लिए SHAYARI 01 🌙 जैसे हेडिंग लगाएँ या हर रचना के बीच अलग लाइन में --- लगाएँ।"});
        return true;
      }
      const list=globalSettings.savedPhotoCaptions[kind] ||= [];
      for(const entry of entries)list.push(entry);
      saveSettings();
      await sock.sendMessage(notifyJid,{text:"✅ "+kind.toUpperCase()+" में "+entries.length+" रचनाएँ ऐड हो गईं। कुल सेव: "+list.length+"। आपकी भेजी हुई कोई रचना डुप्लीकेट कहकर हटाई नहीं गई।"});
      return true;
    }
    async function postQueuedPhotos() {
      if (pendingPhotoPosts.has(ownerKey) || photoPool.length === 0) return;
      pendingPhotoPosts.set(ownerKey, true);
      let sentCount = 0;
      let rateLimitRetryDelay = 0;
      let rateLimitHit = false;
      const progressStartedAt = Date.now();
      photoPostingProgress = { status: "preparing", startedAt: progressStartedAt, finishedAt: null, total: 0, sent: 0, remaining: 0, elapsedMs: 0, etaMs: null, groups: [], message: "चुने हुए ग्रुप और फोटो तैयार किए जा रहे हैं…" };
      try {
        const kind = globalSettings.photoCaptionModeByOwner[ownerKey] || "shayari";
        const captions = (globalSettings.savedPhotoCaptions[kind] || []).filter(c => typeof c === "string" && c.trim());
        const pairCount = photoPool.length;
        if (captions.length === 0) {
          await sock.sendMessage(notifyJid, { text: "❌ अभी कोई शायरी/जोक सेव नहीं है। पहले Dashboard या Self-chat से रचनाएँ जोड़ें। आपकी फोटो सुरक्षित हैं।" });
          return;
        }
        photoPostingProgress.total = pairCount;
        photoPostingProgress.remaining = pairCount;
        photoPostingProgress.message = "फोटो की कतार मिल गई है; WhatsApp ग्रुप लोड हो रहे हैं…";
        console.log("[Photo Posting] Queue ready:", { ownerKey, photos: pairCount, captions: captions.length });
        // Avoid leaving the tracker stuck forever if WhatsApp group metadata does not respond.
        let groupFetchTimer;
        let groups;
        try {
          const listedGroups = await Promise.race([
            getGroups(),
            new Promise((_, reject) => { groupFetchTimer = setTimeout(() => reject(new Error("WhatsApp से ग्रुप सूची 20 सेकंड में नहीं मिली। कनेक्शन जाँचकर दोबारा कोशिश करें।")), 20000); })
          ]);
          groups = Object.fromEntries(listedGroups.map(group => [group.id, { subject: group.name || group.id }]));
        } finally { if (groupFetchTimer) clearTimeout(groupFetchTimer); }
        let selectedIds = [...new Set(Array.isArray(globalSettings.photoTargetGroupIds) ? globalSettings.photoTargetGroupIds : [])];
        if (!selectedIds.length) {
          await sock.sendMessage(notifyJid, { text: "Dashboard में Photo Posting Groups चुनकर Save करें। अभी कोई ग्रुप चुना नहीं गया है; फोटो कतार में सुरक्षित हैं।" });
          return;
        }
        const availableGroupIds = new Set(Object.keys(groups));
        selectedIds = selectedIds.filter(id => availableGroupIds.has(id));
        if (!selectedIds.length) {
          await sock.sendMessage(notifyJid, { text: "चुने गए ग्रुप इस WhatsApp अकाउंट में उपलब्ध नहीं हैं। फोटो कतार में सुरक्षित हैं।" });
          return;
        }
        let selectedGroups = selectedIds.map(id => [id, groups[id]]);
        const destinationNames = selectedGroups.map(([id, group]) => group.subject || id);
        photoPostingProgress.message = "ग्रुप मिल गए हैं; फोटो फाइलें तैयार की जा रही हैं…";
        console.log("[Photo Posting] Selected groups:", destinationNames);
        // Randomize the entire photo queue so posting never follows import/number order.
        // Queue entries are still consumed only after every selected group accepts delivery.
        const batch = photoPool.slice();
        for (let i = batch.length - 1; i > 0; i--) {
          const j = crypto.randomInt(i + 1);
          [batch[i], batch[j]] = [batch[j], batch[i]];
        }
        // Randomly draw from the FULL saved collection, not the first imported batch or numeric order.
        // Each saved caption is used once per shuffled cycle; if the photo queue is longer,
        // start another shuffled cycle and avoid repeating the previous cycle's last caption first.
        const chosen = [];
        let previousCaption = null;
        while (chosen.length < pairCount && chosen.length < captions.length) {
          const cycle = captions.slice();
          for (let i = cycle.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [cycle[i], cycle[j]] = [cycle[j], cycle[i]];
          }
          if (cycle.length > 1 && previousCaption !== null && cycle[0] === previousCaption) {
            const swapIndex = 1 + Math.floor(Math.random() * (cycle.length - 1));
            [cycle[0], cycle[swapIndex]] = [cycle[swapIndex], cycle[0]];
          }
          const take = Math.min(cycle.length, pairCount - chosen.length);
          chosen.push(...cycle.slice(0, take));
          previousCaption = chosen[chosen.length - 1];
        }
        // Never reuse a Shayari in the same run: unmatched photos stay queued for the next import.
        if (batch.length > chosen.length) batch.splice(chosen.length);
        const dashboardImportedSet = new Set(Array.isArray(globalSettings.dashboardImportedPhotos) ? globalSettings.dashboardImportedPhotos : []);
        // Prepare lightweight metadata only. Do not decode/read all 222 images
        // concurrently: that can stall or exhaust memory on Android/Termux.
        // Baileys receives the original file bytes and their matching MIME type.
        const prepared = batch.map((filename, i) => {
          const filePath = path.join("./shayari_photos", filename);
          if (!fs.existsSync(filePath)) throw new Error("Saved photo file is missing: " + filename);
          // Keep the shayari text only. Watermark is appended at actual send time
          // so an update received during an active posting run applies immediately
          // to the next photo/group delivery without stopping or restarting.
          const caption = chosen[i].split(/\r?\n/).map(line => { const clean = line.trim().replace(/\*/g, "").replace(/^_+|_+$/g, "").trim(); return clean ? "_" + clean + "_" : ""; }).join("\n");
          const lowerName = filename.toLowerCase();
          const mime = lowerName.endsWith(".png") ? "image/png" : lowerName.endsWith(".webp") ? "image/webp" : "image/jpeg";
          return { filename, filePath, mime, caption, originalCaption: chosen[i] };
        });
        globalSettings.photoDeliveryProgress ||= {};
        let totalDeliveries = prepared.length * selectedGroups.length;
        const initialGroupCounts = selectedGroups.map(([id, group]) => ({ id, name: group.subject || id, sent: prepared.reduce((n, item) => n + ((globalSettings.photoDeliveryProgress[item.filename] || []).includes(id) ? 1 : 0), 0), total: prepared.length }));
        const alreadySent = initialGroupCounts.reduce((n, group) => n + group.sent, 0);
        photoPostingProgress = { status: "sending", startedAt: progressStartedAt, finishedAt: null, total: totalDeliveries, sent: alreadySent, remaining: Math.max(0, totalDeliveries - alreadySent), elapsedMs: Date.now() - progressStartedAt, etaMs: null, groups: initialGroupCounts, message: "तैयारी पूरी; फोटो चुने हुए ग्रुपों में भेजी जा रही हैं…" };
        console.log("[Photo Posting] Sending started:", { totalDeliveries, alreadySent, photos: prepared.length, groups: selectedGroups.length });
        console.log("STRICT dashboard photo destinations:", selectedGroups.map(([id, group]) => ({ id, name: group.subject || id })));
        postingLoop: for (const item of prepared) {
          if (photoPostStopRequests.has(ownerKey)) break postingLoop;
          // Read the latest saved group selection while the current posting run is active.
          // Newly selected groups receive the remaining queued photos without restarting.
          const latestSelectedIds = [...new Set(Array.isArray(globalSettings.photoTargetGroupIds) ? globalSettings.photoTargetGroupIds : [])];
          const liveGroupList = await getGroups();
          const liveGroups = new Map(liveGroupList.map(group => [group.id, { subject: group.name || group.id }]));
          selectedGroups = latestSelectedIds.filter(id => liveGroups.has(id)).map(id => [id, liveGroups.get(id)]);
          for (const [id, group] of selectedGroups) {
            if (!photoPostingProgress.groups.some(entry => entry.id === id)) {
              photoPostingProgress.groups.push({ id, name: group.subject || id, sent: 0, total: prepared.length });
            }
          }
          const delivered = new Set(globalSettings.photoDeliveryProgress[item.filename] || []);
          // Convert each source photo once, then reuse the JPEG for all selected groups.
          // Previously ffmpeg ran once per group, adding avoidable delay for 5+ groups.
          const convertedPath = item.filePath + ".wa-preview.jpg";
          totalDeliveries = Math.max(totalDeliveries, photoPostingProgress.sent + Math.max(0, prepared.length - prepared.indexOf(item)) * selectedGroups.length);
          photoPostingProgress.total = Math.max(photoPostingProgress.total, totalDeliveries);
          try {
            await execFileAsync("ffmpeg", [
              "-y", "-i", item.filePath,
              "-frames:v", "1",
              "-q:v", "2",
              "-f", "image2",
              convertedPath
            ], { timeout: 60000, maxBuffer: 2 * 1024 * 1024 });
            const imageBuffer = fs.readFileSync(convertedPath);
            if (!imageBuffer.length) throw new Error("Converted photo is empty: " + item.filename);
            for (const [groupId, targetGroup] of selectedGroups) {
              if (photoPostStopRequests.has(ownerKey)) break postingLoop;
              if (delivered.has(groupId)) continue;
              // Read the saved dashboard gap before every next delivery so it can be changed while posting is active.
              const liveGapSeconds = [3, 6, 9, 12].includes(Number(settings.__global?.photoCaption?.postingGapSeconds)) ? Number(settings.__global.photoCaption.postingGapSeconds) : 3;
              if (sentCount > 0) await new Promise(resolve => setTimeout(resolve, liveGapSeconds * 1000));
              if (photoPostStopRequests.has(ownerKey)) break postingLoop;
              console.log("[Photo Posting] Sending normalized JPEG:", { filename: item.filename, bytes: imageBuffer.length, group: targetGroup.subject || groupId });
              // Resolve the latest watermark immediately before every delivery.
              // A self-chat WATERMARK update is persisted in shared settings, so the
              // next group/photo in this same run automatically uses the new value.
              const activeFormat = globalSettings.shayariFormatByOwner?.[ownerKey] || "italic";
              const liveCaption = item.originalCaption.split(/\r?\n/).map(line => {
                const clean = line.trim().replace(/^>+\s*/, "").replace(/\*/g, "").replace(/^_+|_+$/g, "").trim();
                if (!clean) return "";
                if (activeFormat === "bold") return "*" + clean + "*";
                const highlighted = smartHighlightShayariLine(clean);
                if (activeFormat === "quote") return "> " + highlighted;
                return "_" + highlighted + "_";
              }).join("\n") + "\n\n\n" + getWatermarkText();
              const sendResult = await sock.sendMessage(groupId, { image: imageBuffer, mimetype: "image/jpeg", caption: liveCaption });
              const confirmedRemoteJid = sendResult?.key?.remoteJid;
              if (confirmedRemoteJid && confirmedRemoteJid !== groupId) {
                throw new Error("WhatsApp delivery target mismatch. Selected: " + groupId + "; returned: " + confirmedRemoteJid);
              }
              delivered.add(groupId);
              globalSettings.photoDeliveryProgress[item.filename] = [...delivered];
              saveSettings();
              sentCount++;
              const progressGroup = photoPostingProgress.groups.find(group => group.id === groupId);
              if (progressGroup) progressGroup.sent++;
              photoPostingProgress.sent++;
              photoPostingProgress.remaining = Math.max(0, photoPostingProgress.total - photoPostingProgress.sent);
              photoPostingProgress.elapsedMs = Date.now() - progressStartedAt;
              const averageDeliveryMs = photoPostingProgress.sent > alreadySent ? photoPostingProgress.elapsedMs / (photoPostingProgress.sent - alreadySent) : null;
              photoPostingProgress.etaMs = averageDeliveryMs === null ? null : Math.round(photoPostingProgress.remaining * averageDeliveryMs);
              photoPostingProgress.message = "फोटो चुने हुए ग्रुपों में भेजी जा रही हैं…";
              console.log("Photo delivery accepted:", { groupId, groupName: targetGroup.subject || groupId, filename: item.filename, returnedRemoteJid: confirmedRemoteJid || "not-provided" });
            }
          } finally {
            if (fs.existsSync(convertedPath)) fs.unlinkSync(convertedPath);
          }
          // Consume exactly the caption attached to this photo only after every selected group accepted it.
          // Failed/partial deliveries keep the caption available for the retry.
          const allTargetsAccepted = selectedGroups.length > 0 && selectedGroups.every(([groupId]) => delivered.has(groupId));
          if (allTargetsAccepted && typeof item.originalCaption === "string") {
            const captionLibrary = globalSettings.savedPhotoCaptions?.[kind];
            const captionIndex = Array.isArray(captionLibrary) ? captionLibrary.indexOf(item.originalCaption) : -1;
            if (captionIndex !== -1) {
              const [consumedCaption] = captionLibrary.splice(captionIndex, 1);
              globalSettings.usedSavedPhotoCaptions ||= { shayari: [], jokes: [] };
              globalSettings.usedSavedPhotoCaptions[kind] ||= [];
              globalSettings.usedSavedPhotoCaptions[kind].push({ text: consumedCaption, usedAt: Date.now(), source: "main-board" });
            }
          }
          delete globalSettings.photoDeliveryProgress[item.filename];
          const index = photoPool.indexOf(item.filename);
          if (index !== -1) photoPool.splice(index, 1);
          // Remove successfully delivered photos from the dashboard's imported/live counter too.
          // Keep failed or partially delivered photos in both the queue and counter for retry.
          if (Array.isArray(globalSettings.dashboardImportedPhotos)) {
            globalSettings.dashboardImportedPhotos = globalSettings.dashboardImportedPhotos.filter(filename => filename !== item.filename);
          }
          // Persist the reduced photo queue, live counter, and consumed caption together.
          saveSettings();
          if (fs.existsSync(item.filePath)) fs.unlinkSync(item.filePath);
        }
        if (photoPostStopRequests.has(ownerKey)) {
          photoPostingProgress.status = "stopped";
          photoPostingProgress.finishedAt = Date.now();
          photoPostingProgress.elapsedMs = photoPostingProgress.finishedAt - progressStartedAt;
          photoPostingProgress.etaMs = null;
          photoPostingProgress.message = "आपके कहने पर पोस्टिंग रोक दी गई। बाकी फोटो कतार में सुरक्षित हैं।";
        } else {
        photoPostingProgress.status = "completed";
        photoPostingProgress.finishedAt = Date.now();
        photoPostingProgress.elapsedMs = photoPostingProgress.finishedAt - progressStartedAt;
        photoPostingProgress.remaining = 0;
        photoPostingProgress.etaMs = 0;
        photoPostingProgress.message = "सभी चुनी हुई पोस्टिंग पूरी हो गई।";
        await sock.sendMessage(notifyJid, { text: "✅ PHOTO POSTING पूरी हो गई।\n\nसफल पोस्ट: " + sentCount + " / " + totalDeliveries + "\nफोटो: " + prepared.length + "\nग्रुप: " + selectedGroups.length + "\n\nचुने गए ग्रुप: " + destinationNames.join("、 ") + "\nहर फोटो पर अलग सेव की हुई " + (kind === "shayari" ? "शायरी" : "जोक") + " लगाई गई।" });
        }
      } catch (e) {
        const errorText = String(e?.message || e || "");
        const isRateLimit = /rate.?over.?limit|too many requests|rate.?limit/i.test(errorText);
        console.error("Automatic group photo post failed:", errorText);
        if (isRateLimit) {
          rateLimitHit = true;
          photoPostingProgress.status = "paused";
          photoPostingProgress.elapsedMs = Date.now() - progressStartedAt;
          photoPostingProgress.etaMs = null;
          photoPostingProgress.remaining = Math.max(0, photoPostingProgress.total - photoPostingProgress.sent);
          photoPostingProgress.message = "WhatsApp ने अस्थायी rate limit लौटाई है। बाकी फोटो सुरक्षित हैं; WhatsApp की अनुमति मिलने पर Dashboard से एक बार फिर कोशिश करें।";
          // Do not invent an escalating local cooldown or repeatedly retry against
          // a WhatsApp server-side restriction. Keep the queue and wait for owner action.
          if (globalSettings.photoRateLimitBackoffMs) delete globalSettings.photoRateLimitBackoffMs[ownerKey];
          if (globalSettings.photoRateLimitRetryAt) delete globalSettings.photoRateLimitRetryAt[ownerKey];
          rateLimitRetryDelay = 0;
          saveSettings();
          try {
            await sock.sendMessage(notifyJid, { text: "WhatsApp ने फोटो भेजने पर अस्थायी रोक लौटाई है। बाकी फोटो सुरक्षित हैं। Bot अब बार-बार अपने-आप retry नहीं करेगा। WhatsApp सामान्य होने पर Dashboard में POST PHOTOS एक बार दबाएँ।" });
          } catch {}
        } else {
          photoPostingProgress.status = "error";
          photoPostingProgress.elapsedMs = Date.now() - progressStartedAt;
          photoPostingProgress.etaMs = null;
          photoPostingProgress.message = "पोस्टिंग में त्रुटि आई: " + errorText;
          await sock.sendMessage(notifyJid, { text: "❌ फोटो भेजने में समस्या आई। बाकी फोटो सुरक्षित रखी गई हैं। कारण: " + errorText });
        }
      } finally {
        const wasStopped = photoPostStopRequests.has(ownerKey);
        if (wasStopped) {
          photoPostingProgress.status = "stopped";
          photoPostingProgress.finishedAt = Date.now();
          photoPostingProgress.elapsedMs = photoPostingProgress.finishedAt - progressStartedAt;
          photoPostingProgress.etaMs = null;
          photoPostingProgress.remaining = Math.max(0, photoPostingProgress.total - photoPostingProgress.sent);
          photoPostingProgress.message = "पोस्टिंग रोक दी गई। बाकी फोटो कतार में सुरक्षित हैं।";
          try { await sock.sendMessage(notifyJid, { text: "⏹️ PHOTO POSTING रुक गई।\n\nसफल पोस्ट: " + photoPostingProgress.sent + " / " + photoPostingProgress.total + "\nबाकी पोस्ट: " + photoPostingProgress.remaining + "\nबाकी फोटो कतार में सुरक्षित हैं।" }); } catch (notifyError) { console.error("[Photo Posting] Final stop notification failed:", notifyError?.message || notifyError); }
          photoPostStopRequests.delete(ownerKey);
        }
        if (photoPostingProgress.status === "preparing") {
          photoPostingProgress.status = "error";
          photoPostingProgress.finishedAt = Date.now();
          photoPostingProgress.elapsedMs = photoPostingProgress.finishedAt - progressStartedAt;
          photoPostingProgress.message = "पोस्टिंग शुरू नहीं हो पाई। ऊपर दिए गए कारण और कतार की स्थिति जाँचें।";
        }
        pendingPhotoPosts.delete(ownerKey);
        if (!wasStopped && !rateLimitHit && photoPool.length > 0 && !photoPostTimers.has(ownerKey)) {
          const remainingCaptions = (globalSettings.savedPhotoCaptions[globalSettings.photoCaptionModeByOwner[ownerKey] || "shayari"] || []).length;
          if (remainingCaptions > 0 && (sentCount > 0 || rateLimitRetryDelay > 0)) {
            const delay = rateLimitRetryDelay || 15000;
            const timer = setTimeout(() => {
              photoPostTimers.delete(ownerKey);
              postQueuedPhotos().catch(error => console.error("Queued photo retry failed:", error.message));
            }, delay);
            photoPostTimers.set(ownerKey, timer);
          }
        } else if (photoPool.length === 0 && globalSettings.photoRateLimitBackoffMs?.[ownerKey]) {
          delete globalSettings.photoRateLimitBackoffMs[ownerKey];
          if (globalSettings.photoRateLimitRetryAt) delete globalSettings.photoRateLimitRetryAt[ownerKey];
          saveSettings();
        }
      }
    }
    // Expose the same owner-only queue sender to the authenticated dashboard.
    dashboardPhotoPostTrigger = async () => {
      if (connectionStatus !== "connected") throw new Error("WhatsApp bot is not connected.");
      // Re-read the canonical queue at click time; do not trust an old array
      // reference captured before dashboard photo imports completed.
      globalSettings.shayariPhotoPools ||= {};
      photoPool = globalSettings.shayariPhotoPools[ownerKey] ||= [];
      if (!photoPool.length) throw new Error("फोटो की कतार खाली है। Dashboard से आयात की गई फोटो की सूची और WhatsApp queue में अंतर है; पेज refresh करके फिर जाँचें।");
      if (pendingPhotoPosts.has(ownerKey)) throw new Error("फोटो पोस्ट पहले से चल रही है।");
      // Ignore legacy locally-saved cooldown timestamps from older versions.
      // WhatsApp's actual rate-limit response is still handled safely in postQueuedPhotos().
      if (globalSettings.photoRateLimitRetryAt) delete globalSettings.photoRateLimitRetryAt[ownerKey];
      if (globalSettings.photoRateLimitBackoffMs) delete globalSettings.photoRateLimitBackoffMs[ownerKey];
      const timer = photoPostTimers.get(ownerKey);
      if (timer) clearTimeout(timer);
      photoPostTimers.delete(ownerKey);
      const queuedAtStart = photoPool.length;
      try {
        await sendOwnerNotice("▶️ Dashboard से PHOTO POSTING शुरू कर दी गई है।\nकतार में फोटो: " + queuedAtStart + "\nरोकने के लिए Dashboard में STOP POSTING दबाएँ।", notifyJid, "photo-post-start");
      } catch (notifyError) {
        console.error("[Photo Posting] Start notification failed on every JID:", notifyError?.message || notifyError);
      }
      // Start the sender only after acknowledging the command in personal chat.
      postQueuedPhotos().catch(error => console.error("Dashboard photo posting failed:", error.message));
      return { queued: queuedAtStart, started: true };
    };
    dashboardPhotoPostStopTrigger = async () => {
      const timer = photoPostTimers.get(ownerKey);
      if (timer) { clearTimeout(timer); photoPostTimers.delete(ownerKey); }
      if (!pendingPhotoPosts.has(ownerKey)) {
        photoPostingProgress.status = "stopped";
        photoPostingProgress.finishedAt = Date.now();
        photoPostingProgress.etaMs = null;
        photoPostingProgress.message = "अगली फोटो पोस्टिंग रोक दी गई। कतार सुरक्षित है।";
        try {
          await sendOwnerNotice("⏹️ PHOTO POSTING अभी चालू नहीं थी। STOP आदेश मिल गया है; कोई फोटो नहीं भेजी गई और कतार सुरक्षित है।", notifyJid, "photo-post-stop-idle");
        } catch (notifyError) {
          console.error("[Photo Posting] Idle stop notification failed:", notifyError?.message || notifyError);
        }
        return { stopped: true, active: false };
      }
      photoPostStopRequests.add(ownerKey);
      photoPostingProgress.status = "stopping";
      photoPostingProgress.message = "रोकने का अनुरोध मिला है; चल रही WhatsApp भेजने की प्रक्रिया पूरी होते ही अगली पोस्ट रोक दी जाएगी…";
      try {
        await sendOwnerNotice("⏹️ Dashboard से PHOTO POSTING रोकने का आदेश मिल गया है। अभी चल रही फोटो पूरी हो सकती है; उसके बाद अगली पोस्ट रोक दी जाएगी। बाकी फोटो कतार में सुरक्षित रहेंगी।", notifyJid, "photo-post-stop-active");
      } catch (notifyError) {
        console.error("[Photo Posting] Stop notification failed:", notifyError?.message || notifyError);
      }
      return { stopped: true, active: true };
    };

    if (!getPhotoCaptionSettings().enabled) return false;

    if (/^(SHAYARI|शायरी|JOKES|JOKE|जोक्स|चुटकुले)$/i.test(text)) {
      const kind = /^(JOKES|JOKE|जोक्स|चुटकुले)$/i.test(text) ? "jokes" : "shayari";
      globalSettings.photoCaptionModeByOwner[ownerKey] = kind;
      saveSettings();
      await sock.sendMessage(notifyJid, { text: "✅ " + (kind === "shayari" ? "शायरी" : "जोक्स") + " मोड चालू है। फोटो भेजने के बाद 2 सेकंड रुकें या सभी फोटो भेजकर POST PHOTOS लिखें। हर फोटो पर एक अलग रचना लगेगी।" });
      return true;
    }

    const retryPhotoPost = /^POST\s+PHOTOS$/i.test(text);
    if (retryPhotoPost) {
      // Clear legacy local cooldown state; do not impose an invented waiting timer.
      if (globalSettings.photoRateLimitRetryAt) delete globalSettings.photoRateLimitRetryAt[ownerKey];
      if (globalSettings.photoRateLimitBackoffMs) delete globalSettings.photoRateLimitBackoffMs[ownerKey];
      saveSettings();
      const timer = photoPostTimers.get(ownerKey);
      if (timer) clearTimeout(timer);
      photoPostTimers.delete(ownerKey);
      if (!photoPool.length) {
        await sock.sendMessage(notifyJid, { text: "अभी फोटो की कतार खाली है। पहले फोटो भेजें।" });
        return true;
      }
      await postQueuedPhotos();
      return true;
    }
    if (imageMessage) {
      try {
        const originalBuffer = await downloadMediaMessage(msg, "buffer", {}, { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage });
        if (!Buffer.isBuffer(originalBuffer) || originalBuffer.length > 12 * 1024 * 1024) {
          await sock.sendMessage(notifyJid, { text: "फोटो 12 MB से कम होनी चाहिए।" });
          return true;
        }
        // Keep the original image bytes and extension; do not require native image libraries on Android.
        const ext = imageMessage.mimetype === "image/png" ? ".png" : imageMessage.mimetype === "image/webp" ? ".webp" : ".jpg";
        fs.mkdirSync("./shayari_photos", { recursive: true });
        const filename = ownerKey.replace(/[^a-zA-Z0-9]/g, "_") + "_" + Date.now() + "_" + photoPool.length + ext;
        fs.writeFileSync(path.join("./shayari_photos", filename), originalBuffer);
        // Keep a separate persistent copy for replying to members, even after
        // the normal posting queue consumes and deletes its working photo.
        const replyLibraryDir = "./shayari_reply_photos";
        fs.mkdirSync(replyLibraryDir, { recursive: true });
        const replyLibraryName = ownerKey.replace(/[^a-zA-Z0-9]/g, "_") + "_" + Date.now() + "_" + crypto.randomUUID() + ext;
        fs.writeFileSync(path.join(replyLibraryDir, replyLibraryName), originalBuffer);
        globalSettings.shayariReplyPhotoLibrary ||= {};
        globalSettings.shayariReplyPhotoLibrary[ownerKey] ||= [];
        globalSettings.shayariReplyPhotoLibrary[ownerKey].push(replyLibraryName);
        if (globalSettings.shayariReplyPhotoLibrary[ownerKey].length > 300) {
          const expired = globalSettings.shayariReplyPhotoLibrary[ownerKey].shift();
          try { fs.unlinkSync(path.join(replyLibraryDir, expired)); } catch {}
        }
        photoPool.push(filename);
        saveSettings();
      } catch (e) {
        console.error("Shayari photo save failed:", e.message);
        await sock.sendMessage(notifyJid, { text: "❌ फोटो सेव नहीं हो पाई। कृपया दोबारा भेजें।" });
        return true;
      }
      const oldTimer = photoPostTimers.get(ownerKey);
      if (oldTimer) clearTimeout(oldTimer);
      const timer = setTimeout(() => {
        photoPostTimers.delete(ownerKey);
        postQueuedPhotos().catch(error => console.error("Queued photo posting failed:", error.message));
      }, 2000);
      photoPostTimers.set(ownerKey, timer);
      return true;
    }
    return false;
  }

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;
    for (const msg of messages) {
      if (!msg.message) continue;
      const jid = msg.key.remoteJid;
      if (!jid || jid === "status@broadcast") continue;
      if (jid.endsWith("@g.us")) recordOwnGroupPost(msg, jid);
      // Sticker collection and video-to-audio sticker automation were removed.
      // Ignore sticker/video collection events; keep normal self-chat controls active.
      if (type === "append") continue;
      if (!jid.endsWith("@g.us")) {
        const selfText = messageText(msg.message);
        const selfSender = msg.key.participant || (msg.key.fromMe ? sock.user?.id : jid);
        if (await handlePhotoCaptionMessage(msg, jid, selfSender, selfText)) continue;
      }
      const text = messageText(msg.message);
      const sender = msg.key.participant || (msg.key.fromMe ? sock.user?.id : jid);
      if (!jid.endsWith("@g.us")) {
        const mediaAccess = getMediaAccess();
        const mediaAllowed = mediaAccess.publicEnabled || (msg.key.fromMe && mediaAccess.ownerEnabled);
        if (text && mediaAllowed && await handleMediaRequest(jid,sender,text)) continue;
        continue;
      }
      const command = text.toLowerCase();
      try {
        await handleThankYouMention(msg,jid,sender);
        await replyWithCollectedSticker(msg,jid);
        await replyToPhotoShayari(msg,jid);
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
          const activityAliases = await getParticipantActivityAliases(senderInfo?.phoneNumber, senderInfo?.id, senderInfo?.jid, sender);
          const activityAt = Date.now();
          group.activity ??= {};
          for (const activityJid of activityAliases) {
            group.activity[activityJid] = activityAt;
            if (group.inactiveWarnings) delete group.inactiveWarnings[activityJid];
          }
          saveSettings();
        }

        const parts = command.split(/\s+/);
        const feature = parts[0];
        const action = parts[1];
        if (["antilink", "welcome"].includes(feature)) {
          // Group chat commands are disabled: all feature settings are managed
          // privately from the dashboard. Never reply to the owner's own
          // ordinary group messages or post admin/setup notices in the group.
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
        if (group.antilink && hasLink && !senderIsAdmin) {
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
    if (id?.endsWith("@g.us") && (action === "leave" || action === "remove")) {
      const ownRaw = [sock.user?.id, sock.user?.jid, sock.user?.lid].filter(Boolean);
      const ownIds = new Set(ownRaw.map(value => jidNormalizedUser(value)));
      for (const own of [...ownIds]) {
        try {
          if (own.endsWith("@s.whatsapp.net")) {
            const lid = await sock.signalRepository?.lidMapping?.getLIDForPN?.(own);
            if (lid) ownIds.add(jidNormalizedUser(lid));
          } else if (own.endsWith("@lid")) {
            const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(own);
            if (pn) ownIds.add(jidNormalizedUser(pn));
          }
        } catch {}
      }
      let botDeparted = false;
      for (const item of (Array.isArray(participants) ? participants : [])) {
        const raw = typeof item === "string" ? item : (item?.id || item?.jid || item?.phoneNumber || item?.lid);
        if (!raw) continue;
        const participantId = jidNormalizedUser(raw);
        if (ownIds.has(participantId)) { botDeparted = true; break; }
        try {
          if (participantId.endsWith("@lid")) {
            const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(participantId);
            if (pn && ownIds.has(jidNormalizedUser(pn))) { botDeparted = true; break; }
          } else if (participantId.endsWith("@s.whatsapp.net")) {
            const lid = await sock.signalRepository?.lidMapping?.getLIDForPN?.(participantId);
            if (lid && ownIds.has(jidNormalizedUser(lid))) { botDeparted = true; break; }
          }
        } catch {}
      }
      if (botDeparted) {
        const store = getGroupPostTrackingStore();
        const entry = store[id] || ensureGroupPostTracking(id, settings[id]?.name || id);
        if (entry) {
          entry.departureStatus = action === "leave" ? "LEFT" : "REMOVE";
          entry.departureDate = getIndiaDateKey();
          entry.departureAt = Date.now();
          entry.name = settings[id]?.name || entry.name || id;
          saveSettings(); cachedGroups = null; cachedGroupsAt = 0;
        }
      }
    }
    if (id?.endsWith("@g.us") && (action === "leave" || action === "remove")) {
      const ownIds = [sock.user?.id, sock.user?.jid].filter(Boolean).map(jidNormalizedUser);
      const botDeparted = (Array.isArray(participants) ? participants : []).some(entry => {
        const rawId = typeof entry === "string" ? entry : (entry?.id || entry?.jid || entry?.phoneNumber);
        return rawId && ownIds.includes(jidNormalizedUser(rawId));
      });
      if (botDeparted) {
        const entry = ensureGroupPostTracking(id, settings[id]?.name || getGroupPostTrackingStore()[id]?.name || id);
        if (entry) {
          entry.departureStatus = action === "leave" ? "LEFT" : "REMOVE";
          entry.departureDate = getIndiaDateKey();
          entry.departureAt = Date.now();
          saveSettings(); cachedGroups = null; cachedGroupsAt = 0;
        }
      }
    }
    if (action === "add" && id?.endsWith("@g.us")) {
      const ownIds = [sock.user?.id, sock.user?.jid].filter(Boolean).map(jidNormalizedUser);
      const botWasAdded = (Array.isArray(participants) ? participants : []).some(entry => {
        const rawId = typeof entry === "string" ? entry : (entry?.id || entry?.jid || entry?.phoneNumber);
        return rawId && ownIds.includes(jidNormalizedUser(rawId));
      });
      if (botWasAdded) {
        ensureGroupPostTracking(id, settings[id]?.name || id);
        saveSettings();
        cachedGroups = null;
        cachedGroupsAt = 0;
      }
    }
    if (action !== "add" || !settings[id]?.welcome) return;
    const group = settings[id];
    const template = (typeof group.welcomeMessage === "string" && group.welcomeMessage.trim())
      ? group.welcomeMessage.trim()
      : "🌸 स्वागत है {mention}! हमारे ग्रुप में आपका हार्दिक स्वागत है।\n\nकृपया ग्रुप के नियमों का पालन करें और सभी के साथ सम्मान से पेश आएँ।";
    for (const entry of (Array.isArray(participants) ? participants : [])) {
      try {
        const rawId = typeof entry === "string" ? entry : (entry?.id || entry?.jid || entry?.phoneNumber);
        if (!rawId) continue;
        let mentionJid = jidNormalizedUser(rawId);
        if (mentionJid.endsWith("@lid")) {
          try {
            const mapped = await sock.signalRepository?.lidMapping?.getPNForLID?.(mentionJid);
            if (mapped) mentionJid = jidNormalizedUser(mapped);
          } catch (error) {
            console.error("Welcome mention ID lookup failed:", error.message);
          }
        }
        const mentionNumber = mentionJid.split("@")[0].split(":")[0];
        if (!mentionNumber) continue;
        const mentionToken = "@" + mentionNumber;
        let message = template.includes("{mention}")
          ? template.replace(/\{mention\}/g, mentionToken)
          : mentionToken + "\n\n" + template;
        message = message.replace(/\n{3,}/g, "\n\n").trim();
        message += "\n\n" + getWatermarkText();
        await sock.sendMessage(id, { text: message, mentions: [mentionJid] });
      } catch (error) {
        console.error("Welcome message send failed:", error.message);
      }
    }
  });}

if (getImportSettings().running) startWebsiteImport();

try {
  await startDashboard({
    getStatus: () => ({ connected: connectionStatus === "connected", status: connectionStatus }),
    getWhatsAppProfileName: () => state?.creds?.me?.name || sock?.user?.name || sock?.user?.verifiedName || "",
    updateWhatsAppProfileName: async (name) => { if (!sock || connectionStatus !== "connected") throw new Error("WhatsApp connected नहीं है।"); await sock.updateProfileName(name); if (state?.creds?.me) state.creds.me.name = name; if (sock.user) sock.user.name = name; await saveCreds(); return name; },
    getSettings: () => settings,
    getMediaAccess,
    updateMediaAccess,
    getPhotoCaptionSettings,
    getPhotoPostingProgress,
    getImportSnapshot,
    addImportSource,
    discoverWebsiteSources,
    startWebsiteImport,
    stopWebsiteImport,
    clearWebsiteImportHistory,
    getThankYouSettings,
    updateThankYouSettings,
    getShayariReplySettings,
    updateShayariReplySettings,
    getStickerSettings,
    updateStickerSettings,
    getHindiSongSettings,
    updateHindiSongGroups,
    sendHindiSongs,
    triggerPhotoPost: async () => {
      if (typeof dashboardPhotoPostTrigger !== "function") throw new Error("पहले बॉट को WhatsApp से कनेक्ट करें और Self-chat में Photo Caption Assistant चालू रखें।");
      return dashboardPhotoPostTrigger();
    },
    triggerPhotoPostStop: async () => {
      if (typeof dashboardPhotoPostStopTrigger !== "function") throw new Error("पहले बॉट को WhatsApp से कनेक्ट करें और Self-chat में Photo Caption Assistant चालू रखें।");
      return dashboardPhotoPostStopTrigger();
    },
    updatePhotoCaptionEnabled,
    updatePhotoPostingGap,
    updatePhotoTargetGroups,
    clearSavedShayari,
    importDashboardShayari,
    clearDashboardImportedShayari,
    getSharedShayariLibrary,
    consumeSharedShayari,
    clearShayariAutoComments,
    clearQueuedPhotos,
    importDashboardPhoto,
    clearImportedDashboardPhotos,
    getGroups,
    getGroupPostStats,
    updateSetting,
    updateWelcomeMessage,
    getInactiveMembers,
    getZeroPostMembers,
    getGroupAnalytics,
    removeZeroPostMembers,
    warnZeroPostMembers,
    warnAllGroupMembers,
    warnInactiveMembers,
    removeInactiveMembers,
    updateAndRestart: async () => {
      const result = await execFileAsync("git", ["pull", "--ff-only"], { cwd: process.cwd(), timeout: 120000 });
      return result.stdout || "Git pull completed";
    }
  });
  const phone = await chooseAccount();
  rl.close();
  await startBot(phone);
} catch (error) {
  rl.close();
  console.error("Bot startup failed:", error);
  process.exitCode = 1;
}
