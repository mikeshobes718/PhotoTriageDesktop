(function () {
  var POLL_MS = 4000;
  var NARRATE_GAP_MS = 8000;
  var STALL_MS = 8000;
  var HIDE_MS = 900;
  var SIDECAR = "http://127.0.0.1:3457/api/ai/narrate";
  var SAME_ORIGIN = "/api/ai/narrate";

  var FALLBACK = {
    waiting_google: "Waiting on Google, this can sit 30s.",
    waiting_batch: "Filling a batch of 50.",
    batch_create: "Waiting on a Google batchCreate of 50.",
    album_full: "This Google album hit 20,000.",
    album_add: "Photos.app is adding a batch.",
    exporting: "Photos.app is exporting originals.",
    quota: "Waiting on Google, this can sit 30s.",
  };

  var WAIT_PHASES = {
    waiting_batch: 1,
    batch_create: 1,
    waiting_google: 1,
    exporting: 1,
    album_add: 1,
    quota: 1,
    album_full: 1,
  };

  var lineEl = null;
  var injected = false;
  var shown = "";
  var hideTimer = 0;
  var pollTimer = 0;
  var lastNarrateAt = 0;
  var narrateInFlight = false;
  var cache = {};
  var stall = { key: "", n: null, at: 0 };
  var lastReqKey = "";

  function dashless(s) {
    return String(s || "")
      .replace(/[\u2012\u2013\u2014\u2015]/g, ", ")
      .replace(/\s+,/g, ",")
      .replace(/,\s*,+/g, ",")
      .replace(/\s+/g, " ")
      .trim();
  }

  function cleanLine(s) {
    s = dashless(s);
    if (!s) return "";
    if (s.length > 160) s = s.slice(0, 157).replace(/\s+\S*$/, "") + ".";
    return s;
  }

  function isGoodLiveLine(s) {
    s = cleanLine(s);
    if (s.length < 20) return false;
    if (/^live(\s*:.*)?$/i.test(s)) return false;
    if (/^(connecting|starting|uploading|working)\.?$/i.test(s)) return false;
    return true;
  }

  function norm(s) {
    return dashless(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }

  function looksSame(a, b) {
    var x = norm(a);
    var y = norm(b);
    if (!x || !y) return false;
    if (x === y) return true;
    if (x.length >= 18 && y.indexOf(x) !== -1) return true;
    if (y.length >= 18 && x.indexOf(y) !== -1) return true;
    return false;
  }

  function jobOf(ctx) {
    ctx = ctx || {};
    var job = ctx.job;
    if (job && typeof job === "object") return job;
    if (ctx.offload && typeof ctx.offload === "object") return ctx.offload;
    return {};
  }

  function phaseOf(ctx) {
    var job = jobOf(ctx);
    var phase = String((ctx && ctx.livePhase) || job.phase || "").trim();
    var reason = String(job.pauseReason || ctx.pauseReason || "").toLowerCase();
    var liveUpload = /^(waiting_batch|batch_create|waiting_google|uploading|exporting|continue_failed|continue_rest|retrying_failed)$/i.test(phase)
      || Number(job.inFlight) > 0;
    if (liveUpload && phase !== "album_full") return phase || "uploading";
    if ((job.albumFull || phase === "album_full") && !liveUpload) return "album_full";
    if (phase === "waiting_google" || job.throttled) return "waiting_google";
    if (phase === "quota" || (reason && reason.indexOf("quota") !== -1 && WAIT_PHASES[phase])) {
      return phase === "waiting_google" ? "waiting_google" : (phase || "quota");
    }
    if (reason.indexOf("quota") !== -1 && !phase) return "quota";
    return phase;
  }

  function countsOf(ctx) {
    var job = jobOf(ctx);
    return {
      uploaded: Number(job.uploaded) || 0,
      processed: Number(job.processed) || 0,
      added: Number(job.addedToAlbum) || 0,
      inFlight: Number(job.inFlight) || 0,
      queued: Number(job.queued) || 0,
      total: Number(job.total) || 0,
      albumInFlight: Number(job.albumInFlight) || 0,
      batchSize: Number(job.batchSize || job.albumBatchSize) || 0,
    };
  }

  function progressCount(ctx) {
    var c = countsOf(ctx);
    var phase = phaseOf(ctx);
    var kind = (ctx && ctx.kind) || "";
    if (phase === "album_add" || kind === "rules" || kind === "duplicates") {
      if (phase === "album_add") return c.added;
      return c.processed || c.added;
    }
    return c.uploaded;
  }

  function cacheKey(ctx, stalled) {
    var c = countsOf(ctx);
    return [phaseOf(ctx), c.uploaded, c.processed, c.added, stalled ? "stall" : "go"].join("|");
  }

  function inferFromDom() {
    var body = document.body;
    var title = (document.getElementById("progTitle") || {}).textContent || "";
    var sub = (document.getElementById("progSubtitle") || {}).textContent || "";
    var live = (document.getElementById("progLiveText") || {}).textContent || "";
    var blob = (title + " " + sub + " " + live).toLowerCase();
    var mode = "";
    if (body && body.classList.contains("mode-offload")) mode = "offload";
    else if (document.querySelector('#modeToggle button.active[data-mode="duplicates"]')) mode = "duplicates";
    else if (document.querySelector('#modeToggle button.active[data-mode="offload"]')) mode = "offload";
    else if (document.querySelector('#modeToggle button.active[data-mode="rules"]')) mode = "rules";
    var phase = "";
    var continuing = /continuing into|pass 1 of 2|pass 2 of 2|retrying leftover|retrying failed/.test(blob);
    if (!continuing && /google album is full|album is full \(20,?000/.test(blob)) phase = "album_full";
    else if (/waiting on google|retry in \d/.test(blob)) phase = "waiting_google";
    else if (/\bquota\b/.test(blob) && !continuing) phase = "quota";
    else if (/batchcreate|waiting on a google batch/.test(blob)) phase = "batch_create";
    else if (/filling a (google )?batch/.test(blob)) phase = "waiting_batch";
    else if (/exporting from photos|exporting originals/.test(blob)) phase = "exporting";
    else if (/adding a batch|adding matches to photos|adding to photos/.test(blob)) phase = "album_add";
    var uploaded = 0;
    var um = sub.match(/([\d,]+)\s+uploaded/i);
    if (um) uploaded = Number(String(um[1]).replace(/,/g, "")) || 0;
    var inFlight = 0;
    var im = sub.match(/([\d,]+)\s+in flight/i);
    if (im) inFlight = Number(String(im[1]).replace(/,/g, "")) || 0;
    var total = 0;
    var tm = sub.match(/([\d,]+)\s+total/i);
    if (tm) total = Number(String(tm[1]).replace(/,/g, "")) || 0;
    return {
      mode: mode,
      kind: mode,
      livePhase: phase,
      liveLine: "",
      job: { phase: phase, uploaded: uploaded, inFlight: inFlight, total: total, live: wrapVisible() },
    };
  }

  function readContext() {
    var AI = window.PhotoTriageAI;
    var ctx = null;
    if (AI) {
      if (typeof AI.getContext === "function") {
        try { ctx = AI.getContext(); } catch (e) { ctx = AI.context; }
      } else {
        ctx = AI.context;
      }
    }
    if (!ctx || typeof ctx !== "object") ctx = inferFromDom();
    else {
      var dom = inferFromDom();
      if (!ctx.livePhase && dom.livePhase) ctx = Object.assign({}, ctx, { livePhase: dom.livePhase });
      if (!ctx.kind && dom.kind) ctx = Object.assign({}, ctx, { kind: dom.kind });
      if (!ctx.job && !ctx.offload && dom.job) ctx = Object.assign({}, ctx, { job: dom.job });
    }
    return ctx;
  }

  function wrapVisible() {
    var wrap = document.getElementById("progressViewWrap");
    if (!wrap) return false;
    if (wrap.style.display === "none") return false;
    var cs = window.getComputedStyle(wrap);
    return cs.display !== "none" && cs.visibility !== "hidden";
  }

  function kindIsBusy(kind) {
    if (!kind || typeof window.kindBusy !== "function") return false;
    try { return !!window.kindBusy(kind); } catch (e) { return false; }
  }

  function isBusy(ctx) {
    if (typeof window.anyJobLive === "function") {
      try { if (window.anyJobLive()) return true; } catch (e) {}
    }
    if (kindIsBusy("offload") || kindIsBusy("rules") || kindIsBusy("duplicates")) return true;
    var kind = ctx && ctx.kind;
    if (kindIsBusy(kind)) return true;
    var job = jobOf(ctx);
    if (job.live === true) return true;
    var st = String(job.status || "").toLowerCase();
    if (st === "running" || st === "live") return true;
    if (WAIT_PHASES[phaseOf(ctx)] && wrapVisible()) return true;
    var liveEl = document.getElementById("progLive");
    if (wrapVisible() && liveEl && liveEl.style.display !== "none") return true;
    return false;
  }

  function noteStall(ctx) {
    var n = progressCount(ctx);
    var key = String((ctx && ctx.kind) || "") + ":" + phaseOf(ctx);
    if (stall.key !== key || stall.n !== n) {
      stall = { key: key, n: n, at: Date.now() };
      return false;
    }
    return Date.now() - stall.at >= STALL_MS;
  }

  function shouldNarrate(ctx, stalled) {
    var phase = phaseOf(ctx);
    if (WAIT_PHASES[phase]) return true;
    return !!stalled && isBusy(ctx);
  }

  function fallbackLine(ctx, stalled) {
    var phase = phaseOf(ctx);
    var c = countsOf(ctx);
    var n = c.batchSize || 50;
    if (phase === "waiting_batch") return "Filling a batch of " + n + ".";
    if (phase === "batch_create") return "Waiting on a Google batchCreate of " + n + ".";
    if (FALLBACK[phase]) return FALLBACK[phase];
    if (stalled && c.inFlight > 0) {
      return "Google still has " + c.inFlight.toLocaleString() + " in flight. The uploaded count updates when a batch lands.";
    }
    if (stalled && c.albumInFlight > 0) return "Photos.app is adding a batch.";
    if (stalled) return "Work is still in flight. This pause is normal.";
    return "";
  }

  function subtitleText() {
    var el = document.getElementById("progSubtitle") || document.querySelector(".progress-subtitle") || document.querySelector(".progress-sub");
    return (el && el.textContent) || "";
  }

  function ensureLineEl() {
    var el = document.getElementById("aiLiveLine");
    if (el) {
      lineEl = el;
      return el;
    }
    var after =
      document.getElementById("progSubtitle") ||
      document.querySelector(".progress-subtitle") ||
      document.querySelector(".progress-sub") ||
      document.getElementById("progLive");
    if (!after || !after.parentNode) return null;
    el = document.createElement("div");
    el.id = "aiLiveLine";
    el.setAttribute("aria-live", "polite");
    el.style.cssText = "display:none;width:100%;max-width:560px;margin:-4px 0 12px;font-size:12px;line-height:1.45;color:var(--text-muted);text-align:center;";
    after.insertAdjacentElement("afterend", el);
    injected = true;
    lineEl = el;
    return el;
  }

  function paint(text) {
    var el = ensureLineEl();
    if (!el) return;
    text = cleanLine(text);
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = 0;
    }
    if (!text) {
      if (!shown) return;
      hideTimer = setTimeout(function () {
        hideTimer = 0;
        if (shown) return;
        el.textContent = "";
        el.hidden = true;
        el.style.display = "none";
      }, HIDE_MS);
      shown = "";
      return;
    }
    if (looksSame(shown, text)) {
      el.hidden = false;
      if (injected) el.style.display = "block";
      else el.style.display = "";
      return;
    }
    shown = text;
    el.textContent = text;
    el.hidden = false;
    el.style.display = injected ? "block" : "";
  }

  function hideLine() {
    paint("");
  }

  function skipBecauseOfficial(ctx, candidate) {
    if (candidate && looksSame(subtitleText(), candidate)) return true;
    return false;
  }

  function postNarrate(ctx) {
    var body = JSON.stringify({ context: ctx });
    var headers = { "Content-Type": "application/json" };
    var AI = window.PhotoTriageAI;
    if (AI && typeof AI.ptAi === "function") {
      return Promise.resolve(AI.ptAi("/narrate", { context: ctx })).then(function (data) {
        var line = data && (data.line || data.text);
        if (line) return cleanLine(line);
        throw new Error("empty");
      });
    }
    function one(url) {
      var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 20000) : 0;
      var opts = { method: "POST", headers: headers, body: body };
      if (ctrl) opts.signal = ctrl.signal;
      return fetch(url, opts).then(function (res) {
        if (res.status === 404) {
          var err = new Error("404");
          err.code = 404;
          throw err;
        }
        if (!res.ok) throw new Error("narrate " + res.status);
        return res.json();
      }).then(function (data) {
        var line = data && (data.line || data.text);
        if (!line) throw new Error("empty");
        return cleanLine(line);
      }).finally(function () {
        if (timer) clearTimeout(timer);
      });
    }
    return one(SAME_ORIGIN).catch(function (err) {
      var msg = String((err && err.message) || err || "");
      if (err && err.code === 404 || /404|Failed to fetch|NetworkError|Load failed/i.test(msg)) {
        return one(SIDECAR).catch(function () {
          return one("http://localhost:3457/api/ai/narrate");
        });
      }
      return one(SIDECAR);
    });
  }

  function maybeCallApi(ctx, key, stalled) {
    if (narrateInFlight) return;
    if (cache[key]) return;
    var now = Date.now();
    if (now - lastNarrateAt < NARRATE_GAP_MS) return;
    lastNarrateAt = now;
    narrateInFlight = true;
    lastReqKey = key;
    postNarrate(ctx).then(function (line) {
      narrateInFlight = false;
      if (!line) {
        cache[key] = fallbackLine(ctx, stalled);
        return;
      }
      cache[key] = line;
      if (lastReqKey !== key) return;
      var latest = readContext();
      var latestStalled = isBusy(latest) && stall.key === String((latest && latest.kind) || "") + ":" + phaseOf(latest) && stall.n === progressCount(latest) && Date.now() - stall.at >= STALL_MS;
      if (cacheKey(latest, latestStalled && !WAIT_PHASES[phaseOf(latest)]) !== key) return;
      if (skipBecauseOfficial(latest, line)) return;
      paint(line);
    }).catch(function () {
      narrateInFlight = false;
      if (!cache[key]) cache[key] = fallbackLine(ctx, stalled);
    });
  }

  function evaluate() {
    var ctx = readContext();
    var busy = isBusy(ctx);
    if (busy) startPoll();
    else stopPoll();

    var stalled = busy ? noteStall(ctx) : false;
    if (!busy) stall = { key: "", n: null, at: 0 };

    if (!shouldNarrate(ctx, stalled)) {
      hideLine();
      return;
    }

    var liveLine = cleanLine((ctx && ctx.liveLine) || "");
    if (isGoodLiveLine(liveLine)) {
      if (skipBecauseOfficial(ctx, liveLine)) hideLine();
      else paint(liveLine);
      return;
    }

    var key = cacheKey(ctx, stalled && !WAIT_PHASES[phaseOf(ctx)]);
    var local = cache[key] || fallbackLine(ctx, stalled);
    if (!local) {
      hideLine();
      return;
    }
    if (skipBecauseOfficial(ctx, local)) {
      hideLine();
      return;
    }
    paint(local);
    maybeCallApi(ctx, key, stalled);
  }

  function startPoll() {
    if (pollTimer) return;
    pollTimer = setInterval(evaluate, POLL_MS);
  }

  function stopPoll() {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = 0;
  }

  function onContext() {
    evaluate();
  }

  document.addEventListener("pt-ai-context", onContext);

  setInterval(function () {
    var cheap = false;
    if (typeof window.anyJobLive === "function") {
      try { cheap = !!window.anyJobLive(); } catch (e) {}
    }
    if (!cheap) cheap = wrapVisible();
    if (cheap && !pollTimer) evaluate();
  }, POLL_MS);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      ensureLineEl();
      evaluate();
    });
  } else {
    ensureLineEl();
    evaluate();
  }
})();
