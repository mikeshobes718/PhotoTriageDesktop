const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const os = require("os");
const sharp = require("sharp");
const { execSync, execFile, execFileSync } = require("child_process");
const { createAlbumAddQueue, createSerialAlbumWriter } = require("./album-add-queue");
const { createPrefs } = require("./app-prefs");
const { createJobStore } = require("./jobs-store");
const secrets = require("./secrets-store");

require("./env-loader").load();

const app = express();
const PORT = Number(process.env.PHOTOTRIAGE_PORT || process.env.PORT || 3456);

app.use(express.json({ limit: "50mb" }));
function sendIndex(_req, res) {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  res.sendFile(path.join(__dirname, "public", "index.html"));
}
app.get("/", sendIndex);
app.get("/index.html", sendIndex);
app.use(express.static(path.join(__dirname, "public")));

// ── Persistence ──────────────────────────────────────────────────
const DATA_DIR = process.env.PHOTOTRIAGE_DATA_DIR
  ? path.resolve(process.env.PHOTOTRIAGE_DATA_DIR)
  : path.join(__dirname, ".data");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const RESULTS_FILE = path.join(DATA_DIR, "results.json");
const RESULTS_JOURNAL = path.join(DATA_DIR, "results-journal.jsonl");
const ALBUM_LEDGER_FILE = path.join(DATA_DIR, "album-adds.json");
const PHASH_FILE = path.join(DATA_DIR, "phash.json");
const prefs = createPrefs(DATA_DIR);
const jobStore = createJobStore(DATA_DIR);
let healIncompleteOffloads = () => {};

// results.json is ~20MB, so rewriting it on a timer both churned the disk and
// lost every verdict paid for since the last write whenever a run was killed.
// New verdicts are appended to a journal the instant they arrive (a few hundred
// bytes) and folded back into results.json occasionally.
function loadResults() {
  let base = {};
  try { base = JSON.parse(fs.readFileSync(RESULTS_FILE, "utf-8")); } catch {}
  try {
    for (const line of fs.readFileSync(RESULTS_JOURNAL, "utf-8").split("\n")) {
      if (!line) continue;
      try { const [k, v] = JSON.parse(line); base[k] = v; } catch {}
    }
  } catch {}
  return base;
}
function saveResults(results) {
  const tmp = RESULTS_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(results));
  fs.renameSync(tmp, RESULTS_FILE);
}
function journalResult(key, rec) {
  try { fs.appendFileSync(RESULTS_JOURNAL, JSON.stringify([key, rec]) + "\n"); }
  catch (e) { console.error("journal append failed:", e.message); }
}
function compactResults(results) {
  saveResults(results);
  try { fs.rmSync(RESULTS_JOURNAL, { force: true }); } catch {}
}

// Ledger of UUIDs we have just added to each album. Photos.app does not flush
// album membership to its sqlite database promptly, so the DB alone
// under-reports membership right after a big add — which caused re-adds that
// stall Photos. The ledger covers only that flush window: each uuid is stamped
// with the time we added it, and entries past the window are dropped, because
// by then sqlite knows the truth and only sqlite knows whether the photo is
// still in the album. An unbounded ledger keeps claiming photos are in an album
// the user has since emptied.
const LEDGER_FLUSH_WINDOW_MS = 15 * 60 * 1000;

function loadAlbumLedger() {
  try { return JSON.parse(fs.readFileSync(ALBUM_LEDGER_FILE, "utf-8")); }
  catch { return {}; }
}
function saveAlbumLedger(ledger) {
  const tmp = ALBUM_LEDGER_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(ledger));
  fs.renameSync(tmp, ALBUM_LEDGER_FILE);
}
// Legacy entries were plain arrays with no timestamp, so there is no way to
// tell a fresh add from one whose photo left the album months ago. They are
// dropped and sqlite is used instead.
function freshAlbumAdds(albumName, ledger) {
  const entry = ledger[albumName];
  if (!entry || Array.isArray(entry)) return [];
  const cutoff = Date.now() - LEDGER_FLUSH_WINDOW_MS;
  return Object.keys(entry).filter((u) => entry[u] > cutoff);
}
function pruneAlbumLedger(ledger) {
  const cutoff = Date.now() - LEDGER_FLUSH_WINDOW_MS;
  let changed = false;
  for (const [name, entry] of Object.entries(ledger)) {
    if (!entry || Array.isArray(entry)) { delete ledger[name]; changed = true; continue; }
    for (const uuid of Object.keys(entry)) {
      if (!(entry[uuid] > cutoff)) { delete entry[uuid]; changed = true; }
    }
    if (!Object.keys(entry).length) { delete ledger[name]; changed = true; }
  }
  return changed;
}
function recordAlbumAdds(albumName, uuids) {
  if (!albumName || !uuids.length) return;
  const ledger = loadAlbumLedger();
  const prev = ledger[albumName];
  const entry = prev && !Array.isArray(prev) ? prev : {};
  const now = Date.now();
  for (const u of uuids) entry[u] = now;
  ledger[albumName] = entry;
  pruneAlbumLedger(ledger);
  saveAlbumLedger(ledger);
}

// ── Photos Library ───────────────────────────────────────────────
const PHOTOS_LIB = path.join(
  process.env.HOME,
  "Pictures",
  "Photos Library.photoslibrary"
);
const PHOTOS_DB = path.join(PHOTOS_LIB, "database", "Photos.sqlite");
const ORIGINALS_DIR = path.join(PHOTOS_LIB, "originals");
const DERIVATIVES_DIR = path.join(PHOTOS_LIB, "resources", "derivatives");

function queryPhotosDB(sql) {
  try {
    const cleanSql = sql.replace(/\n/g, " ");
    const raw = execSync(
      `sqlite3 -json "${PHOTOS_DB}" ${JSON.stringify(cleanSql)}`,
      { maxBuffer: 100 * 1024 * 1024, timeout: 30000 }
    );
    return JSON.parse(raw.toString().trim() || "[]");
  } catch (err) {
    console.error("SQLite error:", err.message);
    return [];
  }
}

// Cache derivative directory listings so we don't re-read a folder of
// thousands of files once per photo. Keyed by the first UUID char (the
// Photos library shards derivatives into 0-9/A-F subfolders). Each entry
// maps a 36-char UUID prefix to its first matching derivative file path.
const derivIndexCache = new Map();
const DERIV_INDEX_TTL = 10 * 60 * 1000;

function getDerivIndex(charKey) {
  const now = Date.now();
  const cached = derivIndexCache.get(charKey);
  if (cached && now - cached.built < DERIV_INDEX_TTL) return cached.map;

  const map = new Map();
  const dirs = [
    path.join(DERIVATIVES_DIR, charKey),
    path.join(DERIVATIVES_DIR, "masters", charKey),
  ];
  for (const d of dirs) {
    let files;
    try { files = fs.readdirSync(d); } catch { continue; }
    for (const f of files) {
      const key = f.slice(0, 36);
      if (!map.has(key)) map.set(key, path.join(d, f));
    }
  }
  derivIndexCache.set(charKey, { map, built: now });
  return map;
}

function findImagePath(uuid, filename, directory, preferOriginal = false) {
  const charKey = uuid.charAt(0).toUpperCase();

  const checkOriginal = () => {
    if (filename && directory) {
      const p = path.join(ORIGINALS_DIR, directory, filename);
      if (fs.existsSync(p)) return p;
    }
    return null;
  };

  const checkDerivatives = () => getDerivIndex(charKey).get(uuid) || null;

  if (preferOriginal) {
    return checkOriginal() || checkDerivatives();
  } else {
    return checkDerivatives() || checkOriginal();
  }
}

// ── Album helpers ────────────────────────────────────────────────
function albumExistsLive(albumName) {
  const escapedName = albumName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  try {
    const out = execFileSync("osascript", ["-l", "JavaScript", "-e",
      `var P=Application("Photos");P.launch();
var wanted="${escapedName}".trim().toLowerCase();
function nameHit(spec){var ns=[];try{ns=spec.name();}catch(e){}for(var i=0;i<ns.length;i++){if(ns[i]!=null&&String(ns[i]).trim().toLowerCase()===wanted)return true;}return false;}
function walk(fs){for(var i=0;i<fs.length;i++){try{if(nameHit(fs[i].albums))return true;}catch(e){}try{if(walk(fs[i].folders()))return true;}catch(e){}}return false;}
nameHit(P.albums)||walk(P.folders());`], { timeout: 30000 });
    return out.toString().trim() === "true";
  } catch {
    return true; // on error assume it exists (keeps the conservative skip set)
  }
}

