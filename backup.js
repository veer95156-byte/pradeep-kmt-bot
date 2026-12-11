import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ROOT = process.cwd();
const BACKUP_ROOT = path.join(ROOT, "bot_backups");
const INCLUDED = ["settings.json", "dashboard-auth.json", "dashboard-devices.json", "auth_info", "shayari_photos", "shayari_reply_photos", "sticker_library"];
const MAX_BACKUPS = 10;
let pendingTimer = null;
let schedulerStarted = false;

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}
function ensureRoot() {
  fs.mkdirSync(BACKUP_ROOT, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(BACKUP_ROOT, 0o700); } catch {}
}
function walkFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isSymbolicLink()) continue;
    if (item.isDirectory()) out.push(...walkFiles(full, base));
    else if (item.isFile()) out.push({ path: path.relative(base, full), size: fs.statSync(full).size });
  }
  return out;
}
export function createBackup(reason = "manual") {
  ensureRoot();
  const id = stamp();
  const target = path.join(BACKUP_ROOT, id);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const included = [];
  for (const name of INCLUDED) {
    const source = path.join(ROOT, name);
    if (!fs.existsSync(source)) continue;
    const dest = path.join(target, name);
    const stat = fs.statSync(source);
    if (stat.isDirectory()) fs.cpSync(source, dest, { recursive: true, preserveTimestamps: true, filter: p => !p.split(path.sep).includes("node_modules") });
    else fs.copyFileSync(source, dest);
    included.push(name);
  }
  const manifest = {
    format: 1,
    createdAt: new Date().toISOString(),
    reason,
    included,
    files: included.flatMap(name => {
      const p = path.join(target, name);
      return fs.statSync(p).isDirectory() ? walkFiles(p, target) : [{ path: name, size: fs.statSync(p).size }];
    })
  };
  fs.writeFileSync(path.join(target, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  try { fs.chmodSync(target, 0o700); } catch {}
  const dirs = fs.readdirSync(BACKUP_ROOT, { withFileTypes: true })
    .filter(x => x.isDirectory()).map(x => x.name).sort().reverse();
  for (const old of dirs.slice(MAX_BACKUPS)) fs.rmSync(path.join(BACKUP_ROOT, old), { recursive: true, force: true });
  return { id, files: manifest.files.length, included };
}
export function scheduleBackup(reason = "settings-change", delayMs = 12000) {
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => {
    pendingTimer = null;
    try { const result = createBackup(reason); console.log("[Backup] Snapshot saved:", result.id, result.files, "files"); }
    catch (error) { console.error("[Backup] Snapshot failed:", error?.message || error); }
  }, delayMs);
  pendingTimer.unref?.();
}
export function startBackupScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  const run = () => {
    try { const result = createBackup("scheduled"); console.log("[Backup] Scheduled snapshot saved:", result.id, result.files, "files"); }
    catch (error) { console.error("[Backup] Scheduled snapshot failed:", error?.message || error); }
  };
  const timer = setInterval(run, 6 * 60 * 60 * 1000);
  timer.unref?.();
  if (!fs.existsSync(BACKUP_ROOT) || !fs.readdirSync(BACKUP_ROOT).some(x => fs.statSync(path.join(BACKUP_ROOT, x)).isDirectory())) run();
}
export function getBackupStatus() {
  ensureRoot();
  const dirs = fs.readdirSync(BACKUP_ROOT, { withFileTypes: true }).filter(x => x.isDirectory()).map(x => x.name).sort().reverse();
  const latest = dirs[0];
  let manifest = null;
  if (latest) {
    try { manifest = JSON.parse(fs.readFileSync(path.join(BACKUP_ROOT, latest, "manifest.json"), "utf8")); } catch {}
  }
  return { count: dirs.length, latest: manifest?.createdAt || latest || "नहीं", files: manifest?.files?.length || 0, path: BACKUP_ROOT };
}
export function restoreLatestBackup() {
  ensureRoot();
  const dirs = fs.readdirSync(BACKUP_ROOT, { withFileTypes: true }).filter(x => x.isDirectory()).map(x => x.name).sort().reverse();
  if (!dirs.length) throw new Error("कोई बैकअप उपलब्ध नहीं है। पहले BACKUP चलाएँ।");
  const source = path.join(BACKUP_ROOT, dirs[0]);
  const manifest = JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8"));
  if (manifest.format !== 1 || !Array.isArray(manifest.included)) throw new Error("Backup manifest सही नहीं है।");
  for (const name of manifest.included) {
    if (!INCLUDED.includes(name)) continue;
    const from = path.join(source, name);
    const to = path.join(ROOT, name);
    if (!fs.existsSync(from)) continue;
    if (fs.statSync(from).isDirectory()) {
      fs.rmSync(to, { recursive: true, force: true });
      fs.cpSync(from, to, { recursive: true, preserveTimestamps: true });
    } else {
      fs.copyFileSync(from, to);
    }
  }
  return { id: dirs[0], files: manifest.files?.length || 0, included: manifest.included };
}
