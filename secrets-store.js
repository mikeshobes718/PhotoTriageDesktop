// Per-user secret store. Keys live in a dotenv-style file the OS already
// protects (the app userData dir under Electron, the data dir under plain
// Node), written mode 0600. Values are never logged and never returned in
// full by any endpoint; status() exposes only the last 4 characters.
const fs = require("fs");
const path = require("path");

const MANAGED_KEYS = ["OPENROUTER_API_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"];
const IMPORT_MARKER = "PHOTOTRIAGE_LEGACY_IMPORTED";

// Mike's old secrets file. Read once as an import source on first run, never
// required at runtime and never copied into the repo.
const LEGACY_ENV_FILE = "/Users/mike/Documents/Keys/.env";

function storeFile() {
  if (process.env.PHOTOTRIAGE_ENV_FILE) return path.resolve(process.env.PHOTOTRIAGE_ENV_FILE);
  const dataDir = process.env.PHOTOTRIAGE_DATA_DIR
    ? path.resolve(process.env.PHOTOTRIAGE_DATA_DIR)
    : path.join(__dirname, ".data");
  return path.join(dataDir, ".env");
}

function parseEnv(text) {
  const out = {};
  for (const line of String(text || "").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 1) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function serializeEnv(obj) {
  const lines = [
    "# PhotoTriage per-user keys. Written by the Settings page.",
    "# This file lives outside the repo and is mode 0600. Do not commit it.",
    "",
  ];
  for (const k of Object.keys(obj)) {
    lines.push(k + "=" + String(obj[k]));
  }
  return lines.join("\n") + "\n";
}

let cache = { file: null, mtimeMs: -1, values: {} };

function readStore() {
  const file = storeFile();
  let mtimeMs = -1;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch {}
  if (cache.file === file && cache.mtimeMs === mtimeMs) return cache.values;
  let values = {};
  if (mtimeMs >= 0) {
    try { values = parseEnv(fs.readFileSync(file, "utf-8")); } catch {}
  }
  cache = { file, mtimeMs, values };
  return values;
}

function get(key) {
  const env = process.env[key];
  if (typeof env === "string" && env) return env;
  const stored = readStore()[key];
  return typeof stored === "string" && stored ? stored : "";
}

function last4(value) {
  const v = String(value || "");
  return v.length >= 4 ? v.slice(-4) : "";
}

function status() {
  const stored = readStore();
  const out = {};
  for (const key of MANAGED_KEYS) {
    const value = get(key);
    out[key] = {
      configured: !!value,
      last4: last4(value),
      source: !value ? null : (stored[key] ? "settings" : "environment"),
    };
  }
  return out;
}

function save(updates) {
  const file = storeFile();
  const stored = { ...readStore() };
  for (const key of MANAGED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(updates, key)) continue;
    const v = String(updates[key] || "").trim();
    if (v) {
      stored[key] = v;
      process.env[key] = v;
    } else {
      delete stored[key];
      delete process.env[key];
    }
  }
  // Any explicit edit ends legacy import: the old file is an import source,
  // not something the app depends on at runtime.
  stored[IMPORT_MARKER] = "1";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, serializeEnv(stored), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
  cache = { file, mtimeMs: -1, values: {} };
  readStore();
  return status();
}

// One-time import for machines that already have the old Keys/.env: copy any
// managed keys the store is missing, then mark the store so later launches
// (and later user edits) never read the legacy file again.
function importLegacyIfNeeded() {
  const stored = readStore();
  if (stored[IMPORT_MARKER]) return false;
  let legacy = null;
  try {
    if (fs.existsSync(LEGACY_ENV_FILE)) legacy = parseEnv(fs.readFileSync(LEGACY_ENV_FILE, "utf-8"));
  } catch {}
  if (!legacy) return false;
  const updates = {};
  for (const key of MANAGED_KEYS) {
    if (get(key)) continue;
    if (legacy[key]) updates[key] = legacy[key];
  }
  const imported = Object.keys(updates).length;
  save(updates);
  if (imported) console.log("PhotoTriage: imported " + imported + " existing key(s) into the per-user store.");
  return imported > 0;
}

module.exports = { MANAGED_KEYS, storeFile, get, status, save, importLegacyIfNeeded };