function getAlbumPhotoUUIDs(albumName) {
  if (!albumName) return new Set();
  const escaped = albumName.replace(/'/g, "''");
  const dbUUIDs = new Set();

  // sqlite reads lag behind Photos.app's in-memory state. If the album was
  // just deleted, sqlite still shows its old members — so when Photos.app
  // says the album doesn't exist, trust that and use only our ledger.
  if (!albumExistsLive(albumName)) {
    const ledgerOnly = loadAlbumLedger();
    const list = freshAlbumAdds(albumName, ledgerOnly);
    console.log(`Album "${albumName}": not present in Photos.app (recent adds: ${list.length})`);
    return new Set(list);
  }

  try {
    const tables = queryPhotosDB(
      `SELECT name, sql FROM sqlite_master WHERE type='table' AND name LIKE 'Z_%ASSETS' AND sql LIKE '%ALBUM%'`
    );
    if (tables.length) {
      let junctionTable, albumCol, assetCol;
      for (const t of tables) {
        const colPart = t.sql.substring(t.sql.indexOf("("));
        const ac = colPart.match(/(Z_\d+ALBUMS)\b/);
        const sc = colPart.match(/(Z_\d+ASSETS)\b/);
        if (ac && sc) {
          junctionTable = t.name;
          albumCol = ac[1];
          assetCol = sc[1];
          break;
        }
      }
      if (junctionTable) {
        // a.ZTRASHEDSTATE = 0 matters: deleting an album in Photos leaves its
        // row and all its membership rows behind, so matching on title alone
        // counts the members of albums the user deleted long ago.
        const rows = queryPhotosDB(
          `SELECT ZASSET.ZUUID FROM ZASSET INNER JOIN "${junctionTable}" j ON j."${assetCol}" = ZASSET.Z_PK INNER JOIN ZGENERICALBUM a ON a.Z_PK = j."${albumCol}" WHERE a.ZTITLE = '${escaped}' AND a.ZTRASHEDSTATE = 0 AND ZASSET.ZTRASHEDSTATE = 0`
        );
        for (const r of rows) dbUUIDs.add(r.ZUUID);
      }
    }
  } catch (e) {
    console.error("Failed to query album members:", e.message);
  }

  // Union with the adds we made inside the flush window, which sqlite may not
  // have picked up yet. Anything older is sqlite's business alone.
  const dbCount = dbUUIDs.size;
  const ledger = loadAlbumLedger();
  const recent = freshAlbumAdds(albumName, ledger);
  let added = 0;
  for (const u of recent) if (!dbUUIDs.has(u)) { dbUUIDs.add(u); added++; }
  if (pruneAlbumLedger(ledger)) {
    try { saveAlbumLedger(ledger); } catch (e) { console.error("Ledger prune failed:", e.message); }
  }
  console.log(`Album "${albumName}": ${dbUUIDs.size} currently in album (${dbCount} from Photos db + ${added} added in the last ${LEDGER_FLUSH_WINDOW_MS / 60000} min not yet flushed)`);
  return dbUUIDs;
}

const ALBUM_BATCH_SIZE = 50;
const ALBUM_ADD_TIMEOUT_MS = 90000;

function buildAlbumScript(albumName, uuids) {
  const escapedName = albumName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const uuidList = uuids.map((u) => `"${u}/L0/001"`).join(",");
  // One osascript per batch. Prefer a single Photos.add of the whole list;
  // if that throws, fall back to per-item add inside this same process so we
  // do not pay another Photos.app launch. Still one writer: the Node queue
  // never overlaps osascripts.
  //
  // Find-or-create must never spawn a duplicate album: match the name
  // trimmed and case-insensitively, search folders too (the top-level
  // albums query can miss nested albums), reuse the fullest match when
  // several albums share the name, and retry the lookup before creating —
  // Photos can take a moment to surface an album a previous batch just made.
  return `
var Photos = Application("Photos");
Photos.launch();
var target = "${escapedName}";
function normName(n) {
  return (n == null ? "" : String(n)).trim().toLowerCase();
}
var wanted = normName(target);
function findAlbums() {
  var found = [];
  var names = [];
  try { names = Photos.albums.name(); } catch (e) {}
  for (var i = 0; i < names.length; i++) {
    if (normName(names[i]) === wanted) {
      try { found.push(Photos.albums[i]); } catch (e) {}
    }
  }
  function walkFolders(folders) {
    for (var i = 0; i < folders.length; i++) {
      var folder = folders[i];
      var subNames = [];
      try { subNames = folder.albums.name(); } catch (e) {}
      for (var j = 0; j < subNames.length; j++) {
        if (normName(subNames[j]) === wanted) {
          try { found.push(folder.albums[j]); } catch (e) {}
        }
      }
      try { walkFolders(folder.folders()); } catch (e) {}
    }
  }
  try { walkFolders(Photos.folders()); } catch (e) {}
  return found;
}
var album = null;
for (var attempt = 0; attempt < 3 && !album; attempt++) {
  var matches = findAlbums();
  if (matches.length) {
    album = matches[0];
    var most = -1;
    for (var k = 0; k < matches.length; k++) {
      var count = 0;
      try { count = matches[k].mediaItems.length; } catch (e) {}
      if (count > most) { most = count; album = matches[k]; }
    }
  } else if (attempt < 2) {
    delay(1);
  }
}
if (!album) {
  album = Photos.make({new: "album"});
  delay(1);
  album.name = target;
}
var ids = [${uuidList}];
var items = [];
for (var i = 0; i < ids.length; i++) {
  try { items.push(Photos.mediaItems.byId(ids[i])); } catch (e) {}
}
var added = 0;
if (items.length) {
  try {
    Photos.add(items, {to: album});
    added = items.length;
  } catch (e) {
    for (var j = 0; j < items.length; j++) {
      try { Photos.add([items[j]], {to: album}); added++; } catch (e2) {}
    }
  }
}
added;`;
}

function addPhotosToAlbumSync(albumName, uuids) {
  if (!albumName || !uuids.length) return 0;
  try {
    const result = execFileSync("osascript", ["-l", "JavaScript", "-e", buildAlbumScript(albumName, uuids)], {
      timeout: 240000,
    });
    return parseInt(result.toString().trim()) || 0;
  } catch (e) {
    console.error("Album add failed:", e.message);
    return 0;
  }
}

function addPhotosToAlbumAsync(albumName, uuids, isCancelled, runId) {
  if (!albumName || !uuids.length) return Promise.resolve(0);
  const cancelled = () => (runId && cancelledRuns.has(runId)) || (typeof isCancelled === "function" && isCancelled());
  if (cancelled()) return Promise.resolve(0);
  return new Promise((resolve) => {
    const child = execFile("osascript", ["-l", "JavaScript", "-e", buildAlbumScript(albumName, uuids)], { timeout: ALBUM_ADD_TIMEOUT_MS }, (err, stdout) => {
      albumJobMap.delete(child);
      if (cancelled()) { resolve(0); return; }
      if (err) { console.error("Album add failed:", err.message); resolve(0); return; }
      resolve(parseInt(stdout.toString().trim()) || 0);
    });
    albumJobMap.set(child, runId || "");
    if (cancelled()) {
      try { if (child.pid) process.kill(child.pid, "SIGKILL"); } catch (e) {}
      try { child.kill("SIGKILL"); } catch (e) {}
    }
  });
}

const addPhotosToAlbumSerialized = createSerialAlbumWriter(addPhotosToAlbumAsync);

// ── On-demand iCloud download via Photos.app export ──────────────
// macOS won't grant Photos (TCC) access to a spawned CLI tool, but it
// already lets us automate Photos.app (the same permission the album
// feature uses). Asking Photos to export an asset forces it to download
// the iCloud original, which we then read, classify, and delete. Exports
// are throttled with a small semaphore so we don't flood Photos.app with
// parallel Apple Events.
const ICLOUD_EXPORT_DIR = path.join(os.tmpdir(), "phototriage_icloud");
const ICLOUD_EXPORT_CONCURRENCY = 3;
let exportSlots = ICLOUD_EXPORT_CONCURRENCY;
const exportWaiters = [];

function acquireExportSlot() {
  if (exportSlots > 0) { exportSlots--; return Promise.resolve(); }
  return new Promise((resolve) => exportWaiters.push(resolve));
}

function releaseExportSlot() {
  const next = exportWaiters.shift();
  if (next) { next(); } else { exportSlots++; }
}

function buildExportScript(uuid, destDir, usingOriginals) {
  return `
    function run() {
      const Photos = Application("Photos");
      Photos.launch();
      const item = Photos.mediaItems.byId(${JSON.stringify(uuid + "/L0/001")});
      Photos.export([item], { to: Path(${JSON.stringify(destDir)}), usingOriginals: ${usingOriginals ? "true" : "false"} });
      return "ok";
    }
  `;
}

async function exportFromPhotos(uuid, usingOriginals = false) {
  await acquireExportSlot();
  const destDir = path.join(ICLOUD_EXPORT_DIR, uuid);
  try {
    try { fs.mkdirSync(destDir, { recursive: true }); } catch {}
    await new Promise((resolve, reject) => {
      execFile(
        "osascript",
        ["-l", "JavaScript", "-e", buildExportScript(uuid, destDir, usingOriginals)],
        { timeout: 120000 },
        (err) => (err ? reject(err) : resolve())
      );
    });
    const files = fs.readdirSync(destDir).filter((f) => !f.startsWith("."));
    return files.length ? path.join(destDir, files[0]) : null;
  } catch (e) {
    return null;
  } finally {
    releaseExportSlot();
  }
}

function cleanupExport(uuid) {
  try { fs.rmSync(path.join(ICLOUD_EXPORT_DIR, uuid), { recursive: true, force: true }); } catch {}
}

const CORE_DATA_EPOCH = 978307200;

// ── Helpers ──────────────────────────────────────────────────────
const IMAGE_EXTS = new Set([
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif", ".tiff", ".tif", ".bmp",
]);

function scanFolder(folderPath) {
  const items = [];
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (IMAGE_EXTS.has(path.extname(entry.name).toLowerCase())) {
        try {
          const stat = fs.statSync(full);
          items.push({
            id: crypto.createHash("md5").update(full).digest("hex"),
            filePath: full,
            fileName: entry.name,
            fileSize: stat.size,
            modifiedMs: stat.mtimeMs,
            source: "folder",
          });
        } catch {}
      }
    }
  }
  walk(folderPath);
  return items;
}

function makeCacheKey(source, itemId, rpHash, modelId) {
  return `${source}-${itemId}-${rpHash}-${modelId}`;
}

// Case and spacing changes to the rules box used to invalidate every cached
// verdict in the library, so fixing a typo meant re-paying for 82k photos.
function normalizeRules(description) {
  return String(description || "").toLowerCase().replace(/\s+/g, " ").trim();
}
function rulePackHash(description) {
  return crypto.createHash("md5").update(normalizeRules(description)).digest("hex").slice(0, 12);
}
function legacyRulePackHash(description) {
  return crypto.createHash("md5").update(String(description || "")).digest("hex").slice(0, 12);
}

// A verdict from an equal or stronger model answers the same question, so
// switching models should not re-bill photos that are already classified.
// Measured agreement between Flash Lite and 3.7 Flash on the same photo is
// 95.6%, i.e. the same as asking one model twice.
const MODEL_RANK = {
  "google/gemini-3.1-pro-preview": 4,
  "google/gemini-3.7-flash": 3,
  "google/gemini-3.1-flash-lite": 2,
  "qwen/qwen3.7-flash": 1,
};
// Anything unlisted ranks lowest, so an old verdict from some free or
// experimental model never silently substitutes for the model you picked.
function modelRank(modelId) {
  return MODEL_RANK[modelId] || 1;
}

// ── Perceptual hash index (near-duplicate verdict reuse) ─────────
// 45% of this library is a near-duplicate of another photo. Reusing a verdict
// instead of paying again only makes sense where it is at least as reliable as
// re-asking the model, so reuse is gated on a tight hamming distance plus the
// same pixel dimensions and a capture time within an hour. Measured on already
// labelled pairs that combination agrees 96.9%, above the 95.6% the model
// manages against itself.
const DUP_HAMMING = 2;
const DUP_TIME_WINDOW = 3600;

function loadPhashIndex() {
  try {
    const raw = JSON.parse(fs.readFileSync(PHASH_FILE, "utf-8"));
    return raw.hashes || {};
  } catch { return {}; }
}
function savePhashIndex(hashes) {
  try {
    const tmp = PHASH_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ built: Date.now(), hashes }));
    fs.renameSync(tmp, PHASH_FILE);
  } catch (e) { console.error("phash save failed:", e.message); }
}

function popcount32(x) {
  x = x - ((x >> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >> 2) & 0x33333333);
  x = (x + (x >> 4)) & 0x0f0f0f0f;
  return (x * 0x01010101) >> 24;
}
function hashDistance(a, b) {
  return popcount32((a[0] ^ b[0]) >>> 0) + popcount32((a[1] ^ b[1]) >>> 0);
}

// Same 8x8 average hash as the duplicates scan, stored as two 32-bit halves so
// it survives JSON without BigInt.
async function perceptualHashPair(imagePath) {
  const { data } = await sharp(imagePath)
    .resize(8, 8, { fit: "fill" })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let sum = 0;
  for (let i = 0; i < 64; i++) sum += data[i];
  const avg = sum / 64;
  let hi = 0, lo = 0;
  for (let i = 0; i < 32; i++) if (data[i] >= avg) lo |= (1 << i);
  for (let i = 32; i < 64; i++) if (data[i] >= avg) hi |= (1 << (i - 32));
  return [hi >>> 0, lo >>> 0];
}

