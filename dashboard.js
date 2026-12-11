import http from "node:http";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const sessions = new Map();
let dashboardAccessDigest = "";
let dashboardAccessExpiresAt = 0;
export function rotateDashboardAccessToken(token) {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/i.test(token)) throw new Error("Invalid dashboard access token");
  dashboardAccessDigest = crypto.createHash("sha256").update(token).digest("hex");
  dashboardAccessExpiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
}
const loginAttempts = new Map();
const trustedDevices = new Map();
const DATA_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEVICES_FILE = path.join(DATA_DIR, "dashboard-devices.json");
try { const saved = JSON.parse(fs.readFileSync(DEVICES_FILE, "utf8")); for (const [key, expiry] of Object.entries(saved)) if (Number(expiry) > Date.now()) trustedDevices.set(key, Number(expiry)); } catch {}
const saveTrustedDevices = () => { const temp = DEVICES_FILE + ".tmp"; fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(trustedDevices)), { mode: 0o600 }); fs.renameSync(temp, DEVICES_FILE); };
const deviceHash = token => crypto.createHash("sha256").update(token).digest("hex");
const loadDashboardPage = () => {
 const html=fs.readFileSync(new URL("./dashboard.html", import.meta.url), "utf8");
 const liveCommentsScript=`<script>
 (() => {
   async function refreshSavedCommentCount(){
     try{
       const response=await fetch("/api/shayari-comments-count",{cache:"no-store",credentials:"same-origin"});
       if(!response.ok)return;
       const data=await response.json();
       const count=Number(data.count)||0;
       const counter=document.getElementById("shayariAutoCommentCount");
       if(counter){counter.textContent=String(count);return;}
       const nodes=[...document.querySelectorAll("body *")].filter(el=>el.children.length===0 && /^Saved comments\\s*:/i.test((el.textContent||"").trim()));
       for(const el of nodes)el.textContent="Saved comments: "+count;
     }catch(error){console.warn("[Saved comments counter]",error);}
   }
   refreshSavedCommentCount();
   setInterval(refreshSavedCommentCount,1500);
 })();
 </script>`;
 return html.includes("</body>")?html.replace("</body>",liveCommentsScript+"</body>"):html+liveCommentsScript;
};
const hash = (p,s) => crypto.scryptSync(p,s,64).toString("hex");
const equal = (a,b) => { const x=Buffer.from(a), y=Buffer.from(b); return x.length===y.length && crypto.timingSafeEqual(x,y); };
const cookies = h => Object.fromEntries((h||"").split(";").map(x=>{const i=x.indexOf("=");return i<0?null:[x.slice(0,i).trim(),x.slice(i+1).trim()]}).filter(Boolean));
const send=(res,n,data,type="application/json; charset=utf-8",headers={})=>{res.writeHead(n,{"Content-Type":type,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff",...headers});res.end(type.startsWith("application/json")?JSON.stringify(data):data)};
const body=req=>new Promise((ok,no)=>{let s="";req.on("data",c=>{s+=c;if(s.length>8000)no(Error("large"))});req.on("end",()=>{try{ok(JSON.parse(s||"{}"))}catch{no(Error("json"))}});req.on("error",no)});
export async function startDashboard({getStatus,getSettings,getMediaAccess,updateMediaAccess,getPhotoCaptionSettings,getPhotoPostingProgress,getImportSnapshot,addImportSource,discoverWebsiteSources,startWebsiteImport,stopWebsiteImport,clearWebsiteImportHistory,getThankYouSettings,updateThankYouSettings,getShayariReplySettings,updateShayariReplySettings,getStickerSettings,updateStickerSettings,triggerPhotoPost,triggerPhotoPostStop,updatePhotoCaptionEnabled,updatePhotoTargetGroups,clearSavedShayari,clearQueuedPhotos,importDashboardShayari,importDashboardPhoto,clearImportedDashboardPhotos,getGroups,updateSetting,updateWelcomeMessage,getInactiveMembers,getZeroPostMembers,getGroupAnalytics,getMyGroupPosts,removeZeroPostMembers,warnZeroPostMembers,warnAllGroupMembers,warnInactiveMembers,removeInactiveMembers,updateAndRestart}){
 let salt="", digest="";
 if(process.env.DASHBOARD_PASSWORD){salt=crypto.randomBytes(16).toString("hex");digest=hash(process.env.DASHBOARD_PASSWORD,salt);fs.writeFileSync("./dashboard-auth.json",JSON.stringify({salt,digest}),{mode:0o600});}
 else if(fs.existsSync("./dashboard-auth.json")){try{({salt,digest}=JSON.parse(fs.readFileSync("./dashboard-auth.json","utf8")))}catch{}}
 if(!salt||!digest)throw Error("Set DASHBOARD_PASSWORD in .env before starting.");
 const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,"http://localhost"), jar=cookies(req.headers.cookie), sid=jar.owner_session, expiry=sessions.get(sid), authed=!!expiry&&expiry>Date.now();
  if(req.method==="GET"&&url.pathname==="/access"){
    const supplied=url.searchParams.get("key")||"";
    const suppliedDigest=crypto.createHash("sha256").update(supplied).digest("hex");
    const valid=!!dashboardAccessDigest&&dashboardAccessExpiresAt>Date.now()&&equal(suppliedDigest,dashboardAccessDigest);
    if(!valid)return send(res,403,{error:"यह Dashboard Login Link पुराना या अमान्य है। WhatsApp Self Chat से नया लिंक खोलें।"});
    const sessionToken=crypto.randomBytes(32).toString("hex");
    const sessionSeconds=30*24*60*60;
    sessions.set(sessionToken,Date.now()+sessionSeconds*1000);
    const forwardedProto=String(req.headers["x-forwarded-proto"]||"").split(",")[0].trim().toLowerCase();
    const cfVisitor=String(req.headers["cf-visitor"]||"");
    const isHttps=forwardedProto==="https"||cfVisitor.toLowerCase().includes("https")||!!req.socket.encrypted;
    const secure=isHttps?"; Secure":"";
    return send(res,302,"","text/plain; charset=utf-8",{"Location":"/","Set-Cookie":"owner_session="+sessionToken+"; HttpOnly"+secure+"; SameSite=Lax; Path=/; Max-Age="+sessionSeconds});
  }
  if(req.method==="GET"&&url.pathname==="/")return send(res,200,loadDashboardPage(),"text/html; charset=utf-8",{"Cache-Control":"no-store, no-cache, must-revalidate, max-age=0","Pragma":"no-cache","Expires":"0","Content-Security-Policy":"default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
  if(req.method==="GET"&&url.pathname==="/api/state"){console.log("[Dashboard] /api/state request; authenticated:",authed);if(!authed)return send(res,401,{error:"Unauthorized"});const fallback=()=>Object.entries(getSettings()||{}).filter(([id,v])=>id.endsWith("@g.us")&&v).map(([id,v])=>({id,name:v.name||id,antilink:!!v.antilink,welcome:!!v.welcome,welcomeMessage:v.welcomeMessage||'',canManageMembers:!!v.canManageMembers}));try{const status=getStatus()||{connected:false,status:"unknown"};let groups=fallback();if(status.connected&&typeof getGroups==="function"){try{groups=await Promise.race([getGroups(),new Promise((_,reject)=>setTimeout(()=>reject(new Error("Cached group list timeout")),7000))]);}catch(error){console.error("[Dashboard] group refresh failed:",error.message);groups=fallback();}}console.log("[Dashboard] state response:",status.status,"groups:",groups.length);return send(res,200,{...status,groups,mediaAccess:typeof getMediaAccess==="function"?getMediaAccess():{publicEnabled:false,ownerEnabled:false},photoCaption:typeof getPhotoCaptionSettings==="function"?getPhotoCaptionSettings():{enabled:false},thankYou:typeof getThankYouSettings==="function"?getThankYouSettings():{enabled:false,groupIds:[]},shayariReply:typeof getShayariReplySettings==="function"?getShayariReplySettings():{enabled:false,groupIds:[]},sticker:typeof getStickerSettings==="function"?getStickerSettings():{collectionGroupIds:[],replyEnabled:false,replyGroupIds:[],soundStickerGroupIds:[],libraryCount:0}});}catch(error){console.error("[Dashboard] state error:",error);return send(res,500,{error:"Dashboard state failed: "+(error.message||"unknown error")});}}
  if(req.method==="GET"&&url.pathname==="/api/my-group-posts"){
   if(!authed)return send(res,401,{error:"Unauthorized"});
   try{
    const stats=typeof getMyGroupPosts==="function"?getMyGroupPosts():{date:null,todayPosts:0,groupsTracked:0};
    return send(res,200,stats);
   }catch(error){console.error("[Dashboard] My Group Posts count failed:",error.message);return send(res,500,{error:"Could not load My Group Posts count"});}
  }
  if(req.method==="GET"&&url.pathname==="/api/shayari-comments-count"){
   if(!authed)return send(res,401,{error:"Unauthorized"});
   try{
    const reply=typeof getShayariReplySettings==="function"?getShayariReplySettings():{};
    return send(res,200,{count:Number(reply.customCommentCount)||0});
   }catch(error){return send(res,500,{error:"Could not read saved comments count"});}
  }
  if(req.method==="GET"&&url.pathname==="/api/live-counts"){
   if(!authed)return send(res,401,{error:"Unauthorized"});
   res.writeHead(200,{"Content-Type":"text/event-stream; charset=utf-8","Cache-Control":"no-cache, no-transform","Connection":"keep-alive","X-Accel-Buffering":"no"});
   const writeCounts=()=>{try{const counts=typeof getPhotoCaptionSettings==="function"?getPhotoCaptionSettings():{};const stickers=typeof getStickerSettings==="function"?getStickerSettings():{};res.write("data: "+JSON.stringify({shayariCount:Number(counts.shayariCount)||0,photoQueueCount:Number(counts.photoQueueCount)||0,stickerLibraryCount:Number(stickers.libraryCount)||0,importSnapshot:typeof getImportSnapshot==="function"?getImportSnapshot():{totalImported:0,sources:[],running:false}})+"\n\n");}catch{}};
   writeCounts();
   const timer=setInterval(writeCounts,1000);
   res.on("close",()=>clearInterval(timer));
   return;
  }
  
  if(req.method==="GET"&&url.pathname==="/api/web-import-sources"){if(!authed)return send(res,401,{error:"Unauthorized"});return send(res,200,typeof getImportSnapshot==="function"?getImportSnapshot():{sources:[],running:false,totalImported:0});}
  if(req.method==="POST"&&url.pathname==="/api/web-import-add"){if(!authed)return send(res,401,{error:"Unauthorized"});if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});let b;try{b=await body(req)}catch{return send(res,400,{error:"Invalid request"})}try{return send(res,200,{ok:true,...addImportSource(b.url,b.category)});}catch(e){return send(res,400,{error:e.message||"Could not add source"});}}
  if(req.method==="POST"&&url.pathname==="/api/web-import-discover"){if(!authed)return send(res,401,{error:"Unauthorized"});if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});try{const result=await discoverWebsiteSources();return send(res,200,{ok:true,...result});}catch(e){return send(res,400,{error:e.message||"Discovery failed"});}}
  if(req.method==="POST"&&url.pathname==="/api/web-import-start"){if(!authed)return send(res,401,{error:"Unauthorized"});if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});try{return send(res,200,{ok:true,...startWebsiteImport()});}catch(e){return send(res,400,{error:e.message||"Could not start import"});}}
  if(req.method==="POST"&&url.pathname==="/api/web-import-clear"){if(!authed)return send(res,401,{error:"Unauthorized"});if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});let b;try{b=await body(req)}catch{return send(res,400,{error:"Invalid request"})}const state=typeof getImportSnapshot==="function"?getImportSnapshot():null;if(!state)return send(res,500,{error:"Import state unavailable"});try{const result=clearWebsiteImportHistory();return send(res,200,{ok:true,...result});}catch(e){return send(res,400,{error:e.message||"Could not clear import history"});}}
  if(req.method==="POST"&&url.pathname==="/api/web-import-stop"){if(!authed)return send(res,401,{error:"Unauthorized"});if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});return send(res,200,{ok:true,...stopWebsiteImport()});}
