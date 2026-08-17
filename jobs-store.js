const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

const STALE_MS = 2 * 60 * 1000;
const SAVE_EVERY_MS = 8000;
const KINDS = ["rules", "duplicates", "offload"];

function createJobStore(dataDir) {
  const file = path.join(dataDir, "run-jobs.json");
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, "utf-8")); }
  catch { data = {}; }
  if (!data || typeof data !== "object" || Array.isArray(data)) data = {};

  const live = new Map();
  let dirty = false;
  const saveTimer = setInterval(() => {
    if (!dirty) return;
    dirty = false;
    saveNow();
  }, SAVE_EVERY_MS);
  if (saveTimer.unref) saveTimer.unref();

  function saveNow() {
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }

  function strip(job) {
    if (!job) return null;
    const out = { ...job };
    delete out.items;
    delete out.matchUUIDs;
    delete out.uuids;
    return out;
  }

  function publicOf(job) {
    if (!job) return null;
    const out = strip(job);
    out.live = live.has(job.id);
    if (out.status === "running" && !out.live) out.status = "stale";
    const uploaded = (out.stats && out.stats.uploaded) || 0;
    const total = (out.stats && out.stats.total) || 0;
    const finished = out.status === "done" || out.status === "ready";
    const remaining = total > 0 && uploaded < total && !finished;
    out.resumable = !out.live && !finished && (
      out.status === "stale" ||
      out.status === "stopped" ||
      out.status === "error" ||
      remaining
    );
    return out;
  }

  function persist(job) {
    data[job.id] = strip(job);
    dirty = true;
  }

  function statsUnchanged(a, b) {
    const x = a || {};
    const y = b || {};
    return x.uploaded === y.uploaded && x.failed === y.failed && x.total === y.total && x.processed === y.processed;
  }

  function upsertStale(entry) {
    if (!entry || !entry.id) return null;
    if (live.has(entry.id)) return data[entry.id] || null;
    const existing = data[entry.id];
    if (existing && (existing.status === "done" || existing.status === "ready")) {
      return existing;
    }
    if (
      existing &&
      existing.status === "stale" &&
      existing.kind === (entry.kind || existing.kind) &&
      statsUnchanged(existing.stats, entry.stats) &&
      existing.error
    ) {
      return existing;
    }
    const rec = existing ? { ...existing } : {
      id: entry.id,
      kind: entry.kind || "offload",
      startedAt: entry.startedAt || Date.now(),
      finishedAt: null,
      params: {},
      stats: {},
      sourceJobId: entry.sourceJobId || entry.id,
    };
    rec.kind = entry.kind || rec.kind || "offload";
    rec.status = "stale";
    if (entry.startedAt && !existing) rec.startedAt = entry.startedAt;
    rec.heartbeatAt = entry.heartbeatAt || rec.heartbeatAt || rec.startedAt || Date.now();
    rec.finishedAt = null;
    rec.params = { ...(rec.params || {}), ...(entry.params || {}) };
    rec.stats = { ...(rec.stats || {}), ...(entry.stats || {}) };
    rec.error = entry.error || rec.error || "This job stopped because the server was restarted or stopped responding.";
    rec.sourceJobId = entry.sourceJobId || rec.sourceJobId || rec.id;
    persist(rec);
    saveNow();
    dirty = false;
    return rec;
  }

  function get(id) {
    return data[id] || null;
  }

  function create(entry) {
    const rec = {
      id: entry.id || crypto.randomBytes(8).toString("hex"),
      kind: entry.kind,
      status: "running",
      startedAt: Date.now(),
      heartbeatAt: Date.now(),
      finishedAt: null,
      params: entry.params || {},
      stats: entry.stats || {},
      error: null,
      sourceJobId: entry.sourceJobId || null,
    };
    persist(rec);
    saveNow();
    dirty = false;
    return rec;
  }

  function markRunning(id) {
    const job = data[id];
    if (!job) return null;
    job.status = "running";
    job.heartbeatAt = Date.now();
    job.error = null;
    persist(job);
    saveNow();
    dirty = false;
    return job;
  }

  function touch(id, stats) {
    const job = data[id];
    if (!job) return;
    job.heartbeatAt = Date.now();
    if (job.status === "stale") job.status = "running";
    if (stats && typeof stats === "object") job.stats = { ...job.stats, ...stats };
    persist(job);
  }

  function finish(id, status, stats, error) {
    const job = data[id];
    if (!job) return null;
    job.status = status || "done";
    job.finishedAt = Date.now();
    job.heartbeatAt = job.finishedAt;
    if (stats) job.stats = { ...job.stats, ...stats };
    if (error) job.error = error;
    else if (status === "done" || status === "ready") job.error = null;
    persist(job);
    saveNow();
    dirty = false;
    endLive(id);
    return job;
  }

  function mergeFromDisk() {
    let disk = null;
    try { disk = JSON.parse(fs.readFileSync(file, "utf-8")); } catch { return; }
    if (!disk || typeof disk !== "object" || Array.isArray(disk)) return;
    for (const [id, job] of Object.entries(disk)) {
      if (!job || live.has(id)) continue;
      data[id] = job;
    }
  }

  function sweepStale() {
    mergeFromDisk();
    const now = Date.now();
    let n = 0;
    for (const job of Object.values(data)) {
      if (!job || job.status !== "running") continue;
      if (live.has(job.id)) continue;
      const age = now - (job.heartbeatAt || job.startedAt || 0);
      if (age > STALE_MS) {
        job.status = "stale";
        if (!job.error) job.error = "This job stopped because the server was restarted or stopped responding.";
        persist(job);
        n++;
      }
    }
    if (n) {
      saveNow();
      dirty = false;
    }
    return n;
  }

  function sweepOnBoot() {
    for (const job of Object.values(data)) {
      if (job && job.status === "running") {
        job.status = "stale";
        persist(job);
      }
    }
    saveNow();
    dirty = false;
  }

  function list() {
    sweepStale();
    const items = Object.values(data).map(publicOf).filter(Boolean);
    items.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    return items.slice(0, 200);
  }

  function liveOfKind(kind) {
    for (const h of live.values()) {
      if (h.kind === kind) return h;
    }
    return null;
  }

  function refuseKind(kind) {
    const h = liveOfKind(kind);
    if (!h) return null;
    const label = kind === "rules" ? "Rules scan" : kind === "duplicates" ? "Duplicates scan" : "Offload";
    return {
      error: `A ${label} is already running. Stop it or wait for it to finish before starting another.`,
      jobId: h.id,
      kind,
    };
  }

  function isLiveId(id) {
    return live.has(id);
  }

  function registerLive(id, kind, abortController) {
    const handle = live.get(id) || { id, kind, abortController, clients: new Set(), lastPayload: null };
    handle.kind = kind;
    handle.abortController = abortController || handle.abortController;
    live.set(id, handle);
    return handle;
  }

  function addClient(id, res) {
    const h = live.get(id);
    if (!h) return false;
    if (!res.headersSent) {
      res.writeHead(200, SSE_HEADERS);
    }
    h.clients.add(res);
    res.on("close", () => { h.clients.delete(res); });
    if (h.lastPayload) {
      try { res.write(`data: ${JSON.stringify(h.lastPayload)}\n\n`); } catch {}
    }
    return true;
  }

  function broadcast(id, data) {
    const h = live.get(id);
    if (!h) return;
    const payload = { ...data, jobId: id, kind: h.kind };
    h.lastPayload = payload;
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of h.clients) {
      try { res.write(line); } catch {}
    }
  }

  function endLive(id) {
    const h = live.get(id);
    if (!h) return;
    for (const res of [...h.clients]) {
      try { res.end(); } catch {}
    }
    live.delete(id);
  }

  function abortLive(id) {
    const h = live.get(id);
    if (!h) return false;
    if (h.abortController) h.abortController.abort();
    return true;
  }

  function abortKind(kind) {
    let n = 0;
    for (const h of [...live.values()]) {
      if (h.kind !== kind) continue;
      if (h.abortController) h.abortController.abort();
      n++;
    }
    return n;
  }

  sweepOnBoot();

  return {
    KINDS,
    STALE_MS,
    SSE_HEADERS,
    get,
    create,
    markRunning,
    upsertStale,
    touch,
    finish,
    sweepStale,
    list,
    publicOf,
    liveOfKind,
    refuseKind,
    isLiveId,
    registerLive,
    addClient,
    broadcast,
    endLive,
    abortLive,
    abortKind,
  };
}

module.exports = { createJobStore, SSE_HEADERS, STALE_MS, KINDS };