async function makeUploadBase64(imagePath) {
  const buf = await sharp(imagePath)
    .resize(768, 768, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 65, mozjpeg: true })
    .toBuffer();
  return buf.toString("base64");
}

// 64-bit average hash (aHash). Two photos of the same scene differ by only a
// few bits even after re-save/resize, so hamming distance <= 6 ≈ duplicate.
async function perceptualHash(imagePath) {
  const { data } = await sharp(imagePath)
    .resize(8, 8, { fit: "fill" })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let sum = 0;
  for (let i = 0; i < 64; i++) sum += data[i];
  const avg = sum / 64;
  let hash = 0n;
  for (let i = 0; i < 64; i++) {
    if (data[i] >= avg) hash |= (1n << BigInt(i));
  }
  return hash;
}

function hamming64(a, b) {
  let x = a ^ b;
  let n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}

// ── Active scan state (for stop control) ─────────────────────────
// One entry per run so overlapping classify/duplicates streams are each
// stoppable, and so the handle stays until album work has drained or been
// discarded rather than being nulled the instant Stop is clicked.
const activeScans = new Map();
const albumJobMap = new Map();
const cancelledRuns = new Set();

function beginScan(kind, abortController, queue, jobId) {
  const runId = jobId || crypto.randomBytes(8).toString("hex");
  cancelledRuns.delete(runId);
  activeScans.set(runId, { kind, abortController, queue, jobId: runId });
  return runId;
}

function endScan(runId) {
  activeScans.delete(runId);
}

function killAlbumJobs(runId) {
  if (runId) cancelledRuns.add(runId);
  for (const [child, id] of [...albumJobMap]) {
    if (runId && id !== runId) continue;
    const pid = child.pid;
    try { if (pid) process.kill(pid, "SIGKILL"); } catch (e) {}
    try { child.kill("SIGKILL"); } catch (e) {}
    albumJobMap.delete(child);
  }
}

// ── API: Scan Photos Library ─────────────────────────────────────
app.get("/api/photos/scan", (req, res) => {
  const offset = parseInt(req.query.offset) || 0;
  const limit = parseInt(req.query.limit) || 200;
  const countOnly = req.query.countOnly === "true";

  if (countOnly) {
    const rows = queryPhotosDB(
      "SELECT COUNT(*) as cnt FROM ZASSET WHERE ZTRASHEDSTATE=0 AND ZHIDDEN=0 AND ZKIND=0"
    );
    return res.json({ count: rows[0]?.cnt || 0 });
  }

  const rows = queryPhotosDB(
    `SELECT ZUUID, ZFILENAME, ZDIRECTORY, ZWIDTH, ZHEIGHT, ZDATECREATED, ZUNIFORMTYPEIDENTIFIER
     FROM ZASSET WHERE ZTRASHEDSTATE=0 AND ZHIDDEN=0 AND ZKIND=0
     ORDER BY ZDATECREATED DESC
     LIMIT ${limit} OFFSET ${offset}`
  );

  const items = rows.map((r) => ({
    id: r.ZUUID,
    uuid: r.ZUUID,
    fileName: r.ZFILENAME,
    directory: r.ZDIRECTORY,
    width: r.ZWIDTH,
    height: r.ZHEIGHT,
    dateCreated: r.ZDATECREATED,
    uti: r.ZUNIFORMTYPEIDENTIFIER,
    source: "photos",
  }));

  res.json({ items, count: items.length, offset });
});

// ── API: Photos thumbnail ────────────────────────────────────────
app.get("/api/photos/thumbnail/:uuid", async (req, res) => {
  const { uuid } = req.params;
  const filename = req.query.filename || "";
  const directory = req.query.directory || "";
  const full = req.query.full === "true";

  const imgPath = findImagePath(uuid, filename, directory, full);
  if (!imgPath) {
    return res.status(404).send("No thumbnail available (iCloud only)");
  }

  if (full) {
    res.set("Cache-Control", "public, max-age=86400");
    return fs.createReadStream(imgPath).pipe(res);
  }

  try {
    const buf = await sharp(imgPath)
      .resize(300, 300, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .toBuffer();
    res.set("Content-Type", "image/jpeg");
    res.set("Cache-Control", "public, max-age=86400");
    res.send(buf);
  } catch (err) {
    res.status(500).send("Thumbnail failed: " + err.message);
  }
});

// ── API: Folder scan (existing) ──────────────────────────────────
app.post("/api/scan", (req, res) => {
  const { folderPath } = req.body;
  if (!folderPath || !fs.existsSync(folderPath)) {
    return res.status(400).json({ error: "Folder not found" });
  }
  const items = scanFolder(folderPath);
  res.json({ items, count: items.length });
});

// ── API: Folder thumbnail (existing) ─────────────────────────────
app.get("/api/thumbnail/:id", async (req, res) => {
  const { filePath } = req.query;
  const full = req.query.full === "true";

  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).send("File not found");
  }

  if (full) {
    res.set("Cache-Control", "public, max-age=86400");
    return fs.createReadStream(filePath).pipe(res);
  }

  try {
    const buf = await sharp(filePath)
      .resize(300, 300, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .toBuffer();
    res.set("Content-Type", "image/jpeg");
    res.set("Cache-Control", "public, max-age=3600");
    res.send(buf);
  } catch (err) {
    res.status(500).send("Thumbnail generation failed");
  }
});

const CURATED_MODELS = [
  // ── Cloud (OpenRouter) ───────────────────────────────────────────
  { id: "google/gemini-3.1-flash-lite", name: "Gemini 3.1 Flash Lite", tag: "Cloud · Default · Best value", local: false },
  { id: "google/gemini-3.7-flash", name: "Gemini 3.7 Flash", tag: "Cloud · Best photo accuracy", local: false },
  { id: "qwen/qwen3.7-flash", name: "Qwen 3.7 Flash", tag: "Cloud · Fallback · Cheapest", local: false },
  // ── Local (Ollama) ───────────────────────────────────────────────
  { id: "ollama:gemma3:4b", name: "Gemma 3 4B", tag: "Local · Free · Best small", local: true },
  { id: "ollama:minicpm-v", name: "MiniCPM-V", tag: "Local · Free · Good quality", local: true },
  { id: "ollama:llama3.2-vision:11b", name: "Llama 3.2 Vision 11B", tag: "Local · Free · Highest quality, slowest", local: true },
];
const DEFAULT_MODEL_ID = "google/gemini-3.1-flash-lite";
const FALLBACK_MODEL_ID = "qwen/qwen3.7-flash";

function isLocalModel(modelId) {
  return String(modelId).startsWith("ollama:");
}

function ollamaModelName(modelId) {
  return modelId.replace(/^ollama:/, "");
}

function resolveModelId(modelId) {
  const allowed = CURATED_MODELS.map((m) => m.id);
  return allowed.includes(modelId) ? modelId : DEFAULT_MODEL_ID;
}

// The JSON schema is billed as prompt tokens on every single photo, and each
// required field costs completion tokens too. Dropping `match` (redundant with
// route) and `safetyNotes` (never shown in the UI) measured 11% cheaper per
// photo with no change in agreement.
const TRIAGE_SCHEMA = {
  type: "object",
  properties: {
    route: { type: "string", enum: ["ignore", "review", "match"] },
    confidence: { type: "number" },
    primaryLabel: { type: "string" },
    shortReason: { type: "string" },
  },
  required: ["route", "confidence", "primaryLabel", "shortReason"],
  additionalProperties: false,
};

// Local models get the older schema: Ollama's grammar-constrained output is
// happier with an explicit boolean and there is no token cost at home.
const TRIAGE_SCHEMA_LOCAL = {
  type: "object",
  properties: {
    match: { type: "boolean" },
    route: { type: "string", enum: ["ignore", "review", "match"] },
    confidence: { type: "number" },
    primaryLabel: { type: "string" },
    shortReason: { type: "string" },
  },
  required: ["match", "route", "confidence", "primaryLabel", "shortReason"],
  additionalProperties: false,
};

// Gemini bills an image at a flat token count that depends on this setting, not
// on the pixels we send. Measured over 150 photos against Gemini 3.7 Flash
// labels, per 82k library:
//   full   $31.13, recall 96.0%
//   medium $20.18, recall 94.7%   <- default
//   low    $14.73, recall 92.0%
const IMAGE_DETAIL = {
  full: null,
  medium: "MEDIA_RESOLUTION_MEDIUM",
  low: "MEDIA_RESOLUTION_LOW",
};
const DEFAULT_IMAGE_DETAIL = "medium";

// Returns { endpoint, headers, body, parse } so the caller can treat local
// (Ollama native /api/chat) and cloud (OpenRouter OpenAI-compat) uniformly.
//
// For local models we use Ollama's NATIVE structured-output mode: passing the
// JSON schema in the `format` field constrains generation to valid JSON every
// time (benchmarked 4/4 vs 0/4 with prompt-only). Tuned options keep it as
// fast as the hardware allows: low context, capped output, deterministic, and
// keep_alive so the model stays resident between photos.
function buildRequest(modelId, rules, b64, apiKey, focus, imageDetail) {
  const isLocal = isLocalModel(modelId);

  const FOCUS_HINTS = {
    receipts: "PRIORITY: receipts, invoices, bills, order/payment confirmations, boarding passes, bank/transfer receipts, tickets. If it shows a transaction, payment, order summary, or travel document, route it 'match'. Only route 'match' for screenshots/blurry if they ALSO contain a receipt/transaction.",
    screenshots: "PRIORITY: screenshots of apps, chats, maps, social media, settings, web pages. Route any clear screen capture 'match'. Receipts only count if shown as a screenshot.",
    blurry: "PRIORITY: blurry, dark, accidental, unreadable, or junk photos. Route those 'match'. Clear receipts/screenshots only count if also low-quality.",
  };
  const focusHint = FOCUS_HINTS[focus] || "";

  const sysLocal = "Classify the photo against the user's rules. Fill every field. route: 'match'=clearly matches; 'ignore'=clearly does not; 'review'=uncertain. " + focusHint;
  const sysCloud = "You are a photo triage assistant. Analyze the image against the user's rules. " + focusHint + " Respond ONLY with valid JSON matching the provided schema.";

  if (isLocal) {
    const body = {
      model: ollamaModelName(modelId),
      messages: [
        { role: "system", content: sysLocal },
        { role: "user", content: `Rules: ${rules}`, images: [b64] },
      ],
      format: TRIAGE_SCHEMA_LOCAL,
      stream: false,
      keep_alive: "5m",
      options: { temperature: 0, num_ctx: 2048, num_predict: 160 },
    };
    return {
      endpoint: "http://localhost:11434/api/chat",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      parse: (data) => data.message?.content,
    };
  }

  const body = {
    model: modelId,
    messages: [
      { role: "system", content: sysCloud },
      { role: "user", content: [
        { type: "text", text: `Rules: ${rules}` },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } },
      ]},
    ],
    // Gemini 3.x spends 90-150 tokens on reasoning before emitting any JSON and
    // refuses `reasoning: { enabled: false }` outright, so a tight max_tokens
    // truncates the answer mid-object and every truncation burned a paid call
    // before falling back. Minimal effort plus real headroom keeps it one call.
    max_tokens: 600,
    reasoning: { effort: "minimal" },
    response_format: {
      type: "json_schema",
      json_schema: { name: "triage_classification", strict: true, schema: TRIAGE_SCHEMA },
    },
  };
  const mediaResolution = IMAGE_DETAIL[imageDetail || DEFAULT_IMAGE_DETAIL];
  if (mediaResolution) body.media_resolution = mediaResolution;
  return {
    endpoint: "https://openrouter.ai/api/v1/chat/completions",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    parse: (data) => data.choices?.[0]?.message?.content,
  };
}