if(req.method==="POST"&&url.pathname==="/api/import-shayari"){if(!authed)return send(res,401,{error:"Unauthorized"});if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});let raw="";try{await new Promise((ok,no)=>{req.on("data",c=>{raw+=c;if(raw.length>120000)no(Error("large"))});req.on("end",ok);req.on("error",no)});const b=JSON.parse(raw||"{}");if(typeof importDashboardShayari!=="function")throw new Error("Shayari import unavailable");return send(res,200,{ok:true,...importDashboardShayari(b)});}catch(e){return send(res,400,{error:e.message==="large"?"Shayari import बहुत बड़ा है। इसे छोटे भागों में import करें।":e.message||"Shayari import failed"});}}
if(req.method==="POST"&&url.pathname==="/api/import-photo"){if(!authed)return send(res,401,{error:"Unauthorized"});if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});let raw="";try{await new Promise((ok,no)=>{req.on("data",c=>{raw+=c;if(raw.length>15*1024*1024)no(Error("large"))});req.on("end",ok);req.on("error",no)});const b=JSON.parse(raw||"{}");const result=await importDashboardPhoto(b);return send(res,200,{ok:true,...result});}catch(e){return send(res,400,{error:e.message==="large"?"Upload बहुत बड़ा है। एक-एक फोटो 10 MB से कम रखें।":e.message||"Photo import failed"});}}
if(req.method==="POST"&&url.pathname==="/api/clear-imported-photos"){if(!authed)return send(res,401,{error:"Unauthorized"});if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});try{return send(res,200,{ok:true,...clearImportedDashboardPhotos()});}catch(e){return send(res,400,{error:e.message||"Could not clear imported photos"});}}
if(req.method==="GET"&&url.pathname==="/api/photo-progress"){if(!authed)return send(res,401,{error:"Unauthorized"});return send(res,200,typeof getPhotoPostingProgress==="function"?getPhotoPostingProgress():{status:"idle",sent:0,total:0,remaining:0,groups:[],message:"Progress unavailable"});}
  if(req.method==="GET"&&url.pathname==="/api/zero-post"){if(!authed)return send(res,401,{error:"Unauthorized"});const groupId=url.searchParams.get("group");if(!groupId||!groupId.endsWith("@g.us"))return send(res,400,{error:"Invalid group"});try{return send(res,200,{members:await getZeroPostMembers(groupId)});}catch(e){return send(res,400,{error:e.message||"Could not load 0-post members"});}}
  if(req.method==="POST"&&url.pathname==="/api/remove-zero-post"){console.log("[0 POST] Remove endpoint received");if(!authed)return send(res,401,{error:"Unauthorized"});if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});let b;try{b=await body(req)}catch(e){console.error("[0 POST] Remove body parse failed:",e);return send(res,400,{error:"Invalid request"})}if(typeof b.groupId!=="string"||!b.groupId.endsWith("@g.us")||!Array.isArray(b.memberIds)||b.memberIds.length<1||b.memberIds.length>10||b.memberIds.some(x=>typeof x!=="string"))return send(res,400,{error:"Select 1 to 10 members"});console.log("[0 POST] Remove requested for",b.memberIds.length,"selected member(s)");try{const result=await removeZeroPostMembers(b.groupId,b.memberIds);const count=Number(result?.count)||0;console.log("[0 POST] Remove completed:",count,"confirmed");return send(res,200,{ok:true,count,results:result?.results||[]});}catch(e){console.error("[0 POST] Remove failed:",e);return send(res,400,{error:e.message||"Could not remove selected 0-post members"});}}
  if(req.method==="GET"&&url.pathname==="/api/analytics"){if(!authed)return send(res,401,{error:"Unauthorized"});const groupId=url.searchParams.get("group");if(!groupId||!groupId.endsWith("@g.us"))return send(res,400,{error:"Invalid group"});try{return send(res,200,await getGroupAnalytics(groupId));}catch(e){return send(res,400,{error:e.message||"Could not load group analytics"});}}
  if(req.method==="GET"&&url.pathname==="/api/inactive"){if(!authed)return send(res,401,{error:"Unauthorized"});const groupId=url.searchParams.get("group");if(!groupId||!groupId.endsWith("@g.us"))return send(res,400,{error:"Invalid group"});try{return send(res,200,{members:await getInactiveMembers(groupId)});}catch(e){return send(res,400,{error:e.message||"Could not load inactive members"});}}
  if(req.method==="POST"&&url.pathname.startsWith("/api/")){if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});let b;try{b=await body(req)}catch{return send(res,400,{error:"Invalid request"})}
   if(url.pathname!=="/api/login"&&!authed)return send(res,401,{error:"Unauthorized"});
   if(url.pathname==="/api/login"){const ip=req.socket.remoteAddress||"unknown";const now=Date.now();const a=loginAttempts.get(ip)||{count:0,until:0};if(a.until>now)return send(res,429,{error:"Too many attempts. Wait 10 minutes."});if(typeof b.password!=="string"||!equal(hash(b.password,salt),digest)){a.count++;if(a.count>=5){a.count=0;a.until=now+600000;}loginAttempts.set(ip,a);return send(res,401,{error:"Incorrect password"});}loginAttempts.delete(ip);const remember=b.remember===true;const sessionSeconds=remember?2592000:43200;let token=crypto.randomBytes(32).toString("hex");sessions.set(token,Date.now()+sessionSeconds*1000);const forwardedProto=String(req.headers["x-forwarded-proto"]||"").split(",")[0].trim().toLowerCase();const cfVisitor=String(req.headers["cf-visitor"]||"");const isHttps=forwardedProto==="https"||cfVisitor.toLowerCase().includes("https")||!!req.socket.encrypted;const secure=isHttps?"; Secure":"";const sameSite="Lax";return send(res,200,{ok:true,remembered:remember},"application/json; charset=utf-8",{"Set-Cookie":["owner_session="+token+"; HttpOnly"+secure+"; SameSite="+sameSite+"; Path=/; Max-Age="+sessionSeconds,"owner_device=; HttpOnly"+secure+"; SameSite="+sameSite+"; Path=/; Max-Age=0"]});}
   if(!authed)return send(res,401,{error:"Unauthorized"});
   if(url.pathname==="/api/update-restart"){if(typeof updateAndRestart!=="function")return send(res,503,{error:"Update unavailable"});try{const result=await updateAndRestart();return send(res,200,{ok:true,message:"Update downloaded. Restart manually from Termux to avoid losing the WhatsApp session.",details:String(result||"").slice(0,500)});}catch(e){return send(res,400,{error:"Update failed: "+(e.message||"unknown error")});}}
   if(url.pathname==="/api/logout"){sessions.delete(sid);const forwardedProto=String(req.headers["x-forwarded-proto"]||"").split(",")[0].trim().toLowerCase();const cfVisitor=String(req.headers["cf-visitor"]||"");const isHttps=forwardedProto==="https"||cfVisitor.toLowerCase().includes("https")||!!req.socket.encrypted;const secure=isHttps?"; Secure":"";const sameSite="Lax";return send(res,200,{ok:true},"application/json; charset=utf-8",{"Set-Cookie":["owner_session=; HttpOnly"+secure+"; SameSite="+sameSite+"; Path=/; Max-Age=0","owner_device=; HttpOnly"+secure+"; SameSite="+sameSite+"; Path=/; Max-Age=0"]});}
   if(url.pathname==="/api/warn-zero"){console.log("[0 POST] Warning endpoint received");if(typeof b.groupId!=="string"||!b.groupId.endsWith("@g.us")||!Array.isArray(b.memberIds)||b.memberIds.length<1||b.memberIds.length>10||b.memberIds.some(x=>typeof x!=="string"))return send(res,400,{error:"Select 1 to 10 members"});console.log("[0 POST] Warning requested for",b.memberIds.length,"selected member(s)");try{const result=await warnZeroPostMembers(b.groupId,b.memberIds,b.templateKey);console.log("[0 POST] Warning sent:",Number(result?.count)||0,"mentioned member(s), message ID:",result?.messageId||"missing");return send(res,200,{ok:true,count:Number(result?.count)||0,messageId:result?.messageId||null});}catch(e){console.error("[0 POST] Warning failed:",e);return send(res,400,{error:e.message||"Could not send 0-post warning"});}}
   if(url.pathname==="/api/warn-all"){if(typeof b.groupId!=="string"||!b.groupId.endsWith("@g.us")||typeof b.templateKey!=="string"||!b.templateKey)return send(res,400,{error:"Select a group and enter a warning"});try{const count=await warnAllGroupMembers(b.groupId,b.templateKey);return send(res,200,{ok:true,count});}catch(e){return send(res,400,{error:e.message||"Could not send group warning"});}}
   if(url.pathname==="/api/thank-you-settings"){if(typeof b.enabled!=="boolean"||!Array.isArray(b.groupIds)||b.groupIds.length>200||b.groupIds.some(id=>typeof id!=="string"||!id.endsWith("@g.us")))return send(res,400,{error:"Invalid Thank You settings"});try{updateThankYouSettings(b.enabled,b.groupIds);return send(res,200,{ok:true,count:b.groupIds.length});}catch(e){return send(res,400,{error:e.message||"Could not save Thank You settings"});}}
   if(url.pathname==="/api/photo-target-groups"){if(!Array.isArray(b.groupIds)||b.groupIds.length>200||b.groupIds.some(id=>typeof id!=="string"||!id.endsWith("@g.us")))return send(res,400,{error:"Invalid group selection"});try{if(typeof updatePhotoTargetGroups!=="function")throw new Error("Group selection unavailable");updatePhotoTargetGroups(b.groupIds);return send(res,200,{ok:true,count:b.groupIds.length});}catch(e){return send(res,400,{error:e.message||"Could not save group selection"});}}
   if(url.pathname==="/api/post-photos"){if(!authed)return send(res,401,{error:"Unauthorized"});if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});try{if(typeof triggerPhotoPost!=="function")throw new Error("Photo posting action unavailable");const result=await triggerPhotoPost();return send(res,200,{ok:true,queued:result?.queued??null,started:result?.started!==false,message:"POST PHOTOS request processed."});}catch(e){console.error("[Dashboard] POST PHOTOS failed:",e?.stack||e);return send(res,400,{error:e.message||"Could not start photo posting"});}}
   if(url.pathname==="/api/stop-photos"){try{if(typeof triggerPhotoPostStop!=="function")throw new Error("Photo stop action unavailable");const result=await triggerPhotoPostStop();return send(res,200,{ok:true,active:!!result?.active,message:"Stop request accepted."});}catch(e){return send(res,400,{error:e.message||"Could not stop photo posting"});}}
    if(url.pathname==="/api/shayari-reply-settings"){if(typeof b.enabled!=="boolean"||!Array.isArray(b.groupIds)||b.groupIds.length>200||b.groupIds.some(id=>typeof id!=="string"||!id.endsWith("@g.us")))return send(res,400,{error:"Invalid Shayari Reply settings"});try{if(typeof updateShayariReplySettings!=="function")throw new Error("Shayari reply settings unavailable");updateShayariReplySettings(b.enabled,b.groupIds);return send(res,200,{ok:true,enabled:b.enabled,count:b.groupIds.length});}catch(e){return send(res,400,{error:e.message||"Could not save Shayari Reply settings"});}}
   if(url.pathname==="/api/sticker-settings"){if(!["collection","reply","sound"].includes(b.section)||typeof b.enabled!=="boolean"||!Array.isArray(b.groupIds)||b.groupIds.length>200||b.groupIds.some(id=>typeof id!=="string"||!id.endsWith("@g.us")))return send(res,400,{error:"Invalid sticker settings"});try{if(typeof updateStickerSettings!=="function")throw new Error("Sticker settings unavailable");updateStickerSettings(b.section,b.enabled,b.groupIds);return send(res,200,{ok:true,count:b.groupIds.length});}catch(e){return send(res,400,{error:e.message||"Could not save sticker settings"});}}
   if(url.pathname==="/api/photo-caption"){if(typeof b.enabled!=="boolean")return send(res,400,{error:"Invalid photo caption setting"});try{if(typeof updatePhotoCaptionEnabled!=="function")throw new Error("Photo caption setting unavailable");updatePhotoCaptionEnabled(b.enabled);return send(res,200,{ok:true});}catch(e){return send(res,400,{error:e.message||"Could not update photo caption setting"});}}
   if(url.pathname==="/api/clear-shayari"){if(b.confirm!==true)return send(res,400,{error:"Confirmation required"});try{if(typeof clearSavedShayari!=="function")throw new Error("Shayari clear action unavailable");const count=clearSavedShayari();return send(res,200,{ok:true,count});}catch(e){return send(res,400,{error:e.message||"Could not clear saved shayari"});}}
   if(url.pathname==="/api/clear-photos"){if(b.confirm!==true)return send(res,400,{error:"Confirmation required"});try{if(typeof clearQueuedPhotos!=="function")throw new Error("Photo queue clear action unavailable");const count=clearQueuedPhotos();return send(res,200,{ok:true,count});}catch(e){return send(res,400,{error:e.message||"Could not clear queued photos"});}}
   if(url.pathname==="/api/media-access"){if(!b||!["publicEnabled","ownerEnabled"].includes(b.key)||typeof b.value!=="boolean")return send(res,400,{error:"Invalid media access setting"});try{if(typeof updateMediaAccess!=="function")throw new Error("Media access settings unavailable");updateMediaAccess(b.key,b.value);return send(res,200,{ok:true});}catch(e){return send(res,400,{error:e.message||"Could not update media access"});}}
   if(url.pathname==="/api/setting"){if(typeof b.id!=="string"||!b.id.endsWith("@g.us")||!["antilink","welcome"].includes(b.key)||typeof b.value!=="boolean")return send(res,400,{error:"Invalid setting"});updateSetting(b.id,b.key,b.value);return send(res,200,{ok:true});}
   if(url.pathname==="/api/welcome-message"){if(typeof b.id!=="string"||!b.id.endsWith("@g.us")||typeof b.message!=="string"||b.message.length>1500)return send(res,400,{error:"Invalid welcome message"});try{if(typeof updateWelcomeMessage!=="function")throw new Error("Welcome message settings unavailable");updateWelcomeMessage(b.id,b.message);return send(res,200,{ok:true});}catch(e){return send(res,400,{error:e.message||"Could not save welcome message"});}}
   if(url.pathname==="/api/warn"||url.pathname==="/api/remove"){if(typeof b.groupId!=="string"||!b.groupId.endsWith("@g.us")||!Array.isArray(b.memberIds)||b.memberIds.length<1||b.memberIds.length>10||b.memberIds.some(x=>typeof x!=="string"))return send(res,400,{error:"Select 1 to 10 members"});try{if(url.pathname==="/api/warn"){const count=await warnInactiveMembers(b.groupId,b.memberIds,b.templateKey);return send(res,200,{ok:true,count});}await removeInactiveMembers(b.groupId,b.memberIds);return send(res,200,{ok:true,count:b.memberIds.length});}catch(e){return send(res,400,{error:e.message||"Action failed"});}}
  }
  return send(res,404,{error:"Not found"});
 });
 await new Promise((ok,no)=>{server.once("error",no);server.listen(Number(process.env.DASHBOARD_PORT||3000),"127.0.0.1",ok)});
 console.log("Dashboard listening locally on 127.0.0.1:3000. Use a protected HTTPS tunnel for remote access.");
 return server;
}