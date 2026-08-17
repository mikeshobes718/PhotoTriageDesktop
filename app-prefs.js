const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DEFAULT_ALBUMS = [
  "PhotoTriage Women Matches",
  "PhotoTriage Duplicate Matches",
  "PhotoTriage Matches",
];

const DEFAULT_SETTINGS = {
  rules: "",
  modelId: "google/gemini-3.1-flash-lite",
  assistModelId: "openai/gpt-4o-mini",
  concurrency: 20,
  imageDetail: "medium",
  reuseDuplicates: true,
  albumEnabled: true,
  rulesAlbum: "PhotoTriage Matches",
  duplicatesAlbum: "PhotoTriage Duplicate Matches",
  offloadAppleAlbum: "PhotoTriage Women Matches",
  offloadGoogleAlbum: "PhotoTriage Women Matches",
  downloadICloud: false,
  confirmSpendUsd: 5,
  albums: DEFAULT_ALBUMS.slice(),
};

const SETTINGS_KEYS = Object.keys(DEFAULT_SETTINGS);
const SECRET_KEY_RE = /key|secret|token|password|credential|authorization/i;
const FAIL_REASON_CAP = 12;

function createPrefs(dataDir) {
  const settingsFile = path.join(dataDir, "settings.json");
  const historyFile = path.join(dataDir, "history.jsonl");

  function loadJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, "utf-8")); }
    catch { return fallback; }
  }
  function saveJson(file, value) {
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  }

  function normalizeAlbums(list) {
    const seen = new Set();
    const out = [];
    for (const raw of [...(list || []), ...DEFAULT_ALBUMS]) {
      const name = String(raw || "").trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
    return out;
  }

  function getSettings() {
    const saved = loadJson(settingsFile, {});
    const merged = { ...DEFAULT_SETTINGS };
    for (const k of SETTINGS_KEYS) {
      if (k === "albums") continue;
      if (!Object.prototype.hasOwnProperty.call(saved, k)) continue;
      if (SECRET_KEY_RE.test(k)) continue;
      merged[k] = saved[k];
    }
    merged.albums = normalizeAlbums(saved.albums);
    if (typeof merged.rules !== "string") merged.rules = "";
    merged.concurrency = Math.min(50, Math.max(1, parseInt(merged.concurrency, 10) || 20));
    const spend = parseFloat(merged.confirmSpendUsd);
    merged.confirmSpendUsd = Number.isFinite(spend) ? Math.max(0, spend) : 5;
    if (!["low", "medium", "full"].includes(merged.imageDetail)) merged.imageDetail = "medium";
    merged.reuseDuplicates = merged.reuseDuplicates !== false;
    merged.albumEnabled = merged.albumEnabled !== false;
    merged.downloadICloud = !!merged.downloadICloud;
    if (typeof merged.modelId !== "string" || !merged.modelId.trim()) {
      merged.modelId = DEFAULT_SETTINGS.modelId;
    }
    if (typeof merged.assistModelId !== "string" || !merged.assistModelId.trim()) {
      merged.assistModelId = DEFAULT_SETTINGS.assistModelId;
    }
    for (const albumKey of ["rulesAlbum", "duplicatesAlbum", "offloadAppleAlbum", "offloadGoogleAlbum"]) {
      if (typeof merged[albumKey] !== "string" || !merged[albumKey].trim()) {
        merged[albumKey] = DEFAULT_SETTINGS[albumKey];
      } else {
        merged[albumKey] = merged[albumKey].trim();
      }
    }
    return merged;
  }

  function saveSettings(patch) {
    const src = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
    const cur = getSettings();
    const next = { ...cur };
    for (const k of SETTINGS_KEYS) {
      if (k === "albums") continue;
      if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
      if (SECRET_KEY_RE.test(k)) continue;
      next[k] = src[k];
    }
    const albumLists = [cur.albums];
    if (Array.isArray(src.albums)) albumLists.push(src.albums);
    albumLists.push([
      next.rulesAlbum,
      next.duplicatesAlbum,
      next.offloadAppleAlbum,
      next.offloadGoogleAlbum,
    ]);
    next.albums = normalizeAlbums(albumLists.flat());
    if (typeof next.rules !== "string") next.rules = "";
    next.concurrency = Math.min(50, Math.max(1, parseInt(next.concurrency, 10) || 20));
    const spend = parseFloat(next.confirmSpendUsd);
    next.confirmSpendUsd = Number.isFinite(spend) ? Math.max(0, spend) : 5;
    if (!["low", "medium", "full"].includes(next.imageDetail)) next.imageDetail = "medium";
    next.reuseDuplicates = next.reuseDuplicates !== false;
    next.albumEnabled = next.albumEnabled !== false;
    next.downloadICloud = !!next.downloadICloud;
    if (typeof next.modelId !== "string" || !next.modelId.trim()) {
      next.modelId = cur.modelId;
    }
    if (typeof next.assistModelId !== "string" || !next.assistModelId.trim()) {
      next.assistModelId = cur.assistModelId || DEFAULT_SETTINGS.assistModelId;
    }
    for (const albumKey of ["rulesAlbum", "duplicatesAlbum", "offloadAppleAlbum", "offloadGoogleAlbum"]) {
      if (typeof next[albumKey] !== "string" || !next[albumKey].trim()) {
        next[albumKey] = DEFAULT_SETTINGS[albumKey];
      } else {
        next[albumKey] = next[albumKey].trim();
      }
    }
    saveJson(settingsFile, next);
    return next;
  }

  function rememberAlbum(name) {
    const n = String(name || "").trim();
    if (!n) return getSettings();
    const s = getSettings();
    if (s.albums.includes(n)) return s;
    return saveSettings({ albums: [n, ...s.albums] });
  }

  function summarizeOffloadJob(job) {
    if (!job || typeof job !== "object") return null;
    const vals = Object.values(job.items || {});
    const uploaded = vals.filter((x) => x && x.googleMediaId).length;
    const failed = vals.filter((x) => x && x.error && !x.googleMediaId).length;
    const deleted = vals.filter((x) => x && x.deleted).length;
    const googleItems = new Set(vals.map((x) => x && x.googleMediaId).filter(Boolean)).size;
    const reasons = {};
    for (const x of vals) {
      if (!x || !x.error || x.googleMediaId) continue;
      const message = String(x.error).slice(0, 240);
      reasons[message] = (reasons[message] || 0) + 1;
    }
    const failureReasons = Object.entries(reasons)
      .sort((a, b) => b[1] - a[1])
      .slice(0, FAIL_REASON_CAP)
      .map(([message, count]) => ({ message, count }));
    const startedAt = job.startedAt || null;
    const finishedAt = job.finishedAt || job.appleDeleteConfirmedAt || null;
    return {
      id: job.id || null,
      sourceJobId: job.id || null,
      status: job.status || "done",
      appleAlbum: job.appleAlbum || "",
      googleAlbum: job.googleAlbum || "",
      total: job.total || vals.length,
      uploaded,
      failed,
      deleted,
      googleItems,
      collapsed: Math.max(0, uploaded - googleItems),
      albumFull: !!job.albumFull,
      continuePass: job.continuePass || null,
      continueGoogleAlbum: job.continueGoogleAlbum || null,
      error: job.albumFull
        ? (job.error || "This Google album is full (20,000 photos). Successful uploads have stopped. Remaining photos need a new Google album.")
        : ((job.status === "error" || job.status === "stopped") ? (job.error || null) : null),
      startedAt,
      finishedAt,
      elapsedMs: startedAt && finishedAt ? Math.max(0, finishedAt - startedAt) : null,
      appleDeleteConfirmedAt: job.appleDeleteConfirmedAt || null,
      failureReasons,
    };
  }

  function sanitizeHistory(entry) {
    if (!entry || typeof entry !== "object") return entry;
    const out = { ...entry };
    delete out.items;
    delete out.matchUUIDs;
    delete out.uuids;
    for (const [k, v] of Object.entries(out)) {
      if (Array.isArray(v) && v.length > 40 && v.every((x) => typeof x === "string")) {
        delete out[k];
      }
    }
    return out;
  }

  function enrichHistoryEntry(entry, jobs) {
    if (!entry) return null;
    const job = jobs && (jobs[entry.sourceJobId] || jobs[entry.id]);
    if (!job) return sanitizeHistory({ ...entry });
    const extra = summarizeOffloadJob(job);
    const out = { ...entry, ...extra };
    out.id = entry.id;
    out.kind = entry.kind;
    out.at = entry.at;
    if (extra) {
      out.uploaded = extra.uploaded;
      out.failed = extra.failed;
      out.deleted = extra.deleted;
      out.googleItems = extra.googleItems;
      out.collapsed = extra.collapsed;
      out.failureReasons = extra.failureReasons;
      out.appleDeleteConfirmedAt = extra.appleDeleteConfirmedAt;
      if (entry.kind !== "offload-deleted") out.status = extra.status || out.status;
      out.error = extra.error;
      if (out.elapsedMs == null && extra.elapsedMs != null) out.elapsedMs = extra.elapsedMs;
    }
    return sanitizeHistory(out);
  }

  function readHistory() {
    let lines = [];
    try { lines = fs.readFileSync(historyFile, "utf-8").split("\n"); }
    catch { return []; }
    const items = [];
    for (const line of lines) {
      if (!line) continue;
      try { items.push(JSON.parse(line)); } catch {}
    }
    return items;
  }

  function appendHistory(entry) {
    const rec = {
      id: entry.id || crypto.randomBytes(8).toString("hex"),
      at: entry.finishedAt || Date.now(),
      ...entry,
    };
    delete rec.items;
    delete rec.matchUUIDs;
    delete rec.uuids;
    fs.appendFileSync(historyFile, JSON.stringify(rec) + "\n");
    return rec;
  }

  function listHistory(limit, jobs) {
    const items = readHistory();
    items.sort((a, b) => (b.finishedAt || b.startedAt || b.at || 0) - (a.finishedAt || a.startedAt || a.at || 0));
    const cap = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 500);
    return items.slice(0, cap).map((h) => (jobs ? enrichHistoryEntry(h, jobs) : sanitizeHistory(h)));
  }

  function getHistory(id, jobs) {
    const want = String(id || "");
    if (!want) return null;
    const items = readHistory();
    const found = items.find((h) => h.id === want || h.sourceJobId === want) || null;
    if (found) return enrichHistoryEntry(found, jobs);
    const job = jobs && jobs[want];
    if (job) {
      return enrichHistoryEntry({
        id: want,
        kind: "offload",
        sourceJobId: job.id,
        at: job.finishedAt || job.startedAt || Date.now(),
      }, jobs);
    }
    return null;
  }

  function importOffloadJobs(jobs) {
    const existing = new Set(readHistory().map((h) => h.sourceJobId).filter(Boolean));
    let added = 0;
    for (const job of Object.values(jobs || {})) {
      if (!job || !job.id || existing.has(job.id)) continue;
      const extra = summarizeOffloadJob(job);
      appendHistory({
        kind: "offload",
        ...extra,
        sourceJobId: job.id,
      });
      added++;
    }
    return added;
  }

  return {
    DEFAULT_ALBUMS,
    DEFAULT_SETTINGS,
    getSettings,
    saveSettings,
    rememberAlbum,
    appendHistory,
    listHistory,
    getHistory,
    importOffloadJobs,
    summarizeOffloadJob,
  };
}

module.exports = { createPrefs, DEFAULT_ALBUMS, DEFAULT_SETTINGS };