function parseClassification(content) {
  let classification;
  try { classification = JSON.parse(content); }
  catch {
    const m = content && content.match(/\{[\s\S]*\}/);
    if (m) classification = JSON.parse(m[0]);
    else throw new Error("no JSON object found");
  }
  if (typeof classification.route !== "string") {
    classification.route = classification.match === true ? "match" : "ignore";
  }
  classification.route = ["match", "review", "ignore"].includes(classification.route) ? classification.route : "review";
  if (typeof classification.confidence !== "number") classification.confidence = 0.5;
  if (!classification.primaryLabel) classification.primaryLabel = "";
  if (!classification.shortReason) classification.shortReason = "";
  classification.match = classification.route === "match";
  return classification;
}

function isCreditOrAuthError(status) {
  return status === 401 || status === 402 || status === 403;
}

function shouldFallback(status) {
  if (isCreditOrAuthError(status)) return false;
  return status === 0 || status === 429 || status >= 500;
}

async function invokeModel(modelId, rules, b64, apiKey, abortSignal, focus, imageDetail) {
  const isLocal = isLocalModel(modelId);
  const req = buildRequest(modelId, rules, b64, apiKey, focus, imageDetail);
  const MAX_ATTEMPTS = isLocal ? 1 : 3;
  const PER_CALL_TIMEOUT_MS = isLocal ? 180000 : 45000;
  let apiRes = null;
  let lastStatus = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (abortSignal && abortSignal.aborted) return { ok: false, aborted: true, status: 0 };
    try {
      apiRes = await fetch(req.endpoint, {
        method: "POST",
        headers: req.headers,
        signal: AbortSignal.any([abortSignal, AbortSignal.timeout(PER_CALL_TIMEOUT_MS)].filter(Boolean)),
        body: req.body,
      });
    } catch (e) {
      if (abortSignal && abortSignal.aborted) return { ok: false, aborted: true, status: 0 };
      lastStatus = 0;
      if (attempt === MAX_ATTEMPTS) break;
      await new Promise((r) => setTimeout(r, 600 * attempt));
      continue;
    }
    if (apiRes.ok) break;
    lastStatus = apiRes.status;
    const retryable = !isLocal && (apiRes.status === 429 || apiRes.status >= 500);
    if (!retryable || attempt === MAX_ATTEMPTS) break;
    const waitMs = (apiRes.status === 429 ? 1500 : 600) * attempt;
    await new Promise((r) => setTimeout(r, waitMs));
  }
  if (!apiRes || !apiRes.ok) {
    return { ok: false, status: lastStatus, error: `API ${lastStatus || "timeout"}` };
  }
  const data = await apiRes.json();
  const content = req.parse(data);
  try {
    return { ok: true, status: apiRes.status, classification: parseClassification(content), usedModel: modelId };
  } catch {
    return { ok: false, status: apiRes.status, error: "Malformed JSON", usedModel: modelId };
  }
}

async function classifyWithFallback(primaryId, rules, b64, apiKey, abortSignal, focus, imageDetail) {
  const primary = await invokeModel(primaryId, rules, b64, apiKey, abortSignal, focus, imageDetail);
  if (primary.aborted) return primary;
  if (primary.ok) return primary;

  const canFallback = !isLocalModel(primaryId) &&
    primaryId !== FALLBACK_MODEL_ID &&
    (shouldFallback(primary.status) || primary.error === "Malformed JSON");
  if (!canFallback) return primary;

  const fallback = await invokeModel(FALLBACK_MODEL_ID, rules, b64, apiKey, abortSignal, focus, imageDetail);
  if (fallback.aborted) return fallback;
  if (fallback.ok) {
    fallback.fellBack = true;
    fallback.primaryError = primary.error;
    return fallback;
  }
  return primary;
}

