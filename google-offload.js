const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const secrets = require("./secrets-store");
const { execFileSync } = require("child_process");
const sharp = require("sharp");

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const PHOTOS_API = "https://photoslibrary.googleapis.com/v1";
const SCOPE = "https://www.googleapis.com/auth/photoslibrary.appendonly";

function mimeFromName(name) {
  const ext = path.extname(name || "").toLowerCase();
  return {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".bmp": "image/bmp",
  }[ext] || "application/octet-stream";
}

function redirectUri() {
  // Pin the redirect URI instead of trusting the Host header. Google requires
  // the token-exchange redirect_uri to byte-match the authorize redirect_uri,
  // and a localhost vs 127.0.0.1 mismatch surfaces as "invalid client secret".
  // The desktop shell sets PHOTOTRIAGE_PUBLIC_ORIGIN to the actual port it
  // grabbed; that redirect must also be registered in the Google OAuth client.
  const origin = process.env.PHOTOTRIAGE_PUBLIC_ORIGIN || "http://localhost:3456";
  return origin.replace(/\/+$/, "") + "/api/offload/google/callback";
}

module.exports = function attachGoogleOffload(ctx) {
  const {
    app,
    DATA_DIR,
    getAlbumPhotoUUIDs,
    queryPhotosDB,
    findImagePath,
    exportFromPhotos,
    cleanupExport,
    prefs,
    jobStore,
  } = ctx;

  const TOKEN_FILE = path.join(DATA_DIR, "google-photos.json");
  const ALBUM_MAP_FILE = path.join(DATA_DIR, "google-albums.json");
  const JOBS_FILE = path.join(DATA_DIR, "offload-jobs.json");

  const oauthStates = new Map();
  let activeOffloadAbort = null;
  let latestJobId = null;
  let offloadRunning = false;
  const ALBUM_FULL_MSG = "This Google album is full (20,000 photos). Successful uploads have stopped. Remaining photos need a new Google album.";
  const offloadPhaseState = {
    phase: "uploading",
    pauseReason: "",
    waitingMs: 0,
    exporting: 0,
    lastAction: "",
    batchSize: 0,
    creating: false,
  };

  function beginOffloadExport() {
    offloadPhaseState.exporting++;
    offloadPhaseState.phase = "exporting";
    offloadPhaseState.lastAction = "Exporting from Photos.app / iCloud";
  }
  function endOffloadExport() {
    offloadPhaseState.exporting = Math.max(0, offloadPhaseState.exporting - 1);
    if (!offloadPhaseState.exporting && offloadPhaseState.phase === "exporting") {
      offloadPhaseState.phase = "uploading";
    }
  }

  function loadJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, "utf-8")); }
    catch { return fallback; }
  }
  function saveJson(file, value) {
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, file);
  }

  function clientCreds() {
    const id = secrets.get("GOOGLE_CLIENT_ID");
    const secret = secrets.get("GOOGLE_CLIENT_SECRET");
    return { id, secret };
  }

  function loadTokens() { return loadJson(TOKEN_FILE, null); }
  function saveTokens(tokens) { saveJson(TOKEN_FILE, tokens); }

  function loadAlbumMap() { return loadJson(ALBUM_MAP_FILE, {}); }
  function saveAlbumMap(map) { saveJson(ALBUM_MAP_FILE, map); }

  function loadJobs() { return loadJson(JOBS_FILE, {}); }
  function saveJobs(jobs) { saveJson(JOBS_FILE, jobs); }

  function googleConnected() {
    const t = loadTokens();
    return !!(t && t.refresh_token);
  }

  function isQuotaError(err) {
    const status = err && err.status;
    const msg = String((err && err.message) || err || "");
    return status === 429 || /quota exceeded|rateLimitExceeded|resource_exhausted|too many requests/i.test(msg);
  }

  function isAlbumFullError(err) {
    const msg = String((err && err.message) || err || "");
    const code = err && (err.code != null ? String(err.code) : "");
    return code === "ERR_PHOTO_PER_ALBUM_LIMIT"
      || /ERR_PHOTO_PER_ALBUM_LIMIT/i.test(msg)
      || /maximum number of photos in an album/i.test(msg)
      || /per[- ]?album limit/i.test(msg)
      || /20,?000 (media items|photos)/i.test(msg);
  }

  function isRetryableItemError(message) {
    if (isAlbumFullError({ message })) return false;
    return /aborted|error while trying to create|internal|unavailable|deadline|temporar|try again|backend|fetch failed|network|econnreset|etimedout|socket|quota|rate.?limit|resource_exhausted|too many requests|icloud|export failed|create this media/i
      .test(String(message || ""));
  }

  function failureSplit(job) {
    const reasons = {};
    let retryableFailed = 0;
    let permanentFailed = 0;
    for (const item of Object.values((job && job.items) || {})) {
      if (!item || item.googleMediaId || !item.error) continue;
      const msg = String(item.error);
      reasons[msg] = (reasons[msg] || 0) + 1;
      if (isAlbumFullError({ message: msg })) {
        if (job && job.continuePass) retryableFailed++;
        else permanentFailed++;
      } else if (isRetryableItemError(msg)) retryableFailed++;
      else permanentFailed++;
    }
    let topError = "";
    let topN = 0;
    for (const [msg, n] of Object.entries(reasons)) {
      if (n > topN) {
        topN = n;
        topError = msg;
      }
    }
    if (isAlbumFullError({ message: topError })) topError = ALBUM_FULL_MSG;
    return { retryableFailed, permanentFailed, topError };
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        const e = new Error("aborted");
        e.aborted = true;
        reject(e);
        return;
      }
      const timer = setTimeout(resolve, ms);
      if (!signal) return;
      const onAbort = () => {
        clearTimeout(timer);
        const e = new Error("aborted");
        e.aborted = true;
        reject(e);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  function mergeAlbumJob(jobs, appleAlbum, googleAlbum, preferId, failedOnly) {
    if (preferId && jobs[preferId] && (!isArchived(jobs[preferId]) || failedOnly)) {
      const job = jobs[preferId];
      job.items = job.items || {};
      return job;
    }
    // A run whose Apple copies are already gone must not be resumed: its items
    // all carry a googleMediaId, so a new run over the same album pair would
    // skip every photo and report itself finished without uploading anything.
    const matching = Object.values(jobs)
      .filter((j) => j.appleAlbum === appleAlbum && j.googleAlbum === googleAlbum && !isArchived(j))
      .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const job = matching[0] || {
      id: crypto.randomBytes(8).toString("hex"),
      appleAlbum,
      googleAlbum,
      status: "running",
      items: {},
      total: 0,
      startedAt: Date.now(),
    };
    job.items = job.items || {};
    for (const prev of matching) {
      for (const [uuid, item] of Object.entries(prev.items || {})) {
        if (item && item.googleMediaId) job.items[uuid] = item;
      }
    }
    return job;
  }

  function resolveOffloadItemsJobId(resumeJobId) {
    const id = String(resumeJobId || "");
    const jobs = loadJobs();
    if (id && jobs[id]) return id;
    if (!jobStore || !id) return id;
    const rec = jobStore.get(id);
    if (!rec) return id;
    const candidates = [
      rec.sourceJobId,
      rec.params && rec.params.offloadJobId,
      rec.stats && rec.stats.offloadJobId,
      rec.stats && rec.stats.sourceJobId,
      rec.stats && rec.stats.id,
    ];
    for (const c of candidates) {
      const cid = String(c || "");
      if (cid && jobs[cid]) return cid;
    }
    return id;
  }

  async function refreshAccessToken() {
    const t = loadTokens();
    if (!t || !t.refresh_token) throw new Error("Google Photos is not connected");
    if (t.access_token && t.expiry && Date.now() < t.expiry - 60000) return t.access_token;
    const { id, secret } = clientCreds();
    const body = new URLSearchParams({
      client_id: id,
      client_secret: secret,
      refresh_token: t.refresh_token,
      grant_type: "refresh_token",
    });
    const res = await fetch(GOOGLE_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || "Google token refresh failed");
    }
    t.access_token = data.access_token;
    t.expiry = Date.now() + (data.expires_in || 3600) * 1000;
    saveTokens(t);
    return t.access_token;
  }

  async function photosFetch(pathname, opts = {}) {
    const token = await refreshAccessToken();
    const res = await fetch(PHOTOS_API + pathname, {
      ...opts,
      signal: opts.signal || (activeOffloadAbort && !activeOffloadAbort.signal.aborted ? activeOffloadAbort.signal : undefined),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(opts.headers || {}),
      },
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 300) }; }
    if (!res.ok) {
      const msg = data.error?.message || data.raw || `Google Photos HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function ensureGoogleAlbum(title) {
    const map = loadAlbumMap();
    if (map[title]) return map[title];
    const data = await photosFetch("/albums", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ album: { title } }),
    });
    if (!data.id) throw new Error("Google Photos did not return an album id");
    map[title] = data.id;
    saveAlbumMap(map);
    return data.id;
  }

  async function uploadBytes(fileName, buf, mime) {
    const token = await refreshAccessToken();
    const res = await fetch(PHOTOS_API + "/uploads", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
        "X-Goog-Upload-File-Name": fileName,
        "X-Goog-Upload-Protocol": "raw",
        "X-Goog-Upload-Content-Type": mime,
      },
      body: buf,
      signal: activeOffloadAbort && !activeOffloadAbort.signal.aborted ? activeOffloadAbort.signal : undefined,
    });
    if (!res.ok) {
      const text = await res.text();
      const err = new Error(text.slice(0, 240) || `upload HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const uploadToken = (await res.text()).trim();
    if (!uploadToken) throw new Error("empty upload token");
    return uploadToken;
  }

  // Google allows up to 50 items per batchCreate and explicitly asks for these
  // calls to be serial per user. One call per photo was the reason the first run
  // burned through the 30-writes-per-minute quota after 73 photos.
  const BATCH_CREATE_MAX = 50;

  async function createMediaItems(albumId, entries) {
    const data = await photosFetch("/mediaItems:batchCreate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        albumId,
        newMediaItems: entries.map((e) => ({
          simpleMediaItem: { uploadToken: e.uploadToken, fileName: e.fileName },
        })),
      }),
    });
    const results = data.newMediaItemResults || [];
    return entries.map((e, i) => {
      const status = results[i];
      const mediaId = status && status.mediaItem && status.mediaItem.id;
      if (mediaId) return { ...e, mediaId };
      const msg = (status && status.status && status.status.message) || "Google Photos did not create the item";
      const code = status && status.status && status.status.code;
      return { ...e, error: msg, code };
    });
  }

  function listAppleAlbums() {
    try {
      const raw = execFileSync("osascript", ["-l", "JavaScript", "-e",
        "JSON.stringify((function(){var P=Application('Photos');P.launch();return P.albums.name();})())"], { timeout: 30000 });
      const names = JSON.parse(raw.toString());
      return (names || []).filter((n) => n && String(n).trim());
    } catch {
      const rows = queryPhotosDB(
        "SELECT DISTINCT ZTITLE as title FROM ZGENERICALBUM WHERE ZTITLE IS NOT NULL AND ZTITLE != '' ORDER BY ZTITLE"
      );
      return rows.map((r) => r.title).filter(Boolean);
    }
  }

  function assetRowsForUuids(uuids) {
    const out = [];
    for (let i = 0; i < uuids.length; i += 200) {
      const chunk = uuids.slice(i, i + 200);
      const inList = chunk.map((u) => `'${u.replace(/'/g, "''")}'`).join(",");
      const rows = queryPhotosDB(
        `SELECT ZUUID, ZFILENAME, ZDIRECTORY FROM ZASSET WHERE ZUUID IN (${inList})`
      );
      out.push(...rows);
    }
    return out;
  }

  async function fileForUpload(uuid, filename, directory) {
    let imgPath = findImagePath(uuid, filename, directory, true);
    let exported = false;
    if (!imgPath) {
      beginOffloadExport();
      try { imgPath = await exportFromPhotos(uuid, true); }
      finally { endOffloadExport(); }
      exported = !!imgPath;
    }
    if (!imgPath) {
      beginOffloadExport();
      try { imgPath = await exportFromPhotos(uuid, false); }
      finally { endOffloadExport(); }
      exported = !!imgPath;
    }
    if (!imgPath) return null;
    return { imgPath, exported };
  }

  // Uploads only the bytes and returns a token. Creating the media item is the
  // rate-limited half, so it is handled separately in batches.
  async function uploadBytesFor(uuid, filename, imgPath) {
    const uploadName = filename || path.basename(imgPath);
    const mime = mimeFromName(uploadName);
    try {
      const buf = await fs.promises.readFile(imgPath);
      const uploadToken = await uploadBytes(uploadName, buf, mime);
      return { uuid, fileName: uploadName, uploadToken };
    } catch (e) {
      const msg = String(e.message || "");
      const needsJpeg = /heic|heif|unsupported|INVALID_ARGUMENT|Bad Request/i.test(msg)
        || mime === "image/heic" || mime === "image/heif";
      if (!needsJpeg || isQuotaError(e)) throw e;
      const jpegName = uploadName.replace(/\.(heic|heif)$/i, ".jpg");
      const buf = await sharp(imgPath).jpeg({ quality: 90 }).toBuffer();
      const uploadToken = await uploadBytes(jpegName, buf, "image/jpeg");
      return { uuid, fileName: jpegName, uploadToken };
    }
  }

  // Google's documented ceiling is 30 write requests per minute per user. Byte
  // uploads are cheap against that; batchCreate is what counts. Holding writes
  // to 24/min leaves headroom so a burst never turns into a failed photo.
  function makeRateLimiter(perMinute) {
    const intervalMs = 60000 / perMinute;
    let next = 0;
    return async function take(signal) {
      const now = Date.now();
      const at = Math.max(now, next);
      next = at + intervalMs;
      if (at > now) await sleep(at - now, signal);
    };
  }

  function offloadActuallyLive() {
    return !!(offloadRunning && activeOffloadAbort && !activeOffloadAbort.signal.aborted && jobStore && jobStore.liveOfKind("offload"));
  }

  function isOffloadJobLive(jobId) {
    if (!jobId) return false;
    if (offloadActuallyLive() && latestJobId === jobId) return true;
    if (!jobStore) return false;
    const live = jobStore.liveOfKind("offload");
    if (!live) return false;
    if (live.id === jobId) return true;
    const rec = jobStore.get(live.id);
    if (!rec) return false;
    return rec.sourceJobId === jobId || (rec.params && rec.params.offloadJobId === jobId);
  }

  function healIncompleteOffloads(preloaded) {
    const jobs = preloaded || loadJobs();
    let diskChanged = false;
    for (const job of Object.values(jobs)) {
      if (!job || isArchived(job)) continue;
      if (isOffloadJobLive(job.id)) continue;
      if (job.status === "ready" || job.status === "done" || isArchived(job)) continue;
      const pub = publicJob(job);
      const incomplete = (pub.uploaded || 0) < (pub.total || 0);
      if (!incomplete) continue;
      const hasAlbumFull = Object.values(job.items || {}).some((x) => x && !x.googleMediaId && isAlbumFullError({ message: x.error }));
      if (hasAlbumFull && !job.continuePass) {
        job.albumFull = true;
        job.error = ALBUM_FULL_MSG;
        job.phase = "album_full";
        diskChanged = true;
      }
      if (job.status === "running") {
        job.status = "stale";
        if (!job.error) job.error = "This job stopped because the server was restarted or stopped responding.";
        diskChanged = true;
      }
      if (jobStore && jobStore.upsertStale) {
        jobStore.upsertStale({
          id: job.id,
          kind: "offload",
          startedAt: job.startedAt,
          heartbeatAt: job.heartbeatAt || job.startedAt,
          sourceJobId: job.id,
          params: {
            appleAlbum: job.appleAlbum,
            googleAlbum: job.googleAlbum,
            offloadJobId: job.id,
          },
          stats: {
            uploaded: pub.uploaded,
            failed: pub.failed,
            total: pub.total,
            processed: pub.uploaded,
            googleItems: pub.googleItems,
            collapsed: pub.collapsed,
            albumFull: !!job.albumFull,
            phase: job.albumFull ? "album_full" : "interrupted",
          },
          error: job.albumFull ? ALBUM_FULL_MSG : (job.error || "This job stopped because the server was restarted or stopped responding."),
        });
      }
    }
    if (diskChanged) saveJobs(jobs);
    return jobs;
  }

  app.get("/api/offload/status", (req, res) => {
    const { id, secret } = clientCreds();
    const jobs = healIncompleteOffloads(loadJobs());
    const list = Object.values(jobs).sort(
      (a, b) => (b.finishedAt || b.startedAt || 0) - (a.finishedAt || a.startedAt || 0)
    );
    const inMemory = latestJobId && jobs[latestJobId];
    const current = (inMemory && !isArchived(inMemory) ? inMemory : null)
      || list.find((j) => {
        if (isArchived(j)) return false;
        const up = publicJob(j).uploaded || 0;
        return up < (j.total || 0) || j.status === "stale" || j.status === "running" || j.status === "stopped";
      })
      || list.find((j) => !isArchived(j))
      || null;
    const done = list.find((j) => isArchived(j) && !j.historyDismissedAt) || null;
    const actuallyLive = !!(current && offloadActuallyLive() && isOffloadJobLive(current.id));
    const pub = current ? publicJob(current) : null;
    if (pub && current && current.albumFull && !actuallyLive) {
      pub.albumFull = true;
      pub.phase = "album_full";
      pub.error = ALBUM_FULL_MSG;
      pub.resumable = true;
      pub.live = false;
    } else if (pub && !actuallyLive && (pub.status === "running" || pub.status === "stale" || pub.resumable)) {
      pub.status = "stale";
      pub.resumable = true;
      pub.live = false;
      pub.phase = "interrupted";
    } else if (pub && actuallyLive) {
      pub.live = true;
      pub.phase = offloadPhaseState.phase || pub.phase;
      pub.waitingMs = offloadPhaseState.waitingMs || pub.waitingMs;
      pub.pauseReason = offloadPhaseState.pauseReason || pub.pauseReason;
      pub.heartbeatAt = Date.now();
    }
    res.json({
      googleConfigured: !!(id && secret),
      googleConnected: googleConnected(),
      running: !!actuallyLive,
      job: pub,
      lastRun: done ? publicJob(done) : null,
    });
  });

  app.post("/api/offload/dismiss", (req, res) => {
    const { jobId } = req.body || {};
    const jobs = loadJobs();
    const job = jobs[jobId];
    if (!job) return res.status(404).json({ error: "Offload job not found" });
    job.historyDismissedAt = Date.now();
    saveJobs(jobs);
    res.json({ ok: true });
  });

  app.get("/api/offload/job/:id", (req, res) => {
    const jobs = loadJobs();
    const job = jobs[req.params.id];
    if (!job) return res.status(404).json({ error: "Offload job not found" });
    const summary = prefs && prefs.summarizeOffloadJob
      ? prefs.summarizeOffloadJob(job)
      : publicJob(job);
    res.json(summary);
  });

  app.get("/api/offload/apple-albums", (req, res) => {
    res.json({ albums: listAppleAlbums() });
  });

  app.get("/api/offload/google/connect", (req, res) => {
    const { id, secret } = clientCreds();
    if (!id || !secret) {
      return res.status(500).json({ error: "Google Client ID and Client Secret are not set. Open Settings and add them first." });
    }
    const state = crypto.randomBytes(16).toString("hex");
    oauthStates.set(state, Date.now());
    const url = new URL(GOOGLE_AUTH);
    url.searchParams.set("client_id", id);
    url.searchParams.set("redirect_uri", redirectUri(req));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", SCOPE);
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("state", state);
    res.json({ url: url.toString() });
  });

  app.get("/api/offload/google/callback", async (req, res) => {
    const { code, state, error } = req.query;
    const page = (ok, msg) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><html><body style="font-family:system-ui;padding:40px;max-width:520px">
        <h2>${ok ? "Google Photos connected" : "Could not connect"}</h2>
        <p>${msg}</p>
        <p><a href="/?mode=offload">Back to PhotoTriage Offload</a></p>
        <script>setTimeout(function(){ location.href='/?mode=offload'; }, 800);</script>
      </body></html>`);
    };
    if (error) return page(false, String(error));
    if (!code || !state || !oauthStates.has(state)) return page(false, "Missing or expired OAuth state. Try Connect Google again.");
    oauthStates.delete(state);
    const { id, secret } = clientCreds();
    try {
      const body = new URLSearchParams({
        client_id: id,
        client_secret: secret,
        code: String(code),
        grant_type: "authorization_code",
        redirect_uri: redirectUri(req),
      });
      const tokenRes = await fetch(GOOGLE_TOKEN, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      const data = await tokenRes.json();
      if (!tokenRes.ok || !data.refresh_token) {
        return page(false, data.error_description || data.error || "Google did not return a refresh token. Reconnect and click Allow.");
      }
      saveTokens({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expiry: Date.now() + (data.expires_in || 3600) * 1000,
      });
      return page(true, "You can close this tab. PhotoTriage is ready to offload.");
    } catch (e) {
      return page(false, e.message);
    }
  });

  function publicJob(job) {
    const extra = prefs && prefs.summarizeOffloadJob ? prefs.summarizeOffloadJob(job) : null;
    const items = job.items || {};
    const uploaded = extra ? extra.uploaded : Object.values(items).filter((x) => x.googleMediaId).length;
    const failed = extra ? extra.failed : Object.values(items).filter((x) => x.error && !x.googleMediaId).length;
    const deleted = extra ? extra.deleted : Object.values(items).filter((x) => x.deleted).length;
    const googleItems = extra ? extra.googleItems : new Set(
      Object.values(items).map((x) => x.googleMediaId).filter(Boolean)
    ).size;
    const split = failureSplit(job);
    const jobError = (job.status === "error" || job.status === "stopped" || job.albumFull)
      ? (job.error || (job.albumFull ? ALBUM_FULL_MSG : null))
      : null;
    return {
      id: job.id,
      appleAlbum: job.appleAlbum,
      googleAlbum: job.googleAlbum,
      status: job.status,
      total: job.total,
      uploaded,
      googleItems,
      collapsed: extra ? extra.collapsed : Math.max(0, uploaded - googleItems),
      failed,
      deleted,
      failureReasons: extra && extra.failureReasons ? extra.failureReasons : [],
      readyForDelete: job.status === "ready" && uploaded > 0 && !job.albumFull && failed === 0,
      appleDeleteConfirmedAt: job.appleDeleteConfirmedAt || null,
      finishedAt: job.finishedAt || null,
      startedAt: job.startedAt || null,
      heartbeatAt: job.heartbeatAt || null,
      error: jobError,
      phase: job.albumFull ? "album_full" : (job.phase || null),
      waitingMs: job.waitingMs || 0,
      pauseReason: job.albumFull ? ALBUM_FULL_MSG : (job.pauseReason || null),
      failedOnly: !!job.failedOnly,
      albumFull: !!job.albumFull,
      continuePass: job.continuePass || null,
      continueGoogleAlbum: job.continueGoogleAlbum || null,
      retryableFailed: split.retryableFailed,
      permanentFailed: split.permanentFailed,
      topError: split.topError || jobError || null,
      lastAction: job.lastAction || offloadPhaseState.lastAction || "",
      resumable: !isArchived(job) && uploaded < (job.total || 0) && job.status !== "ready" && job.status !== "done",
    };
  }

  // A run the user has already finished in Photos has nothing left to act on,
  // so it stops being the live panel and becomes a one line history entry.
  function isArchived(job) {
    return !!job.appleDeleteConfirmedAt;
  }

  app.get("/api/offload/stream", async (req, res) => {
    const resumeJobId = String(req.query.resumeJobId || "");
    const itemsJobId = resolveOffloadItemsJobId(resumeJobId);
    let failedOnly = /^(1|true|yes)$/i.test(String(req.query.failedOnly || ""));
    let continueNewAlbum = /^(1|true|yes)$/i.test(String(req.query.continue || ""));
    if (continueNewAlbum) failedOnly = false;
    if (failedOnly && !resumeJobId) {
      return res.status(400).json({ error: "failedOnly requires resumeJobId" });
    }
    if (continueNewAlbum && !resumeJobId) {
      return res.status(400).json({ error: "continue requires resumeJobId" });
    }
    if (resumeJobId && jobStore && jobStore.addClient(resumeJobId, res)) {
      return;
    }
    if (itemsJobId && itemsJobId !== resumeJobId && jobStore && jobStore.addClient(itemsJobId, res)) {
      return;
    }
    const appleAlbum = String(req.query.appleAlbum || "").trim();
    const googleAlbum = String(req.query.googleAlbum || appleAlbum || "PhotoTriage Offload").trim();
    if (!appleAlbum && resumeJobId) {
      const prev = jobStore && jobStore.get(resumeJobId);
      if (prev && prev.params) {
        req.query.appleAlbum = prev.params.appleAlbum;
        req.query.googleAlbum = prev.params.googleAlbum;
      }
    }
    const apple = String(req.query.appleAlbum || appleAlbum || "").trim();
    const google = String(req.query.googleAlbum || googleAlbum || apple || "PhotoTriage Offload").trim();
    if (!apple) return res.status(400).json({ error: "appleAlbum required" });
    if (!googleConnected()) return res.status(401).json({ error: "Connect Google Photos first" });
    const liveOff = jobStore && jobStore.liveOfKind("offload");
    if (offloadRunning || offloadActuallyLive() || liveOff) {
      const liveJob = liveOff && jobStore.get(liveOff.id);
      const liveAlbum = liveJob && liveJob.params && liveJob.params.appleAlbum;
      const sameAlbum = liveAlbum && liveAlbum === apple;
      return res.status(409).json({
        error: sameAlbum
          ? "An offload of this album is already running. Starting another would upload the same photos twice."
          : "An offload is already running. Only one offload at a time.",
        jobId: liveOff ? liveOff.id : undefined,
        kind: "offload",
      });
    }
    offloadRunning = true;

    const abortController = new AbortController();
    activeOffloadAbort = abortController;

    const durableKey = (itemsJobId && jobStore && jobStore.get(itemsJobId) && jobStore.get(itemsJobId).kind === "offload")
      ? itemsJobId
      : ((resumeJobId && jobStore && jobStore.get(resumeJobId) && jobStore.get(resumeJobId).kind === "offload") ? resumeJobId : "");
    const durable = (jobStore && durableKey)
      ? jobStore.markRunning(durableKey)
      : (jobStore ? jobStore.create({
        kind: "offload",
        params: { appleAlbum: apple, googleAlbum: google, offloadJobId: itemsJobId || undefined },
        sourceJobId: itemsJobId || null,
      }) : null);
    if (jobStore && durable) jobStore.registerLive(durable.id, "offload", abortController);
    if (!res.headersSent) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
    }
    if (jobStore && durable) jobStore.addClient(durable.id, res);

    let job = null;
    let heartbeatTimer = null;
    try {

    const write = (data) => {
      if (jobStore && durable) {
        jobStore.broadcast(durable.id, data);
        jobStore.touch(durable.id, {
          total: data.total, uploaded: data.uploaded, failed: data.failed, processed: data.uploaded,
          googleItems: data.googleItems, collapsed: data.collapsed,
          phase: data.phase, waitingMs: data.waitingMs, pauseReason: data.pauseReason,
          queued: data.queued, inFlight: data.inFlight, albumFull: data.albumFull,
          continuePass: data.continuePass, continueGoogleAlbum: data.continueGoogleAlbum,
          retryableFailed: data.retryableFailed, permanentFailed: data.permanentFailed,
          topError: data.topError, lastAction: data.lastAction,
          appleAlbum: data.appleAlbum, googleAlbum: data.googleAlbum,
        });
      } else {
        try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch {}
      }
    };

    const jobs = loadJobs();
    const preferId = itemsJobId || resumeJobId || "";
    job = mergeAlbumJob(jobs, apple, google, preferId, failedOnly || continueNewAlbum);
    job.failedOnly = !!failedOnly;
    const prevGoogleName = job.googleAlbum;
    const prevAlbumIdEarly = job.googleAlbumId;
    latestJobId = job.id;
    if ((failedOnly || continueNewAlbum) && preferId && job.id !== preferId) {
      write({ type: "fatal", error: "Offload job not found for retry" });
      return;
    }
    if (job.albumFull && !job.albumFullGoogleAlbum) {
      job.albumFullGoogleAlbum = job.googleAlbum;
      job.albumFullGoogleAlbumId = job.googleAlbumId;
    }
    if (!continueNewAlbum && job.continuePass && job.continueGoogleAlbum && google === job.continueGoogleAlbum) {
      continueNewAlbum = true;
    }
    const resumingContinue = !!(continueNewAlbum && job.continuePass && job.continueGoogleAlbum && google === job.continueGoogleAlbum);
    const blockedAlbumName = job.albumFullGoogleAlbum || prevGoogleName;
    if (continueNewAlbum && !resumingContinue && blockedAlbumName && google.toLowerCase() === String(blockedAlbumName).toLowerCase()) {
      write({ type: "fatal", error: "That is the same Google album, and it is full. Type a different name." });
      return;
    }
    if (durable) {
      durable.sourceJobId = job.id;
      durable.params = Object.assign({}, durable.params, {
        appleAlbum: apple,
        googleAlbum: google,
        offloadJobId: job.id,
      });
    }

    const uuidSet = getAlbumPhotoUUIDs(apple);
    let uuids = [...uuidSet];
    if (failedOnly || continueNewAlbum) {
      const failedIds = Object.keys(job.items || {}).filter((u) => {
        const item = job.items[u];
        return item && item.error && !item.googleMediaId;
      });
      const seen = new Set(uuids);
      for (const u of failedIds) {
        if (!seen.has(u)) uuids.push(u);
      }
    }
    if (!failedOnly && !continueNewAlbum) job.total = uuids.length;
    else job.total = job.total || uuids.length;
    job.status = "running";
    job.appleAlbum = apple;
    if (!continueNewAlbum) job.googleAlbum = google;
    jobs[job.id] = job;
    saveJobs(jobs);

    write({ type: "init", startedAt: job.startedAt, heartbeatAt: Date.now(), phase: "uploading", ...publicJob(job) });
    if (!uuids.length) {
      job.status = "error";
      job.error = `No photos found in Apple Photos album "${apple}"`;
      saveJobs(jobs);
      write({ type: "fatal", error: job.error, ...publicJob(job) });
      return;
    }

    let googleAlbumId;
    try {
      googleAlbumId = await ensureGoogleAlbum(google);
      const prevAlbumId = prevAlbumIdEarly || job.googleAlbumId;
      const knownFull = !!(job.albumFull || Object.values(job.items || {}).some((x) => x && !x.googleMediaId && isAlbumFullError({ message: x.error })));
      if (continueNewAlbum) {
        const origFullId = job.albumFullGoogleAlbumId;
        const origFullName = job.albumFullGoogleAlbum || (!job.continuePass && prevGoogleName);
        const sameId = !!(origFullId && origFullId === googleAlbumId);
        const sameName = !!(origFullName && google.toLowerCase() === String(origFullName).toLowerCase());
        if (sameId || sameName) {
          write({ type: "fatal", error: "That Google album is the same full album. Type a different name." });
          return;
        }
        job.albumFull = false;
        job.error = null;
        job.pauseReason = "";
        job.googleAlbum = google;
        job.googleAlbumId = googleAlbumId;
        job.continueGoogleAlbum = google;
        if (job.continuePass !== 2) job.continuePass = 1;
        job.phase = job.continuePass === 2 ? "continue_rest" : "continue_failed";
        saveJobs(jobs);
      } else {
        if (knownFull && ((prevAlbumId && prevAlbumId === googleAlbumId) || (prevGoogleName && prevGoogleName === google))) {
          job.albumFull = true;
          job.googleAlbumId = googleAlbumId;
          job.error = ALBUM_FULL_MSG;
          job.phase = "album_full";
          job.pauseReason = ALBUM_FULL_MSG;
          const uploaded = Object.values(job.items || {}).filter((x) => x && x.googleMediaId).length;
          job.status = uploaded > 0 ? "ready" : "error";
          saveJobs(jobs);
          write({ type: "done", albumFull: true, phase: "album_full", error: ALBUM_FULL_MSG, ...publicJob(job) });
          return;
        }
        if (prevAlbumId && prevAlbumId !== googleAlbumId) job.albumFull = false;
        job.googleAlbumId = googleAlbumId;
        saveJobs(jobs);
      }
    } catch (e) {
      job.status = "error";
      job.error = e.message;
      saveJobs(jobs);
      write({ type: "fatal", error: e.message, ...publicJob(job) });
      return;
    }

    const rows = assetRowsForUuids(uuids);
    const byUuid = new Map(rows.map((r) => [r.ZUUID, r]));
    const startMs = job.startedAt || Date.now();
    const signal = abortController.signal;
    offloadPhaseState.phase = continueNewAlbum
      ? (job.continuePass === 2 ? "continue_rest" : "continue_failed")
      : "uploading";
    offloadPhaseState.pauseReason = "";
    offloadPhaseState.waitingMs = 0;

    const alreadyThere = uuids.filter((u) => job.items[u] && job.items[u].googleMediaId).length;
    if (alreadyThere) {
      const skipPhase = continueNewAlbum
        ? (job.continuePass === 2 ? "continue_rest" : "continue_failed")
        : "uploading";
      write({ type: "skip", count: alreadyThere, startedAt: job.startedAt, heartbeatAt: Date.now(), phase: skipPhase, ...publicJob(job) });
    }

    // Google's own guidance: upload bytes in parallel, create media items
    // serially in batches. Producers below fill a token queue; the single
    // consumer drains it 50 at a time under a write-rate limiter.
    const takeWrite = makeRateLimiter(24);
    let pending = [];
    let nextIdx = 0;
    let currentPass = 1;
    let albumFull = !!job.albumFull;
    const tokenQueue = [];
    const MAX_UPLOAD_WORKERS = 6;
    let uploadConcurrency = MAX_UPLOAD_WORKERS;
    let producersDone = false;
    let uploadedCount = 0;
    let failedCount = 0;
    let lastThrottleAt = 0;

    function markAlbumFull() {
      albumFull = true;
      job.albumFull = true;
      job.error = ALBUM_FULL_MSG;
      job.phase = "album_full";
      job.pauseReason = ALBUM_FULL_MSG;
      offloadPhaseState.phase = "album_full";
      offloadPhaseState.pauseReason = ALBUM_FULL_MSG;
      offloadPhaseState.lastAction = ALBUM_FULL_MSG;
      noteProgress({
        albumFull: true,
        phase: "album_full",
        pauseReason: ALBUM_FULL_MSG,
        lastAction: ALBUM_FULL_MSG,
        topError: ALBUM_FULL_MSG,
      });
    }

    function livePhase() {
      if (albumFull) return "album_full";
      if (signal.aborted) return "stopping";
      if (offloadPhaseState.phase === "waiting_google") return "waiting_google";
      if (offloadPhaseState.exporting) return "exporting";
      if (offloadPhaseState.creating) return "batch_create";
      if (job.continuePass === 1) return "continue_failed";
      if (job.continuePass === 2) return "continue_rest";
      if (currentPass > 1) return "retrying_failed";
      if (tokenQueue.length > 0 && tokenQueue.length < BATCH_CREATE_MAX && !producersDone) return "waiting_batch";
      if (tokenQueue.length >= BATCH_CREATE_MAX) return "batch_create";
      return "uploading";
    }

    function noteProgress(extra) {
      const extraObj = extra || {};
      const now = Date.now();
      if (albumFull || extraObj.albumFull) {
        offloadPhaseState.phase = "album_full";
      } else if (signal.aborted) {
        offloadPhaseState.phase = "stopping";
        offloadPhaseState.pauseReason = "Stopping this run. Already uploaded photos stay on Google.";
      } else if (extraObj.throttled) {
        offloadPhaseState.phase = "waiting_google";
        offloadPhaseState.waitingMs = extraObj.waitingMs || 0;
        offloadPhaseState.pauseReason = extraObj.pauseReason || extraObj.note || "Google quota";
      } else if (offloadPhaseState.exporting) {
        offloadPhaseState.phase = "exporting";
      } else if (offloadPhaseState.creating) {
        offloadPhaseState.phase = "batch_create";
      } else if (extraObj.phase) {
        offloadPhaseState.phase = extraObj.phase;
      } else {
        offloadPhaseState.phase = livePhase();
      }
      if (extraObj.lastAction) offloadPhaseState.lastAction = extraObj.lastAction;
      job.heartbeatAt = now;
      job.phase = extraObj.phase || offloadPhaseState.phase;
      job.waitingMs = extraObj.waitingMs != null ? extraObj.waitingMs : offloadPhaseState.waitingMs;
      job.pauseReason = extraObj.pauseReason || extraObj.note || offloadPhaseState.pauseReason || "";
      job.lastAction = offloadPhaseState.lastAction || "";
      job.albumFull = albumFull;
      const pub = publicJob(job);
      const inFlight = Math.max(0, pending.length - nextIdx) + tokenQueue.length;
      write({
        ...pub,
        elapsedMs: now - startMs,
        startedAt: job.startedAt || startMs,
        heartbeatAt: now,
        phase: job.phase,
        waitingMs: job.waitingMs,
        pauseReason: job.pauseReason,
        queued: tokenQueue.length,
        inFlight,
        batchSize: extraObj.batchSize || offloadPhaseState.batchSize || BATCH_CREATE_MAX,
        uploadConcurrency,
        lastAction: job.lastAction,
        albumFull: pub.albumFull,
        firstPass: currentPass === 1 && !extraObj.leftoverPass,
        ...extraObj,
        type: extraObj.throttled || extraObj.heartbeat ? "progress" : (extraObj.type || "uploaded"),
        error: extraObj.error != null ? extraObj.error : pub.error,
        failureReasons: pub.failureReasons,
      });
    }

    heartbeatTimer = setInterval(() => {
      if (signal.aborted || albumFull) {
        if (signal.aborted) noteProgress({ heartbeat: true, phase: "stopping" });
        return;
      }
      noteProgress({ heartbeat: true, phase: livePhase() });
    }, 4000);
    if (heartbeatTimer.unref) heartbeatTimer.unref();

    async function withQuotaRetry(fn, label) {
      let waitMs = 30000;
      for (let attempt = 0; attempt < 12; attempt++) {
        if (signal.aborted || albumFull) return { aborted: true };
        try {
          const value = await fn();
          if (offloadPhaseState.phase === "waiting_google") {
            offloadPhaseState.phase = "uploading";
            offloadPhaseState.waitingMs = 0;
            offloadPhaseState.pauseReason = "";
          }
          return { value };
        } catch (e) {
          if (e.aborted || signal.aborted || (e && e.name === "AbortError")) return { aborted: true };
          if (isAlbumFullError(e)) return { error: e, albumFull: true };
          if (!isQuotaError(e) && !(e.status >= 500)) return { error: e };
          lastThrottleAt = Date.now();
          if (isQuotaError(e) && uploadConcurrency > 2) uploadConcurrency--;
          const pause = isQuotaError(e) ? "Google quota" : "Google is retrying";
          noteProgress({
            throttled: true,
            waitingMs: waitMs,
            pauseReason: pause,
            lastAction: pause + ". Retry in " + Math.round(waitMs / 1000) + "s",
            note: `${label}: ${String(e.message || e).slice(0, 120)}`,
            phase: "waiting_google",
          });
          try { await sleep(waitMs, signal); } catch { return { aborted: true }; }
          waitMs = Math.min(waitMs * 2, 240000);
        }
      }
      return { error: new Error(`${label}: still rate limited after 12 attempts`) };
    }

    function recordFailure(uuid, filename, message) {
      job.items[uuid] = { ...(job.items[uuid] || {}), fileName: filename, error: message };
      failedCount++;
      write({ type: "error", uuid, ...publicJob(job), error: message });
    }

    async function producer(slot) {
      while (!signal.aborted && !albumFull) {
        if (nextIdx >= pending.length) return;
        if (slot >= uploadConcurrency) {
          try { await sleep(1000, signal); } catch { return; }
          continue;
        }
        if (tokenQueue.length >= BATCH_CREATE_MAX * 3) {
          try { await sleep(500, signal); } catch { return; }
          continue;
        }
        const i = nextIdx++;
        if (i >= pending.length) return;
        const uuid = pending[i];
        const row = byUuid.get(uuid) || {};
        const filename = row.ZFILENAME || `${uuid}.jpg`;
        const directory = row.ZDIRECTORY || "";

        let file;
        try {
          file = await fileForUpload(uuid, filename, directory);
        } catch (e) {
          if (albumFull) return;
          recordFailure(uuid, filename, e.message);
          continue;
        }
        if (!file) {
          recordFailure(uuid, filename, "original not on this Mac (iCloud) and export failed");
          continue;
        }

        offloadPhaseState.lastAction = "Uploading bytes to Google";
        const res = await withQuotaRetry(() => uploadBytesFor(uuid, filename, file.imgPath), "upload");
        if (file.exported) cleanupExport(uuid);
        if (res.aborted || albumFull) return;
        if (res.albumFull || (res.error && isAlbumFullError(res.error))) {
          markAlbumFull();
          return;
        }
        if (res.error) { recordFailure(uuid, filename, res.error.message); continue; }
        tokenQueue.push(res.value);
        offloadPhaseState.lastAction = "Uploaded bytes. Waiting to fill a Google batch of 50";
      }
    }

    async function writer() {
      while (!signal.aborted && !albumFull) {
        if (tokenQueue.length === 0) {
          if (producersDone) return;
          try { await sleep(250, signal); } catch { return; }
          continue;
        }
        if (tokenQueue.length < BATCH_CREATE_MAX && !producersDone) {
          offloadPhaseState.phase = "waiting_batch";
          offloadPhaseState.lastAction = "Filling a Google batch of 50";
          try { await sleep(250, signal); } catch { return; }
          continue;
        }
        const batch = tokenQueue.splice(0, BATCH_CREATE_MAX);
        offloadPhaseState.batchSize = batch.length;
        offloadPhaseState.creating = false;
        offloadPhaseState.phase = "waiting_batch";
        offloadPhaseState.lastAction = "Waiting to send a Google batch of " + batch.length;
        noteProgress({ phase: "waiting_batch", batchSize: batch.length, lastAction: offloadPhaseState.lastAction });
        try { await takeWrite(signal); } catch { return; }
        if (signal.aborted && !albumFull) {
          tokenQueue.unshift(...batch);
          return;
        }
        if (albumFull) return;
        offloadPhaseState.creating = true;
        offloadPhaseState.phase = "batch_create";
        offloadPhaseState.lastAction = "Waiting on a Google batchCreate of " + batch.length;
        noteProgress({ phase: "batch_create", batchSize: batch.length, lastAction: offloadPhaseState.lastAction });
        const res = await withQuotaRetry(() => createMediaItems(googleAlbumId, batch), "batchCreate");
        offloadPhaseState.creating = false;
        if (res.aborted || albumFull) return;
        if (res.albumFull || (res.error && isAlbumFullError(res.error))) {
          for (const e of batch) {
            if (!(job.items[e.uuid] && job.items[e.uuid].googleMediaId)) {
              job.items[e.uuid] = { ...(job.items[e.uuid] || {}), fileName: e.fileName, error: ALBUM_FULL_MSG };
            }
          }
          saveJobs(jobs);
          markAlbumFull();
          return;
        }
        if (res.error) {
          for (const e of batch) recordFailure(e.uuid, e.fileName, res.error.message);
          saveJobs(jobs);
          continue;
        }
        let hitFull = false;
        for (const out of res.value) {
          if (out.mediaId) {
            job.items[out.uuid] = { fileName: out.fileName, googleMediaId: out.mediaId, uploadedAt: Date.now() };
            uploadedCount++;
          } else if (isAlbumFullError({ message: out.error, code: out.code })) {
            recordFailure(out.uuid, out.fileName, out.error || ALBUM_FULL_MSG);
            hitFull = true;
          } else {
            recordFailure(out.uuid, out.fileName, out.error);
          }
        }
        saveJobs(jobs);
        offloadPhaseState.lastAction = "Sent a Google batchCreate of " + batch.length;
        noteProgress({ batched: batch.length, lastAction: offloadPhaseState.lastAction });
        if (hitFull) {
          markAlbumFull();
          return;
        }
      }
    }

    // A gentle recovery: if nothing has been throttled for a while, allow more
    // parallel uploads again up to the starting width.
    const recover = setInterval(() => {
      if (signal.aborted) return;
      if (uploadConcurrency < MAX_UPLOAD_WORKERS && Date.now() - lastThrottleAt > 120000) uploadConcurrency++;
    }, 30000);

    // Repeat passes while transient failures are still clearing. Each pass only
    // picks up photos with no Google media id, so nothing is ever sent twice.
    async function runPendingPass() {
      nextIdx = 0;
      producersDone = false;
      tokenQueue.length = 0;
      const before = Object.values(job.items).filter((x) => x.googleMediaId).length;
      const writerPromise = writer();
      await Promise.all(
        Array.from({ length: MAX_UPLOAD_WORKERS }, (_, slot) => producer(slot).catch(() => {}))
      );
      producersDone = true;
      await writerPromise;
      saveJobs(jobs);
      const after = Object.values(job.items).filter((x) => x.googleMediaId).length;
      return after - before;
    }

    function targetingNewAlbum() {
      const origName = job.albumFullGoogleAlbum || prevGoogleName;
      const origId = job.albumFullGoogleAlbumId;
      if (job.continuePass) return true;
      if (google && origName && google !== origName) return true;
      if (job.googleAlbumId && origId && job.googleAlbumId !== origId) return true;
      return false;
    }

    function pendingWithoutGoogle(opts) {
      const leftover = !!(opts && opts.leftover);
      const pass = (opts && opts.pass) || 1;
      const newAlbum = targetingNewAlbum();
      return uuids.filter((u) => {
        const item = job.items[u];
        if (item && item.googleMediaId) return false;
        if (failedOnly) return !!(item && item.error);
        if (item && isAlbumFullError({ message: item.error })) return newAlbum;
        if (leftover) return true;
        if (pass === 1 || !item || !item.error) return true;
        return isRetryableItemError(item.error);
      });
    }

    const MAX_PASSES = 4;
    const EXTRA_LEFTOVER_PASSES = 2;
    async function runPendingPasses() {
      for (let pass = 1; pass <= MAX_PASSES && !signal.aborted && !albumFull; pass++) {
        currentPass = pass;
        pending = pendingWithoutGoogle({ pass });
        if (!pending.length) break;
        if (pass > 1) {
          const phase = job.continuePass === 1 ? "continue_failed" : (job.continuePass === 2 ? "continue_rest" : "retrying_failed");
          noteProgress({ retryPass: pass, retrying: pending.length, phase, lastAction: "Retrying leftover photos" });
        }
        const recovered = await runPendingPass();
        if (albumFull || recovered === 0) break;
      }

      for (let extra = 1; extra <= EXTRA_LEFTOVER_PASSES && !signal.aborted && !albumFull; extra++) {
        currentPass = MAX_PASSES + extra;
        pending = pendingWithoutGoogle({ leftover: true });
        if (!pending.length) break;
        const phase = job.continuePass === 1 ? "continue_failed" : (job.continuePass === 2 ? "continue_rest" : "retrying_failed");
        noteProgress({ leftoverPass: extra, retrying: pending.length, phase, lastAction: "Retrying leftover photos" });
        if (extra > 1) {
          try { await sleep(5000, signal); } catch { break; }
        }
        await runPendingPass();
      }
    }

    async function runContinueNewAlbum() {
      const startPass = job.continuePass === 2 ? 2 : 1;
      if (startPass === 1) {
        job.continuePass = 1;
        job.failedOnly = true;
        failedOnly = true;
        job.phase = "continue_failed";
        saveJobs(jobs);
        pending = pendingWithoutGoogle({ pass: 1 });
        noteProgress({
          continuePass: 1,
          failedOnly: true,
          retrying: pending.length,
          phase: "continue_failed",
          lastAction: "Pass 1 of 2: uploading photos that failed in the full album, including the 20,000 cap",
        });
        await runPendingPasses();
      }
      if (!signal.aborted && !albumFull) {
        job.continuePass = 2;
        job.failedOnly = false;
        failedOnly = false;
        job.phase = "continue_rest";
        saveJobs(jobs);
        pending = pendingWithoutGoogle({ pass: 1 });
        noteProgress({
          continuePass: 2,
          failedOnly: false,
          retrying: pending.length,
          phase: "continue_rest",
          lastAction: "Pass 2 of 2: uploading photos that were never attempted",
        });
        await runPendingPasses();
      }
      if (!signal.aborted && !albumFull) {
        delete job.continuePass;
        delete job.continueGoogleAlbum;
        delete job.failedOnly;
      }
    }

    if (continueNewAlbum) await runContinueNewAlbum();
    else await runPendingPasses();
    if (continueNewAlbum && albumFull) {
      delete job.continuePass;
      delete job.failedOnly;
      job.albumFullGoogleAlbum = job.googleAlbum;
      job.albumFullGoogleAlbumId = job.googleAlbumId;
    } else if (!(continueNewAlbum && signal.aborted)) {
      delete job.failedOnly;
    }
    clearInterval(recover);
    clearInterval(heartbeatTimer);
    saveJobs(jobs);

    if (abortController.signal.aborted) {
      job.status = "stopped";
    } else if (albumFull) {
      job.albumFull = true;
      job.error = ALBUM_FULL_MSG;
      job.phase = "album_full";
      job.pauseReason = ALBUM_FULL_MSG;
      const uploaded = Object.values(job.items).filter((x) => x.googleMediaId).length;
      job.status = uploaded > 0 ? "ready" : "error";
    } else {
      const uploaded = Object.values(job.items).filter((x) => x.googleMediaId).length;
      if (job.appleDeleteConfirmedAt) job.status = "done";
      else job.status = uploaded > 0 ? "ready" : "error";
      if (job.status === "error") {
        if (!job.error) job.error = "Nothing uploaded";
      } else {
        job.error = null;
      }
    }
    job.finishedAt = Date.now();
    saveJobs(jobs);
    if (prefs) {
      const extra = prefs.summarizeOffloadJob(job) || publicJob(job);
      prefs.appendHistory({
        kind: "offload",
        sourceJobId: job.id,
        ...extra,
      });
      if (extra.appleAlbum) prefs.rememberAlbum(extra.appleAlbum);
    }
    write({ type: "done", ...publicJob(job) });
    } finally {
      offloadRunning = false;
      activeOffloadAbort = null;
      offloadPhaseState.phase = null;
      offloadPhaseState.pauseReason = "";
      offloadPhaseState.waitingMs = 0;
      try { clearInterval(heartbeatTimer); } catch {}
      if (jobStore && durable) {
        const st = job && job.status === "ready" ? "done" : ((job && job.status) || "error");
        const extra = (job && prefs) ? prefs.summarizeOffloadJob(job) : null;
        if (extra && job && job.albumFull) extra.albumFull = true;
        if (extra && job) {
          extra.continuePass = job.continuePass || null;
          extra.continueGoogleAlbum = job.continueGoogleAlbum || null;
          extra.phase = job.phase || extra.phase;
        }
        jobStore.finish(durable.id, st, extra, (job && (job.status === "error" || job.albumFull)) ? job.error : null);
      }
    }
  });

  function stopOffload() {
    offloadPhaseState.phase = "stopping";
    offloadPhaseState.pauseReason = "Stopping this run. Already uploaded photos stay on Google.";
    offloadPhaseState.lastAction = offloadPhaseState.pauseReason;
    if (activeOffloadAbort) activeOffloadAbort.abort();
    if (jobStore) {
      const live = jobStore.liveOfKind("offload");
      if (live) jobStore.abortLive(live.id);
    }
  }

  app.post("/api/offload/stop", (req, res) => {
    stopOffload();
    res.json({ ok: true });
  });

  app.get("/api/offload/open-photos", (req, res) => {
    const album = String(req.query.album || "");
    const script = album
      ? "function run(a){var P=Application('Photos');P.launch();P.activate();try{P.search({for:a[0]});}catch(e){}return 'ok';}"
      : "function run(){var P=Application('Photos');P.launch();P.activate();return 'ok';}";
    try {
      const args = ["-l", "JavaScript", "-e", script];
      if (album) args.push(album);
      execFileSync("osascript", args, { timeout: 20000 });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
    res.json({ ok: true });
  });

  app.post("/api/offload/mark-deleted", (req, res) => {
    const { jobId, confirm } = req.body || {};
    if (confirm !== true) {
      return res.status(400).json({ error: "confirm must be true. Nothing was changed." });
    }
    const jobs = loadJobs();
    const job = jobs[jobId];
    if (!job) return res.status(404).json({ error: "Offload job not found" });
    for (const item of Object.values(job.items || {})) {
      if (item.googleMediaId) item.deleted = true;
    }
    job.status = "done";
    job.appleDeleteConfirmedAt = Date.now();
    job.finishedAt = Date.now();
    job.error = null;
    saveJobs(jobs);
    if (prefs) {
      const extra = prefs.summarizeOffloadJob(job) || publicJob(job);
      prefs.appendHistory({
        kind: "offload-deleted",
        sourceJobId: job.id,
        ...extra,
        status: "done",
        finishedAt: job.appleDeleteConfirmedAt || extra.finishedAt,
      });
    }
    res.json(publicJob(job));
  });

  healIncompleteOffloads();

  return { healIncompleteOffloads, stopOffload };
};
