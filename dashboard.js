import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
const sessions = new Map();
const loginAttempts = new Map();
const page = fs.readFileSync(new URL("./dashboard.html", import.meta.url), "utf8");
const hash = (p,s) => crypto.scryptSync(p,s,64).toString("hex");
const equal = (a,b) => { const x=Buffer.from(a), y=Buffer.from(b); return x.length===y.length && crypto.timingSafeEqual(x,y); };
const cookies = h => Object.fromEntries((h||"").split(";").map(x=>x.trim().split("=")).filter(x=>x.length===2));
const send=(res,n,data,type="application/json; charset=utf-8",headers={})=>{res.writeHead(n,{"Content-Type":type,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff",...headers});res.end(type.startsWith("application/json")?JSON.stringify(data):data)};
const body=req=>new Promise((ok,no)=>{let s="";req.on("data",c=>{s+=c;if(s.length>8000)no(Error("large"))});req.on("end",()=>{try{ok(JSON.parse(s||"{}"))}catch{no(Error("json"))}});req.on("error",no)});
export async function startDashboard({getStatus,getSettings,getGroups,updateSetting,getInactiveMembers,getZeroPostMembers,getGroupAnalytics,warnZeroPostMembers,warnAllGroupMembers,warnInactiveMembers,removeInactiveMembers}){
 let salt="", digest="";
 if(process.env.DASHBOARD_PASSWORD){salt=crypto.randomBytes(16).toString("hex");digest=hash(process.env.DASHBOARD_PASSWORD,salt);fs.writeFileSync("./dashboard-auth.json",JSON.stringify({salt,digest}),{mode:0o600});}
 else if(fs.existsSync("./dashboard-auth.json")){try{({salt,digest}=JSON.parse(fs.readFileSync("./dashboard-auth.json","utf8")))}catch{}}
 if(!salt||!digest)throw Error("Set DASHBOARD_PASSWORD in .env before starting.");
 const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,"http://localhost"), sid=cookies(req.headers.cookie).owner_session, expiry=sessions.get(sid), authed=!!expiry&&expiry>Date.now();
  if(req.method==="GET"&&url.pathname==="/")return send(res,200,page,"text/html; charset=utf-8",{"Content-Security-Policy":"default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
  if(req.method==="GET"&&url.pathname==="/api/state"){if(!authed)return send(res,401,{error:"Unauthorized"});try{const groups=await getGroups();return send(res,200,{...getStatus(),groups});}catch(e){return send(res,200,{...getStatus(),groups:Object.entries(getSettings()).filter(([id,v])=>id.endsWith("@g.us")&&v).map(([id,v])=>({id,name:v.name||id,antilink:!!v.antilink,welcome:!!v.welcome}))});}}
  if(req.method==="GET"&&url.pathname==="/api/zero-post"){if(!authed)return send(res,401,{error:"Unauthorized"});const groupId=url.searchParams.get("group");if(!groupId||!groupId.endsWith("@g.us"))return send(res,400,{error:"Invalid group"});try{return send(res,200,{members:await getZeroPostMembers(groupId)});}catch(e){return send(res,400,{error:e.message||"Could not load 0-post members"});}}
  if(req.method==="GET"&&url.pathname==="/api/analytics"){if(!authed)return send(res,401,{error:"Unauthorized"});const groupId=url.searchParams.get("group");if(!groupId||!groupId.endsWith("@g.us"))return send(res,400,{error:"Invalid group"});try{return send(res,200,await getGroupAnalytics(groupId));}catch(e){return send(res,400,{error:e.message||"Could not load group analytics"});}}
  if(req.method==="GET"&&url.pathname==="/api/inactive"){if(!authed)return send(res,401,{error:"Unauthorized"});const groupId=url.searchParams.get("group");if(!groupId||!groupId.endsWith("@g.us"))return send(res,400,{error:"Invalid group"});try{return send(res,200,{members:await getInactiveMembers(groupId)});}catch(e){return send(res,400,{error:e.message||"Could not load inactive members"});}}
  if(req.method==="POST"&&url.pathname.startsWith("/api/")){if(!req.headers["x-panel-request"])return send(res,403,{error:"Blocked"});let b;try{b=await body(req)}catch{return send(res,400,{error:"Invalid request"})}
   if(url.pathname==="/api/login"){const ip=req.socket.remoteAddress||"unknown";const now=Date.now();const a=loginAttempts.get(ip)||{count:0,until:0};if(a.until>now)return send(res,429,{error:"Too many attempts. Wait 10 minutes."});if(typeof b.password!=="string"||!equal(hash(b.password,salt),digest)){a.count++;if(a.count>=5){a.count=0;a.until=now+600000;}loginAttempts.set(ip,a);return send(res,401,{error:"Incorrect password"});}loginAttempts.delete(ip);let token=crypto.randomBytes(32).toString("hex");sessions.set(token,Date.now()+43200000);return send(res,200,{ok:true},"application/json; charset=utf-8",{"Set-Cookie":"owner_session="+token+"; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200"});}
   if(!authed)return send(res,401,{error:"Unauthorized"});
   if(url.pathname==="/api/logout"){sessions.delete(sid);return send(res,200,{ok:true},"application/json; charset=utf-8",{"Set-Cookie":"owner_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0"});}
   if(url.pathname==="/api/warn-zero"){if(typeof b.groupId!=="string"||!b.groupId.endsWith("@g.us")||!Array.isArray(b.memberIds)||b.memberIds.length<1||b.memberIds.length>10||b.memberIds.some(x=>typeof x!=="string"))return send(res,400,{error:"Select 1 to 10 members"});try{const count=await warnZeroPostMembers(b.groupId,b.memberIds,b.templateKey);return send(res,200,{ok:true,count});}catch(e){return send(res,400,{error:e.message||"Could not send 0-post warning"});}}
   if(url.pathname==="/api/warn-all"){if(typeof b.groupId!=="string"||!b.groupId.endsWith("@g.us")||typeof b.templateKey!=="string"||!b.templateKey)return send(res,400,{error:"Select a group and enter a warning"});try{const count=await warnAllGroupMembers(b.groupId,b.templateKey);return send(res,200,{ok:true,count});}catch(e){return send(res,400,{error:e.message||"Could not send group warning"});}}
   if(url.pathname==="/api/setting"){if(typeof b.id!=="string"||!b.id.endsWith("@g.us")||!["antilink","welcome"].includes(b.key)||typeof b.value!=="boolean")return send(res,400,{error:"Invalid setting"});updateSetting(b.id,b.key,b.value);return send(res,200,{ok:true});}
   if(url.pathname==="/api/warn"||url.pathname==="/api/remove"){if(typeof b.groupId!=="string"||!b.groupId.endsWith("@g.us")||!Array.isArray(b.memberIds)||b.memberIds.length<1||b.memberIds.length>10||b.memberIds.some(x=>typeof x!=="string"))return send(res,400,{error:"Select 1 to 10 members"});try{if(url.pathname==="/api/warn"){const count=await warnInactiveMembers(b.groupId,b.memberIds,b.templateKey);return send(res,200,{ok:true,count});}await removeInactiveMembers(b.groupId,b.memberIds);return send(res,200,{ok:true,count:b.memberIds.length});}catch(e){return send(res,400,{error:e.message||"Action failed"});}}
  }
  return send(res,404,{error:"Not found"});
 });
 await new Promise((ok,no)=>{server.once("error",no);server.listen(Number(process.env.DASHBOARD_PORT||3000),"127.0.0.1",ok)});
 console.log("Dashboard listening locally on 127.0.0.1:3000. Use a protected HTTPS tunnel for remote access.");
 return server;
}