// ── API: Stream classify (SSE) ───────────────────────────────────
app.get("/api/classify-stream", async (req, res) => {
  const resumeJobId = String(req.query.resumeJobId || "");
  if (resumeJobId && jobStore.addClient(resumeJobId, res)) {
    return;
  }
  const refused = jobStore.refuseKind("rules");
  if (refused) {
    return res.status(409).json(refused);
  }

  if (req.query.lockOnly === "1") {
    const job = jobStore.create({ kind: "rules", params: { lockOnly: true } });
    const abortController = new AbortController();
    jobStore.registerLive(job.id, "rules", abortController);
    if (!res.headersSent) res.writeHead(200, jobStore.SSE_HEADERS);
    jobStore.addClient(job.id, res);
    const dummyQueue = { discard: () => ({ batches: 0, photos: 0 }) };
    const runId = beginScan("rules", abortController, dummyQueue, job.id);
    jobStore.broadcast(job.id, { type: "init", lockOnly: true, total: 0, jobId: job.id });
    const beat = setInterval(() => {
      if (abortController.signal.aborted) { clearInterval(beat); return; }
      jobStore.touch(job.id, { processed: 0, total: 0 });
      jobStore.broadcast(job.id, { type: "progress", processed: 0, total: 0, lockOnly: true });
    }, 2000);
    abortController.signal.addEventListener("abort", () => {
      clearInterval(beat);
      jobStore.broadcast(job.id, { type: "fatal", error: "Stopped." });
      jobStore.finish(job.id, "stopped", { processed: 0, total: 0 });
      endScan(runId);
    });
    return;
  }

  const prev = resumeJobId ? jobStore.get(resumeJobId) : null;
  if (prev && prev.kind === "rules" && !jobStore.isLiveId(prev.id) && req.query.confirm !== "1") {
    return res.status(400).json({
      error: "Resume of a Rules scan needs an explicit confirm. Photos already classified under these rules are not billed again.",
      jobId: prev.id,
      kind: "rules",
    });
  }
  const p = (prev && prev.kind === "rules" && prev.params) ? prev.params : {};
  const rules = req.query.rules || p.rules || "";
  const focus = req.query.focus || p.focus || "";
  const modelId = resolveModelId(req.query.modelId || p.modelId);
  const startOffset = parseInt(req.query.startOffset) || 0;
  const batchSize = parseInt(req.query.batchSize) || 500;
  const albumName = (req.query.albumName != null ? req.query.albumName : p.albumName) || "";
  const rawConcurrency = parseInt(req.query.concurrency || p.concurrency) || 8;
  const concurrencyMax = isLocalModel(req.query.modelId || p.modelId || "") ? 1 : 50;
  const concurrency = Math.min(Math.max(rawConcurrency, 1), concurrencyMax);
  const dateFrom = req.query.dateFrom || p.dateFrom || "";
  const dateTo = req.query.dateTo || p.dateTo || "";
  const downloadICloud = req.query.downloadICloud === "1" || req.query.downloadICloud === "true" || p.downloadICloud === true;
  const imageDetailRaw = req.query.imageDetail || p.imageDetail;
  const imageDetail = IMAGE_DETAIL[imageDetailRaw] !== undefined ? imageDetailRaw : DEFAULT_IMAGE_DETAIL;
  const reuseDuplicates = req.query.reuseDuplicates !== "0" && req.query.reuseDuplicates !== "false" && p.reuseDuplicates !== false;
  const apiKey = secrets.get("OPENROUTER_API_KEY");

  if (!apiKey) {
    res.status(500).json({ error: "No OpenRouter API key yet. Open Settings and add your key first." });
    return;
  }

  const job = (prev && prev.kind === "rules")
    ? jobStore.markRunning(prev.id)
    : jobStore.create({
      kind: "rules",
      params: { rules, modelId, albumName, concurrency, dateFrom, dateTo, downloadICloud, imageDetail, reuseDuplicates, focus },
    });

  const abortController = new AbortController();
  jobStore.registerLive(job.id, "rules", abortController);
  if (!res.headersSent) res.writeHead(200, jobStore.SSE_HEADERS);
  jobStore.addClient(job.id, res);

  let dateFilter = "";
  if (dateFrom) {
    const ts = Math.floor(new Date(dateFrom).getTime() / 1000) - CORE_DATA_EPOCH;
    dateFilter += ` AND ZDATECREATED >= ${ts}`;
  }
  if (dateTo) {
    const ts = Math.floor(new Date(dateTo + "T23:59:59").getTime() / 1000) - CORE_DATA_EPOCH;
    dateFilter += ` AND ZDATECREATED <= ${ts}`;
  }

  const rpHash = rulePackHash(rules);
  const legacyRpHash = legacyRulePackHash(rules);
  const allResults = loadResults();
  const scanStartMs = Date.now();

  const baseWhere = `ZTRASHEDSTATE=0 AND ZHIDDEN=0 AND ZKIND=0${dateFilter}`;
  const totalRows = queryPhotosDB(`SELECT COUNT(*) as cnt FROM ZASSET WHERE ${baseWhere}`);
  const total = totalRows[0]?.cnt || 0;

  const existingAlbumUUIDs = albumName ? getAlbumPhotoUUIDs(albumName) : new Set();

  // Every verdict already paid for under these rules, keyed by photo, keeping
  // the strongest model's answer. This is what stops a model switch, a reworded
  // rule pack, or a restarted run from re-billing work already done.
  const minRank = modelRank(modelId);
  const rpMatches = new Set([rpHash, legacyRpHash]);
  const priorVerdicts = new Map();
  for (const rec of Object.values(allResults)) {
    if (!rec || !rec.uuid || !rec.route) continue;
    if (!rpMatches.has(rec.rulePackHash)) continue;
    if (modelRank(rec.modelId) < minRank) continue;
    const cur = priorVerdicts.get(rec.uuid);
    if (!cur || modelRank(rec.modelId) > modelRank(cur.modelId)) priorVerdicts.set(rec.uuid, rec);
  }

  // Near-duplicate lookup. Buckets hold only photos that already have a verdict
  // under these rules, so an unseen photo can inherit one for free.
  const phashes = reuseDuplicates ? loadPhashIndex() : {};
  let phashDirty = false;
  const dupBuckets = new Map();
  const shapeByUuid = new Map();
  if (reuseDuplicates && priorVerdicts.size) {
    const shapeRows = queryPhotosDB(
      `SELECT ZUUID, ZWIDTH, ZHEIGHT, ZDATECREATED FROM ZASSET WHERE ${baseWhere}`
    );
    for (const r of shapeRows) {
      shapeByUuid.set(r.ZUUID, { w: r.ZWIDTH || 0, h: r.ZHEIGHT || 0, t: r.ZDATECREATED || 0 });
    }
    for (const [uuid, rec] of priorVerdicts) {
      const h = phashes[uuid];
      const shape = shapeByUuid.get(uuid);
      if (!h || !shape) continue;
      const key = `${h[0] >>> 20}:${shape.w}x${shape.h}`;
      if (!dupBuckets.has(key)) dupBuckets.set(key, []);
      dupBuckets.get(key).push({ h, t: shape.t, rec });
    }
  }

  function findDuplicateVerdict(uuid, h, shape) {
    if (!h || !shape) return null;
    const bucket = dupBuckets.get(`${h[0] >>> 20}:${shape.w}x${shape.h}`);
    if (!bucket) return null;
    for (const cand of bucket) {
      if (Math.abs(cand.t - shape.t) > DUP_TIME_WINDOW) continue;
      if (hashDistance(cand.h, h) <= DUP_HAMMING) return cand.rec;
    }
    return null;
  }

  let processed = 0;
  let matches = 0;
  let cacheHits = 0;
  let modelReused = 0;
  let dupReused = 0;
  let paidCalls = 0;
  let skipped = 0;
  let albumSkipped = 0;
  let errors = 0;
  let addedToAlbum = 0;
  let downloaded = 0;
  let downloading = 0;
  let fallbacks = 0;
  let inFlight = 0;
  let creditFails = 0;
  let errorEventsSent = 0;
  let offset = startOffset;
  let dirty = false;

  function write(data) {
    jobStore.broadcast(job.id, data);
  }

  write({
    type: "init", total, startOffset, concurrency,
    albumName: albumName || null,
    albumExistingCount: existingAlbumUUIDs.size,
    dateFrom: dateFrom || null, dateTo: dateTo || null,
    modelId, fallbackModelId: isLocalModel(modelId) ? null : FALLBACK_MODEL_ID,
    imageDetail, reuseDuplicates,
    priorVerdicts: priorVerdicts.size,
  });

  // Durability is the journal's job now; this only decides when to fold the
  // journal back into results.json so it does not grow without bound.
  let sinceCompact = 0;
  function recordVerdict(key, rec) {
    allResults[key] = rec;
    journalResult(key, rec);
    dirty = true;
    if (++sinceCompact >= 2000) {
      sinceCompact = 0;
      compactResults(allResults);
      dirty = false;
    }
  }

  let albumQueue = null;
  function albumScanFields() {
    const pending = albumQueue ? albumQueue.queuedPhotos() : 0;
    const albumInFlight = albumQueue && typeof albumQueue.inFlight === "function" ? albumQueue.inFlight() : 0;
    const busy = !!(albumQueue && albumQueue.busy);
    let phase = "classify";
    if (downloading > 0) phase = "downloading";
    if (albumName && total > 0 && processed >= total && inFlight === 0 && (pending > 0 || albumInFlight > 0 || busy || addedToAlbum < matches)) {
      phase = "album_add";
    }
    const albumBatchSize = albumQueue && typeof albumQueue.nextBatchSize === "function" ? albumQueue.nextBatchSize() : albumInFlight;
    return {
      albumName: albumName || null,
      albumPending: pending,
      albumInFlight,
      albumBatchSize,
      phase,
    };
  }
  function stats() {
    return {
      processed, total, cacheHits, modelReused, dupReused, paidCalls, matches, skipped, albumSkipped, errors,
      addedToAlbum, downloaded, downloading, fallbacks, inFlight, elapsedMs: Date.now() - scanStartMs, concurrency,
      ...albumScanFields(),
    };
  }

  const matchUUIDs = [];
  albumQueue = createAlbumAddQueue({
    abortController,
    albumName,
    batchSize: ALBUM_BATCH_SIZE,
    skipUUIDs: existingAlbumUUIDs,
    addBatch: (name, uuids, isCancelled) => addPhotosToAlbumSerialized(name, uuids, isCancelled, job.id),
    recordAdds: recordAlbumAdds,
    onAdded: (count) => {
      addedToAlbum += count;
      write({ type: "album_add", added: count, addedTotal: addedToAlbum, albumName, ...stats() });
    },
  });
  const runId = beginScan("rules", abortController, albumQueue, job.id);

  const heartbeat = setInterval(() => {
    if (abortController.signal.aborted) {
      clearInterval(heartbeat);
      return;
    }
    const s = stats();
    jobStore.touch(job.id, s);
    write({ type: "progress", heartbeatAt: Date.now(), startedAt: job.startedAt, ...s });
    albumQueue.flush();
  }, 2000);

  function handleMatch(uuid) {
    matches++;
    matchUUIDs.push(uuid);
    if (albumName && !existingAlbumUUIDs.has(uuid)) albumQueue.enqueue(uuid);
  }

  async function classifyOne(row) {
    if (abortController.signal.aborted) return;

    const uuid = row.ZUUID;
    processed++;
    inFlight++;
    try {
    if (albumName && existingAlbumUUIDs.has(uuid)) {
      albumSkipped++;
      write({ type: "skip", uuid, reason: "already_in_album", ...stats() });
      return;
    }

    const key = makeCacheKey("photos", uuid, rpHash, modelId);
    const cached = allResults[key];
    if (cached && cached.route) {
      cacheHits++;
      if (cached.route === "match") handleMatch(uuid);
      write({
        type: "cached", uuid, source: "photos", route: cached.route,
        fileName: cached.fileName, directory: cached.directory,
        primaryLabel: cached.primaryLabel, shortReason: cached.shortReason,
        confidence: cached.confidence, ...stats(),
      });
      return;
    }

    // Answered before under these rules by this model or a stronger one, just
    // under a different cache key (model switch, or reworded rules).
    const prior = priorVerdicts.get(uuid);
    if (prior && prior.route) {
      modelReused++;
      cacheHits++;
      recordVerdict(key, { ...prior, rulePackHash: rpHash, reusedFrom: prior.modelId });
      if (prior.route === "match") handleMatch(uuid);
      write({
        type: "cached", uuid, source: "photos", route: prior.route,
        fileName: prior.fileName || row.ZFILENAME, directory: prior.directory || row.ZDIRECTORY,
        primaryLabel: prior.primaryLabel, shortReason: prior.shortReason,
        confidence: prior.confidence, reusedFrom: prior.modelId, ...stats(),
      });
      return;
    }

    let imgPath = findImagePath(uuid, row.ZFILENAME, row.ZDIRECTORY);
    let isTempDownload = false;
    if (!imgPath) {
      if (!downloadICloud) {
        skipped++;
        write({ type: "skip", uuid, reason: "no_local_image", ...stats() });
        return;
      }
      downloading++;
      write({ type: "downloading", uuid, ...stats() });
      imgPath = await exportFromPhotos(uuid);
      downloading--;
      if (abortController.signal.aborted) { cleanupExport(uuid); return; }
      if (!imgPath) {
        cleanupExport(uuid);
        skipped++;
        write({ type: "skip", uuid, reason: "download_failed", ...stats() });
        return;
      }
      isTempDownload = true;
      downloaded++;
    }

    try {
      // A near-identical photo that already has a verdict answers for this one
      // at no cost. Hashing is local and takes a couple of milliseconds, so it
      // is always cheaper than the call it might avoid.
      if (reuseDuplicates) {
        let h = phashes[uuid];
        if (!h) {
          try {
            h = await perceptualHashPair(imgPath);
            phashes[uuid] = h;
            phashDirty = true;
          } catch {}
        }
        const shape = shapeByUuid.get(uuid) || {
          w: row.ZWIDTH || 0, h: row.ZHEIGHT || 0, t: row.ZDATECREATED || 0,
        };
        const twin = findDuplicateVerdict(uuid, h, shape);
        if (twin) {
          dupReused++;
          cacheHits++;
          const rec = {
            uuid, source: "photos",
            fileName: row.ZFILENAME, directory: row.ZDIRECTORY,
            route: twin.route, confidence: twin.confidence,
            primaryLabel: twin.primaryLabel, shortReason: twin.shortReason,
            match: twin.route === "match",
            rulePackHash: rpHash, modelId: twin.modelId, reusedFromDuplicate: twin.uuid,
          };
          recordVerdict(key, rec);
          if (twin.route === "match") handleMatch(uuid);
          write({ type: "cached", ...rec, ...stats() });
          return;
        }
      }

      const b64 = await makeUploadBase64(imgPath);
      paidCalls++;
      const result = await classifyWithFallback(modelId, rules, b64, apiKey, abortController.signal, focus, imageDetail);
      if (result.aborted) return;
      if (!result.ok) {
        // Only count a "failure" when the FINAL attempt (incl. fallback) failed.
        // A primary->fallback recovery is a success, not a failure.
        errors++;
        if (isCreditOrAuthError(result.status)) {
          creditFails++;
          if (creditFails >= 3) {
            write({
              type: "fatal",
              error: "OpenRouter key limit exceeded. Your account still has credits, but this API key's $50 cap is used up. Raise or remove the key limit at https://openrouter.ai/settings/keys then start the scan again.",
              ...stats(),
            });
            abortController.abort();
            return;
          }
        } else {
          creditFails = 0;
        }
        errorEventsSent++;
        if (errorEventsSent <= 8 || errorEventsSent % 100 === 0) {
          write({ type: "error", uuid, error: result.error || `API ${result.status || "timeout"}`, ...stats() });
        }
        return;
      }

      creditFails = 0;
      const classification = result.classification;
      if (result.fellBack) {
        fallbacks++;
        write({ type: "fallback", uuid, from: modelId, to: result.usedModel, reason: result.primaryError, ...stats() });
      }

      const rec = {
        uuid, source: "photos",
        fileName: row.ZFILENAME, directory: row.ZDIRECTORY,
        ...classification, rulePackHash: rpHash, modelId: result.usedModel,
      };
      recordVerdict(key, rec);

      // Feed the answer back into both indexes so later photos in this same run
      // can inherit it instead of paying again.
      priorVerdicts.set(uuid, rec);
      if (reuseDuplicates) {
        const h = phashes[uuid];
        const shape = shapeByUuid.get(uuid) || {
          w: row.ZWIDTH || 0, h: row.ZHEIGHT || 0, t: row.ZDATECREATED || 0,
        };
        if (h) {
          const bkey = `${h[0] >>> 20}:${shape.w}x${shape.h}`;
          if (!dupBuckets.has(bkey)) dupBuckets.set(bkey, []);
          dupBuckets.get(bkey).push({ h, t: shape.t, rec });
        }
      }

      if (classification.route === "match") handleMatch(uuid);

      write({
        type: "result", uuid, source: "photos",
        fileName: row.ZFILENAME, directory: row.ZDIRECTORY,
        ...classification, usedModel: result.usedModel, fellBack: !!result.fellBack, ...stats(),
      });
    } catch (err) {
      if (abortController.signal.aborted) return;
      errors++;
      write({ type: "error", uuid, error: err.message, ...stats() });
    } finally {
      if (isTempDownload) cleanupExport(uuid);
    }
    } finally {
      inFlight--;
    }
  }

  try {
    while (offset < total && !abortController.signal.aborted) {
      const rows = queryPhotosDB(
        `SELECT ZUUID, ZFILENAME, ZDIRECTORY, ZWIDTH, ZHEIGHT, ZDATECREATED
         FROM ZASSET WHERE ${baseWhere}
         ORDER BY ZDATECREATED DESC
         LIMIT ${batchSize} OFFSET ${offset}`
      );
      if (rows.length === 0) break;

      let rowIdx = 0;
      async function worker() {
        while (rowIdx < rows.length && !abortController.signal.aborted) {
          const row = rows[rowIdx++];
          if (!row) break;
          await classifyOne(row);
        }
      }

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      offset += rows.length;
    }
  } catch (outerErr) {
    if (!abortController.signal.aborted) {
      write({ type: "fatal", error: outerErr.message });
    }
  }

  try {
    if (abortController.signal.aborted) albumQueue.discard();
    else albumQueue.flush();
    await albumQueue.drain();

    if (dirty) compactResults(allResults);
    if (phashDirty) savePhashIndex(phashes);

    const doneStats = stats();
    const status = abortController.signal.aborted ? "stopped" : "done";
    write({ type: "done", aborted: !!abortController.signal.aborted, ...doneStats, matchUUIDs: matchUUIDs.length });
    prefs.appendHistory({
      id: job.id,
      kind: "rules",
      startedAt: job.startedAt || scanStartMs,
      finishedAt: Date.now(),
      elapsedMs: doneStats.elapsedMs,
      status,
      rules,
      modelId,
      imageDetail,
      concurrency,
      reuseDuplicates,
      downloadICloud,
      albumName: albumName || null,
      total,
      processed: doneStats.processed,
      matches: doneStats.matches,
      addedToAlbum: doneStats.addedToAlbum,
      albumSkipped: doneStats.albumSkipped,
      cacheHits: doneStats.cacheHits,
      modelReused: doneStats.modelReused,
      dupReused: doneStats.dupReused,
      paidCalls: doneStats.paidCalls,
      errors: doneStats.errors,
      skipped: doneStats.skipped,
      dateFrom: dateFrom || null,
      dateTo: dateTo || null,
    });
    if (albumName) prefs.rememberAlbum(albumName);
    jobStore.finish(job.id, status, doneStats);
  } finally {
    clearInterval(heartbeat);
    endScan(runId);
  }
});

// ── API: Stop active scan ────────────────────────────────────────
app.post("/api/classify-stop", (req, res) => {
  const body = req.body || {};
  const kind = body.kind || req.query.kind || null;
  const jobId = body.jobId || req.query.jobId || null;
  let discardedBatches = 0;
  let discardedPhotos = 0;
  let found = false;
  for (const [id, scan] of [...activeScans]) {
    if (jobId && id !== jobId) continue;
    if (kind && scan.kind !== kind) continue;
    found = true;
    scan.abortController.abort();
    const d = scan.queue.discard();
    discardedBatches += d.batches;
    discardedPhotos += d.photos;
    killAlbumJobs(id);
    jobStore.abortLive(id);
  }
  res.json({
    stopped: found,
    found,
    discardedBatches,
    discardedPhotos,
  });
});

// ── API: Duplicates scan (SSE) ───────────────────────────────────
// Groups near-identical photos by perceptual hash + capture time, keeps the
// newest/highest-resolution copy as the "keeper", and marks the rest as
// duplicates. Duplicates go to the "PhotoTriage Duplicates Matches" album.
app.get("/api/duplicates-stream", async (req, res) => {
  const resumeJobId = String(req.query.resumeJobId || "");
  if (resumeJobId && jobStore.addClient(resumeJobId, res)) {
    return;
  }
  if (jobStore.liveOfKind("duplicates")) {
    const refused = jobStore.refuseKind("duplicates");
    return res.status(409).json(refused);
  }

  const prev = resumeJobId ? jobStore.get(resumeJobId) : null;
  const p = (prev && prev.kind === "duplicates" && prev.params) ? prev.params : {};
  const albumName = req.query.albumName || p.albumName || prefs.getSettings().duplicatesAlbum || "PhotoTriage Duplicate Matches";
  const dateFrom = req.query.dateFrom || p.dateFrom || "";
  const dateTo = req.query.dateTo || p.dateTo || "";
  const concurrency = Math.min(Math.max(parseInt(req.query.concurrency || p.concurrency) || 8, 1), 24);
  const DUP_THRESHOLD = 6;

  const job = (prev && prev.kind === "duplicates")
    ? jobStore.markRunning(prev.id)
    : jobStore.create({
      kind: "duplicates",
      params: { albumName, dateFrom, dateTo, concurrency },
    });

  const abortController = new AbortController();
  jobStore.registerLive(job.id, "duplicates", abortController);
  if (!res.headersSent) res.writeHead(200, jobStore.SSE_HEADERS);
  jobStore.addClient(job.id, res);

  let addedToAlbum = 0;
  const existingAlbumUUIDs = new Set();
  const albumQueue = createAlbumAddQueue({
    abortController,
    albumName,
    batchSize: ALBUM_BATCH_SIZE,
    skipUUIDs: existingAlbumUUIDs,
    addBatch: (name, uuids, isCancelled) => addPhotosToAlbumSerialized(name, uuids, isCancelled, job.id),
    recordAdds: recordAlbumAdds,
    onAdded: (count) => {
      addedToAlbum += count;
      write({ type: "album_add", added: count, addedTotal: addedToAlbum, albumName, ...stats() });
    },
  });
  const runId = beginScan("duplicates", abortController, albumQueue, job.id);
  let scanPhaseDone = false;

  let dateFilter = "";
  if (dateFrom) {
    const ts = Math.floor(new Date(dateFrom).getTime() / 1000) - CORE_DATA_EPOCH;
    dateFilter += ` AND ZDATECREATED >= ${ts}`;
  }
  if (dateTo) {
    const ts = Math.floor(new Date(dateTo + "T23:59:59").getTime() / 1000) - CORE_DATA_EPOCH;
    dateFilter += ` AND ZDATECREATED <= ${ts}`;
  }

  const baseWhere = `ZTRASHEDSTATE=0 AND ZHIDDEN=0 AND ZKIND=0${dateFilter}`;
  const totalRows = queryPhotosDB(`SELECT COUNT(*) as cnt FROM ZASSET WHERE ${baseWhere}`);
  const total = totalRows[0]?.cnt || 0;

  for (const u of getAlbumPhotoUUIDs(albumName)) existingAlbumUUIDs.add(u);

  const scanStartMs = Date.now();
  let processed = 0, hashed = 0, skipped = 0, errors = 0, groupsFound = 0, dupesFound = 0;
  function write(data) {
    jobStore.broadcast(job.id, data);
  }
  function albumScanFields() {
    const pending = albumQueue ? albumQueue.queuedPhotos() : 0;
    const albumInFlight = albumQueue && typeof albumQueue.inFlight === "function" ? albumQueue.inFlight() : 0;
    const busy = !!(albumQueue && albumQueue.busy);
    let phase = "classify";
    if (albumName && (scanPhaseDone || (total > 0 && processed >= total)) && (pending > 0 || albumInFlight > 0 || busy || addedToAlbum < dupesFound)) {
      phase = "album_add";
    }
    const albumBatchSize = albumQueue && typeof albumQueue.nextBatchSize === "function" ? albumQueue.nextBatchSize() : albumInFlight;
    return {
      albumName: albumName || null,
      albumPending: pending,
      albumInFlight,
      albumBatchSize,
      phase,
      matches: dupesFound,
    };
  }
  function stats() {
    return {
      processed, total, hashed, skipped, errors, groupsFound, dupesFound, addedToAlbum,
      elapsedMs: Date.now() - scanStartMs, concurrency, ...albumScanFields(),
    };
  }
  function recordDupesHistory(aborted) {
    const s = stats();
    const status = aborted ? "stopped" : "done";
    prefs.appendHistory({
      id: job.id,
      kind: "duplicates",
      startedAt: job.startedAt || scanStartMs,
      finishedAt: Date.now(),
      elapsedMs: s.elapsedMs,
      status,
      albumName,
      concurrency,
      total,
      processed: s.processed,
      hashed: s.hashed,
      groups: s.groupsFound,
      duplicates: s.dupesFound,
      addedToAlbum: s.addedToAlbum,
      errors: s.errors,
      skipped: s.skipped,
      dateFrom: dateFrom || null,
      dateTo: dateTo || null,
    });
    if (albumName) prefs.rememberAlbum(albumName);
    jobStore.finish(job.id, status, s);
  }

  write({ type: "init", total, albumName, albumExistingCount: existingAlbumUUIDs.size, concurrency, dateFrom: dateFrom || null, dateTo: dateTo || null });

  const heartbeat = setInterval(() => {
    if (abortController.signal.aborted) { clearInterval(heartbeat); return; }
    const s = stats();
    jobStore.touch(job.id, s);
    write({ type: "progress", heartbeatAt: Date.now(), startedAt: job.startedAt, ...s });
  }, 2000);

  // Pull every candidate photo's metadata up front (fast: one indexed query).
  // ZADDEDDATE/ZMODIFICATIONDATE matter as much as ZDATECREATED: versions of
  // the same shot (iPhone original -> Facetune -> Lightroom export) usually
  // share the SAME capture date, so "latest version" is only visible in when
  // each version was added to the library.
  const rows = queryPhotosDB(
    `SELECT ZUUID, ZFILENAME, ZDIRECTORY, ZWIDTH, ZHEIGHT, ZDATECREATED, ZADDEDDATE, ZMODIFICATIONDATE
     FROM ZASSET WHERE ${baseWhere}
     ORDER BY ZDATECREATED DESC`
  );

  // Hash each photo with a small worker pool. We hash the on-disk derivative
  // (already local) so no iCloud download is needed for the common case.
  const hashResults = new Array(rows.length);
  let idx = 0;
  async function hashWorker() {
    while (idx < rows.length && !abortController.signal.aborted) {
      const i = idx++;
      const row = rows[i];
      if (!row) break;
      processed++;
      try {
        const imgPath = findImagePath(row.ZUUID, row.ZFILENAME, row.ZDIRECTORY);
        if (!imgPath) { skipped++; continue; }
        const h = await perceptualHash(imgPath);
        hashResults[i] = {
          uuid: row.ZUUID,
          fileName: row.ZFILENAME,
          directory: row.ZDIRECTORY,
          width: row.ZWIDTH || 0,
          height: row.ZHEIGHT || 0,
          dateCreated: row.ZDATECREATED || 0,
          dateAdded: row.ZADDEDDATE || 0,
          dateModified: row.ZMODIFICATIONDATE || 0,
          hash: h,
        };
        hashed++;
      } catch (e) {
        errors++;
      }
      if (processed % 200 === 0) write({ type: "progress", ...stats() });
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => hashWorker()));

  if (abortController.signal.aborted) {
    albumQueue.discard();
    clearInterval(heartbeat);
    write({ type: "done", aborted: true, ...stats() });
    recordDupesHistory(true);
    endScan(runId);
    return;
  }

  // Group by hash similarity. Sort by date so we can also use time as a tie-
  // breaker, then union photos whose hashes are close AND taken near in time.
  const items = hashResults.filter(Boolean);
  items.sort((a, b) => a.dateCreated - b.dateCreated);

  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  items.forEach((it) => parent.set(it.uuid, it.uuid));

  // Bucket by the top 16 bits so we only compare hashes that could plausibly
  // match, keeping this near O(n) instead of O(n^2) on an 80k library. Within
  // a bucket we cap comparisons per item so a huge burst of near-identical
  // shots (e.g. 500 photos of the same screen) can't explode the loop.
  const buckets = new Map();
  for (const it of items) {
    const key = String(it.hash >> 48n);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(it);
  }
  const TIME_WINDOW = 48 * 3600; // 48h in seconds (Core Data epoch seconds)
  const MAX_COMPARE_PER_ITEM = 400;
  for (const bucket of buckets.values()) {
    for (let i = 0; i < bucket.length; i++) {
      const a = bucket[i];
      let compared = 0;
      for (let j = i + 1; j < bucket.length && compared < MAX_COMPARE_PER_ITEM; j++) {
        const b = bucket[j];
        if (Math.abs(a.dateCreated - b.dateCreated) > TIME_WINDOW) continue;
        compared++;
        if (hamming64(a.hash, b.hash) <= DUP_THRESHOLD) union(a.uuid, b.uuid);
      }
    }
  }

  // Edit-chain pass: versions of the same shot (iPhone original -> Facetune
  // -> Lightroom export) share the SAME capture instant to sub-second
  // precision, because editors preserve the original EXIF timestamp. A heavy
  // edit can push the perceptual hash past the strict threshold, so within a
  // same-instant cluster we allow a looser one. Two genuinely different
  // photos essentially never share a sub-second capture instant.
  const EDIT_CHAIN_WINDOW = 0.75; // seconds
  const EDIT_CHAIN_THRESHOLD = 12; // looser hamming tolerance for edited copies
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (b.dateCreated - a.dateCreated > EDIT_CHAIN_WINDOW) break; // sorted by date
      if (hamming64(a.hash, b.hash) <= EDIT_CHAIN_THRESHOLD) union(a.uuid, b.uuid);
    }
  }

  // Build groups, pick the keeper, and collect the losers as duplicates.
  const groups = new Map();
  for (const it of items) {
    const root = find(it.uuid);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(it);
  }

  const dupeUUIDs = [];
  const dupeCards = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    groupsFound++;
    // Keeper = the version that entered the library LAST. Edit chains
    // (original -> Facetune -> Lightroom) share one capture date, so capture
    // date can't tell versions apart — but every re-edit/re-export is added
    // later than the one before it. Tie-break: last modified, then highest
    // resolution. This is what generic dedupe apps get wrong: they keep the
    // oldest capture and delete the final edit.
    members.sort((a, b) =>
      (b.dateAdded - a.dateAdded) ||
      (b.dateModified - a.dateModified) ||
      (b.width * b.height - a.width * a.height)
    );
    const keeper = members[0];
    const keeperAdded = keeper.dateAdded
      ? new Date((keeper.dateAdded + CORE_DATA_EPOCH) * 1000).toLocaleDateString()
      : "unknown date";
    for (let k = 1; k < members.length; k++) {
      const d = members[k];
      if (existingAlbumUUIDs.has(d.uuid)) continue; // already collected
      dupesFound++;
      dupeUUIDs.push(d.uuid);
      dupeCards.push({
        type: "result", route: "match", uuid: d.uuid, source: "photos",
        fileName: d.fileName, directory: d.directory,
        primaryLabel: "Duplicate",
        shortReason: `Earlier version of ${keeper.fileName || "a photo"}, the latest version (added ${keeperAdded}) is kept.`,
        confidence: 0.99,
      });
    }
  }

  // Stream duplicate cards to the UI in chunks so the grid fills live.
  const CHUNK = 60;
  for (let i = 0; i < dupeCards.length; i += CHUNK) {
    if (abortController.signal.aborted) break;
    for (const c of dupeCards.slice(i, i + CHUNK)) write(c);
    write({ type: "progress", ...stats() });
  }

  if (abortController.signal.aborted) {
    albumQueue.discard();
    clearInterval(heartbeat);
    write({ type: "done", aborted: true, ...stats() });
    recordDupesHistory(true);
    endScan(runId);
    return;
  }

  // Add duplicates to the album in large bulk batches. This runs in the
  // background so the scan itself completes fast; Photos.app album insertion
  // is inherently slow for tens of thousands of items and shouldn't block the
  // "done" state. The UI keeps updating via album_add events until the stream
  // closes. Queued batches live on albumQueue so Stop can discard them.
  if (albumName && dupeUUIDs.length) {
    scanPhaseDone = true;
    write({ type: "done", ...stats(), matchUUIDs: dupeUUIDs.length, albumPending: dupeUUIDs.length });
    (async () => {
      if (abortController.signal.aborted) {
        albumQueue.discard();
      } else {
        for (const uuid of dupeUUIDs) albumQueue.enqueue(uuid);
        albumQueue.flush();
      }
      await albumQueue.drain();
      if (!abortController.signal.aborted) {
        write({ type: "album_done", addedTotal: addedToAlbum, albumName });
      }
      recordDupesHistory(!!abortController.signal.aborted);
      endScan(runId);
      clearInterval(heartbeat);
    })();
    return;
  }

  clearInterval(heartbeat);
  write({ type: "done", aborted: !!abortController.signal.aborted, ...stats(), matchUUIDs: dupeUUIDs.length });
  recordDupesHistory(!!abortController.signal.aborted);
  endScan(runId);
});

// ── API: Create album and add photos ─────────────────────────────
app.post("/api/photos/album", async (req, res) => {
  const { albumName, uuids } = req.body;
  if (!albumName || !uuids || !uuids.length) {
    return res.status(400).json({ error: "albumName and uuids required" });
  }

  try {
    const added = await addPhotosToAlbumSerialized(albumName, uuids, () => false);
    if (added > 0) recordAlbumAdds(albumName, uuids.slice(0, added));
    prefs.rememberAlbum(albumName);
    prefs.appendHistory({
      kind: "album-add",
      startedAt: Date.now(),
      finishedAt: Date.now(),
      status: "done",
      albumName,
      added,
      total: uuids.length,
    });
    res.json({ albumName, added, total: uuids.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── API: Classify batch (existing folder flow) ───────────────────
app.post("/api/classify", async (req, res) => {
  const { items, rules, modelId: rawModelId } = req.body;
  const modelId = resolveModelId(rawModelId);
  const apiKey = secrets.get("OPENROUTER_API_KEY");
  if (!apiKey) return res.status(500).json({ error: "No OpenRouter API key yet. Open Settings and add your key first." });

  const rpHash = rulePackHash(rules || "");
  const allResults = loadResults();
  const output = [];
  let cacheHits = 0;
  let remoteCalls = 0;

  for (const item of items) {
    const key = makeCacheKey("folder", item.id, rpHash, modelId);
    const cached = allResults[key];
    if (cached && cached.fileSize === item.fileSize && cached.modifiedMs === item.modifiedMs) {
      output.push(cached);
      cacheHits++;
      continue;
    }

    remoteCalls++;
    try {
      const b64 = await makeUploadBase64(item.filePath);
      const result = await classifyWithFallback(modelId, rules || "", b64, apiKey, undefined, req.body.focus || "", req.body.imageDetail);
      if (!result.ok) {
        output.push({ ...item, route: "review", confidence: 0, shortReason: result.error || `API ${result.status}`, error: true });
        continue;
      }
      const rec = { ...item, ...result.classification, rulePackHash: rpHash, modelId: result.usedModel, fellBack: !!result.fellBack };
      allResults[key] = rec;
      output.push(rec);
    } catch (err) {
      output.push({ ...item, route: "review", confidence: 0, shortReason: err.message, error: true });
    }
  }

  saveResults(allResults);
  res.json({ results: output, cacheHits, remoteCalls });
});

// ── API: Get cached results ─────────────────────────────────────
app.get("/api/results", (req, res) => {
  res.json(loadResults());
});

// ── API: Delete files (folder source only) ───────────────────────
app.post("/api/delete", (req, res) => {
  const { filePaths } = req.body;
  if (!filePaths || !Array.isArray(filePaths) || filePaths.length === 0) {
    return res.status(400).json({ error: "No files provided" });
  }
  const results = [];
  for (const fp of filePaths) {
    try {
      if (!fs.existsSync(fp)) {
        results.push({ path: fp, success: false, reason: "File not found" });
        continue;
      }
      const trashPath = path.join(process.env.HOME, ".Trash", path.basename(fp) + "_" + Date.now());
      fs.renameSync(fp, trashPath);
      results.push({ path: fp, success: true, trashedTo: trashPath });
    } catch (err) {
      results.push({ path: fp, success: false, reason: err.message });
    }
  }
  res.json({ results });
});

// ── API: Fetch available models ─────────────────────────────────
// Which local Ollama models are actually downloaded and ready.
async function getOllamaModels() {
  try {
    const r = await fetch("http://localhost:11434/api/tags", { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return new Set();
    const j = await r.json();
    return new Set((j.models || []).map((m) => m.name));
  } catch {
    return new Set();
  }
}

app.get("/api/models", async (req, res) => {
  const [cloudResp, ollamaReady] = await Promise.all([
    fetch("https://openrouter.ai/api/v1/models").then((r) => r.json()).catch(() => ({ data: [] })),
    getOllamaModels(),
  ]);
  const live = new Map(
    (cloudResp.data || []).map((m) => [m.id, {
      contextLength: m.context_length,
      pricingPrompt: parseFloat(m.pricing?.prompt || "0"),
      pricingCompletion: parseFloat(m.pricing?.completion || "0"),
    }])
  );
  res.json(
    CURATED_MODELS.map((m) => {
      if (m.local) {
        const name = ollamaModelName(m.id);
        const ready = ollamaReady.has(name) ||
          [...ollamaReady].some((n) => n === name || n.startsWith(name + ":") || name.startsWith(n.split(":")[0]));
        return { ...m, pricingPrompt: 0, pricingCompletion: 0, contextLength: 128000, ollamaReady: ready };
      }
      return {
        ...m,
        contextLength: live.get(m.id)?.contextLength || 262144,
        pricingPrompt: live.get(m.id)?.pricingPrompt ?? 0,
        pricingCompletion: live.get(m.id)?.pricingCompletion ?? 0,
        ollamaReady: false,
      };
    })
  );
});

app.get("/api/ollama-pull-status", async (req, res) => {
  const ready = await getOllamaModels();
  res.json({ models: [...ready] });
});

function loadOffloadJobs() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, "offload-jobs.json"), "utf-8")); }
  catch { return {}; }
}
function frozenOffloadJobs(jobs) {
  const frozen = {};
  for (const [id, job] of Object.entries(jobs || {})) {
    if (!job) continue;
    if (job.appleDeleteConfirmedAt || job.status === "done" || job.status === "ready") {
      frozen[id] = job;
    }
  }
  return frozen;
}

function historyFromJob(j) {
  if (!j) return null;
  const status = j.live ? "running" : (j.status === "running" ? "stale" : (j.status || "stale"));
  return {
    id: j.id,
    kind: j.kind,
    status,
    resumable: !!j.resumable,
    live: !!j.live,
    startedAt: j.startedAt,
    sourceJobId: j.sourceJobId || j.id,
    appleAlbum: j.params && j.params.appleAlbum,
    googleAlbum: j.params && j.params.googleAlbum,
    uploaded: j.stats && j.stats.uploaded,
    failed: j.stats && j.stats.failed,
    total: j.stats && j.stats.total,
    processed: j.stats && j.stats.processed,
    error: j.error || null,
    params: j.params || {},
    stats: j.stats || {},
  };
}

app.get("/api/settings", (req, res) => {
  res.json(prefs.getSettings());
});
app.post("/api/settings", (req, res) => {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  res.json(prefs.saveSettings(body));
});
app.get("/api/jobs", (req, res) => {
  healIncompleteOffloads();
  res.json({ items: jobStore.list() });
});
app.get("/api/jobs/:id/stream", (req, res) => {
  if (jobStore.addClient(req.params.id, res)) return;
  res.status(409).json({ error: "This run is not live. Use Resume from History.", status: "stale" });
});
app.get("/api/jobs/:id", (req, res) => {
  healIncompleteOffloads();
  jobStore.sweepStale();
  let job = jobStore.get(req.params.id);
  if (!job) {
    const match = jobStore.list().find((j) => j.sourceJobId === req.params.id || j.id === req.params.id);
    if (match) job = jobStore.get(match.id);
  }
  if (!job) return res.status(404).json({ error: "Job not found" });
  const item = jobStore.publicOf(job);
  const total = (item.stats && item.stats.total) || 0;
  const processed = (item.stats && item.stats.processed) || (item.stats && item.stats.uploaded) || 0;
  const remaining = Math.max(0, total - processed);
  res.json({ item, remaining });
});
app.get("/api/jobs/:id/resume-preview", (req, res) => {
  jobStore.sweepStale();
  const job = jobStore.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found" });
  const params = job.params || {};
  const item = jobStore.publicOf(job);
  if (job.kind === "rules") {
    const modelId = resolveModelId(params.modelId);
    const rpHash = rulePackHash(params.rules || "");
    const legacyRpHash = legacyRulePackHash(params.rules || "");
    const minRank = modelRank(modelId);
    const allResults = loadResults();
    const classified = new Set();
    for (const rec of Object.values(allResults)) {
      if (!rec || !rec.uuid || !rec.route) continue;
      if (rec.rulePackHash !== rpHash && rec.rulePackHash !== legacyRpHash) continue;
      if (modelRank(rec.modelId) < minRank) continue;
      classified.add(rec.uuid);
    }
    let dateFilter = "";
    if (params.dateFrom) {
      const ts = Math.floor(new Date(params.dateFrom).getTime() / 1000) - CORE_DATA_EPOCH;
      dateFilter += ` AND ZDATECREATED >= ${ts}`;
    }
    if (params.dateTo) {
      const ts = Math.floor(new Date(params.dateTo + "T23:59:59").getTime() / 1000) - CORE_DATA_EPOCH;
      dateFilter += ` AND ZDATECREATED <= ${ts}`;
    }
    const totalRows = queryPhotosDB(`SELECT COUNT(*) as cnt FROM ZASSET WHERE ZTRASHEDSTATE=0 AND ZHIDDEN=0 AND ZKIND=0${dateFilter}`);
    const total = totalRows[0]?.cnt || 0;
    const remaining = Math.max(0, total - classified.size);
    return res.json({
      kind: "rules",
      paid: true,
      total,
      alreadyClassified: classified.size,
      remaining,
      params,
      job: item,
    });
  }
  if (job.kind === "offload") {
    const jobs = loadOffloadJobs();
    const oid = job.sourceJobId || params.offloadJobId;
    const oj = (oid && jobs[oid]) || Object.values(jobs).find((j) => j && j.appleAlbum === params.appleAlbum) || null;
    const vals = Object.values((oj && oj.items) || {});
    const uploaded = vals.filter((x) => x && x.googleMediaId).length;
    const total = (oj && oj.total) || vals.length || 0;
    return res.json({
      kind: "offload",
      paid: false,
      total,
      uploaded,
      remaining: Math.max(0, total - uploaded),
      params,
      job: item,
    });
  }
  res.json({ kind: job.kind, paid: false, remaining: null, params, job: item });
});
app.post("/api/jobs/:id/stop", (req, res) => {
  let job = jobStore.get(req.params.id);
  if (!job) {
    const hit = jobStore.list().find((j) =>
      j.sourceJobId === req.params.id || (j.params && j.params.offloadJobId === req.params.id)
    );
    if (hit) job = jobStore.get(hit.id);
  }
  if (!job) return res.status(404).json({ error: "Job not found" });
  if (job.kind === "offload") {
    if (offloadApi && typeof offloadApi.stopOffload === "function") offloadApi.stopOffload();
    else jobStore.abortLive(job.id);
    return res.json({ ok: true, kind: "offload" });
  }
  req.body = Object.assign({}, req.body, { jobId: job.id, kind: job.kind });
  // Reuse classify-stop logic by invoking abort on this job.
  const scan = [...activeScans.values()].find((s) => s.jobId === job.id);
  if (scan) {
    scan.abortController.abort();
    const d = scan.queue.discard();
    killAlbumJobs(job.id);
    jobStore.abortLive(job.id);
    return res.json({ ok: true, discardedPhotos: d.photos });
  }
  jobStore.abortLive(job.id);
  res.json({ ok: true });
});
app.post("/api/cache/clear", (req, res) => {
  if (!req.body || req.body.confirm !== "CLEAR") {
    return res.status(400).json({ error: "Type CLEAR to confirm. Photos are not deleted. Only saved AI verdicts would be cleared, and the next Rules scan would re-bill photos." });
  }
  try { fs.rmSync(RESULTS_FILE, { force: true }); } catch {}
  try { fs.rmSync(RESULTS_JOURNAL, { force: true }); } catch {}
  res.json({ ok: true });
});

app.get("/api/history", (req, res) => {
  healIncompleteOffloads();
  const jobs = loadOffloadJobs();
  prefs.importOffloadJobs(frozenOffloadJobs(jobs));
  const items = prefs.listHistory(req.query.limit, jobs);
  const seen = new Set();
  for (const h of items) {
    if (h.id) seen.add(h.id);
    if (h.sourceJobId) seen.add(h.sourceJobId);
  }
  for (const j of jobStore.list()) {
    if (j.live) continue;
    if (!j.resumable && j.status !== "stale" && j.status !== "stopped") continue;
    if (seen.has(j.id) || (j.sourceJobId && seen.has(j.sourceJobId))) continue;
    seen.add(j.id);
    if (j.sourceJobId) seen.add(j.sourceJobId);
    items.unshift(historyFromJob(j));
  }
  res.json({ items });
});
app.get("/api/history/:id", (req, res) => {
  healIncompleteOffloads();
  const jobs = loadOffloadJobs();
  prefs.importOffloadJobs(frozenOffloadJobs(jobs));
  let item = prefs.getHistory(req.params.id, jobs);
  const stored = jobStore.get(req.params.id)
    || (item && item.sourceJobId && jobStore.get(item.sourceJobId))
    || jobStore.list().find((j) => j.id === req.params.id || j.sourceJobId === req.params.id);
  const storedRaw = stored && stored.id ? (jobStore.get(stored.id) || stored) : stored;
  if (!item && storedRaw) {
    item = historyFromJob(jobStore.publicOf(storedRaw) || storedRaw);
  }
  if (!item) {
    if (storedRaw) {
      const pub = jobStore.publicOf(storedRaw) || storedRaw;
      item = { ...pub, ...(pub.params || {}), ...(pub.stats || {}) };
    }
  } else if (storedRaw) {
    const pub = jobStore.publicOf(storedRaw) || storedRaw;
    const offloadFinished = item && (item.kind === "offload" || item.kind === "offload-deleted") &&
      (item.status === "ready" || item.status === "done");
    item = {
      ...item,
      live: !!pub.live,
      resumable: offloadFinished ? false : !!pub.resumable,
      status: pub.live ? pub.status : (offloadFinished ? item.status : (pub.status === "running" ? "stale" : pub.status)),
      uploaded: (pub.stats && pub.stats.uploaded) != null ? pub.stats.uploaded : item.uploaded,
      failed: (pub.stats && pub.stats.failed) != null ? pub.stats.failed : item.failed,
      total: (pub.stats && pub.stats.total) != null ? pub.stats.total : item.total,
      params: pub.params || item.params,
      appleAlbum: item.appleAlbum || (pub.params && pub.params.appleAlbum),
      googleAlbum: item.googleAlbum || (pub.params && pub.params.googleAlbum),
      error: offloadFinished ? (item.error || null) : (item.error || pub.error || null),
      failureReasons: item.failureReasons || (pub.stats && pub.stats.failureReasons) || [],
    };
  } else if (item.status === "running") {
    item.status = "stale";
    item.resumable = true;
    item.live = false;
  }
  if (!item) return res.status(404).json({ error: "History item not found" });
  res.json({ item });
});
app.get("/api/albums", (req, res) => {
  res.json({ albums: prefs.getSettings().albums });
});

require("./openrouter-assist").register(app);
require("./settings-keys").register(app);

const offloadApi = require("./google-offload")({
  app,
  DATA_DIR,
  getAlbumPhotoUUIDs,
  queryPhotosDB,
  findImagePath,
  exportFromPhotos,
  cleanupExport,
  prefs,
  jobStore,
});
if (offloadApi && typeof offloadApi.healIncompleteOffloads === "function") {
  healIncompleteOffloads = offloadApi.healIncompleteOffloads;
}

// ── Start ────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`PhotoTriage running at http://localhost:${PORT}`);
  console.log(`API key loaded: ${secrets.get("OPENROUTER_API_KEY") ? "Yes" : "NO. Open Settings in the app to add one"}`);
  const hasDB = fs.existsSync(PHOTOS_DB);
  console.log(`Photos library: ${hasDB ? "Found" : "Not found"}`);
});
