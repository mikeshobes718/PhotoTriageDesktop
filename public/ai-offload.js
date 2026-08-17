(function () {
  const SIDECAR = "http://127.0.0.1:3457/api/ai";
  const PT = (window.PhotoTriageAI = window.PhotoTriageAI || {});
  const TONIGHT = {
    googleCap: 20000,
    album1: "PhotoTriage Women Matches",
    album1Full: true,
    leftoverNeeds: "PhotoTriage Women Matches 2",
    continueTwoPass: true,
    alreadyOnGoogleSkipped: "7350+",
    doNotRemoveFromApple: true,
    doNotStartOffloadAsNewRun: true,
  };

  let syncTimer = 0;
  let mutating = false;
  let suggested = { name: TONIGHT.leftoverNeeds, from: TONIGHT.album1, at: 0, pending: false };
  let explainCache = {};
  let explainPending = {};
  let lastHappen = "";

  function dashless(s) {
    return String(s == null ? "" : s)
      .replace(/[\u2012\u2013\u2014\u2015]/g, ", ")
      .replace(/\s+,/g, ",")
      .replace(/,\s*,+/g, ",")
      .replace(/\s+/g, " ")
      .trim();
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function val(id) {
    const el = document.getElementById(id);
    return el ? String(el.value || "").trim() : "";
  }

  function textOf(id) {
    const el = document.getElementById(id);
    return el ? String(el.textContent || "").trim() : "";
  }

  function shown(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden) return false;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden") return false;
    return el.getClientRects().length > 0;
  }

  function getContext() {
    if (typeof PT.getContext === "function") {
      try { return PT.getContext() || {}; } catch (e) { /* ignore */ }
    }
    return PT.context || {};
  }

  function jobOf(ctx) {
    ctx = ctx || getContext();
    const job = ctx.job && typeof ctx.job === "object" ? ctx.job : null;
    const off = ctx.offload && typeof ctx.offload === "object" ? ctx.offload : null;
    const live = (window.liveUI && window.liveUI.offload && window.liveUI.offload.last) || null;
    return job || off || live || {};
  }

  function appleName() {
    return val("offloadAppleAlbum") || jobOf().appleAlbum || TONIGHT.album1;
  }

  function googleName() {
    return val("offloadGoogleAlbum") || jobOf().googleAlbum || TONIGHT.album1;
  }

  function existingNames() {
    const ctx = getContext();
    const names = [];
    const seen = new Set();
    function add(n) {
      n = String(n || "").trim();
      if (!n) return;
      const key = n.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      names.push(n);
    }
    add(appleName());
    add(googleName());
    add(TONIGHT.album1);
    add(TONIGHT.leftoverNeeds);
    (ctx.albumNames || []).forEach(add);
    try {
      if (Array.isArray(window.knownAlbumNames)) window.knownAlbumNames.forEach(add);
    } catch (e) { /* ignore */ }
    return names;
  }

  function nextAlbumName(current) {
    if (typeof window.suggestNextGoogleAlbum === "function") {
      try { return window.suggestNextGoogleAlbum(current); } catch (e) { /* ignore */ }
    }
    const base = String(current || TONIGHT.album1).trim() || TONIGHT.album1;
    const m = base.match(/^(.*?)(?:\s+(\d+))$/);
    if (m) return m[1].trim() + " " + (Number(m[2]) + 1);
    if (base.toLowerCase() === TONIGHT.album1.toLowerCase()) return TONIGHT.leftoverNeeds;
    return base + " 2";
  }

  function localSuggestedName() {
    const google = googleName();
    if (!google || google.toLowerCase() === TONIGHT.album1.toLowerCase()) return TONIGHT.leftoverNeeds;
    return nextAlbumName(google);
  }

  async function ptAi(path, body) {
    if (typeof PT.ptAi === "function") return PT.ptAi(path, body);
    if (typeof PT.request === "function") return PT.request(path, body);
    const urls = ["/api/ai" + path, SIDECAR + path, "http://localhost:3457/api/ai" + path];
    let lastErr = null;
    for (let i = 0; i < urls.length; i++) {
      try {
        const res = await fetch(urls[i], {
          method: "POST",
          mode: "cors",
          credentials: "omit",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(body || {}),
        });
        const ctype = (res.headers.get("content-type") || "").toLowerCase();
        if (res.status === 404 || (ctype.indexOf("text/html") !== -1 && !res.ok)) {
          lastErr = new Error("Assistant is not on this port yet.");
          continue;
        }
        if (!ctype.includes("json")) {
          lastErr = new Error("Assistant is not on this port yet.");
          continue;
        }
        const data = await res.json().catch(function () { return {}; });
        if (!res.ok) {
          lastErr = new Error(dashless(data.error || data.message || ("Assistant error " + res.status)));
          if (res.status >= 500) continue;
          throw lastErr;
        }
        return data;
      } catch (err) {
        lastErr = err;
        const msg = String((err && err.message) || err || "");
        if (/Failed to fetch|NetworkError|Load failed|not on this port/i.test(msg)) continue;
        if (i < urls.length - 1) continue;
        throw err;
      }
    }
    throw lastErr || new Error("Could not reach the AI helper on this page or on port 3457.");
  }

  function fillGoogleAlbum(name) {
    name = dashless(name);
    if (!name) return false;
    const el = document.getElementById("offloadGoogleAlbum");
    if (!el) return false;
    el.value = name;
    el.dataset.touched = "1";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  function requestContext() {
    const ctx = getContext();
    const live = isLiveOffload(ctx);
    const job = jobOf(ctx);
    const phase = String(ctx.livePhase || job.phase || "");
    const continueLive = !!(live && phase && phase !== "album_full");
    const note = continueLive
      ? ("Continue into album 2 is running. Phase " + phase + ". Leave it running. Waiting on a Google batch is normal. Do not Cancel. Do not Remove from Apple yet. Do not treat album 1 full leftover as the current NOW step.")
      : "Google albums cap at 20,000. Album 1 PhotoTriage Women Matches is full. Continue is two passes into a NEW name. 7350+ already on Google are skipped. Do not Remove from Apple. Do not Start Offload as a new run.";
    return Object.assign({}, ctx, {
      tonight: Object.assign({}, TONIGHT, {
        album1Full: !continueLive,
        continueRunning: continueLive,
      }),
      googleAlbumCap: 20000,
      note: note,
    });
  }

  function namePurpose() {
    return (
      "offload leftover after a full Google album. Apple album: \"" + appleName() +
      "\". Full Google album: \"" + googleName() +
      "\". Google cap is 20,000. Continue two-pass into a NEW Google album name. Prefer \"" +
      localSuggestedName() +
      "\". 7350+ already on Google are skipped. Do not reuse the full album. Do not Remove from Apple. Do not Start Offload as a new run."
    );
  }

  async function resolveSuggestedName(force) {
    const from = googleName();
    const local = localSuggestedName();
    if (!force && suggested.name && suggested.from === from && Date.now() - suggested.at < 60000) {
      return suggested.name;
    }
    if (suggested.pending) return suggested.name || local;
    suggested.pending = true;
    try {
      const data = await ptAi("/name-album", {
        purpose: namePurpose(),
        existingNames: existingNames(),
        context: requestContext(),
      });
      let name = dashless((data && (data.name || (data.alternatives && data.alternatives[0]))) || "");
      if (!name || name.toLowerCase() === from.toLowerCase()) name = local;
      suggested = { name: name, from: from, at: Date.now(), pending: false };
      return name;
    } catch (e) {
      suggested = { name: local, from: from, at: Date.now(), pending: false };
      return local;
    }
  }

  function isContinueBtn(el) {
    if (!el || el.tagName !== "BUTTON") return false;
    if (el.closest("#aiPanelRoot, .pt-ai-drawer, .pt-ai-toggle")) return false;
    if (el.classList.contains("ai-offload-suggest") || el.id === "aiOffloadNameBtn") return false;
    const t = String(el.textContent || "").replace(/\s+/g, " ").trim();
    return (
      t === "Continue remaining on a different Google album" ||
      t === "Continue with a new Google album"
    );
  }

  function continueButtons() {
    return Array.prototype.filter.call(document.querySelectorAll("button"), isContinueBtn);
  }

  function isAlbumFullUi() {
    if (isLiveOffload()) return false;
    if (continueButtons().length) return true;
    const head = textOf("offloadReadyHead");
    const title = textOf("progTitle");
    const hint = textOf("offloadRetryHint");
    const alertEl = document.getElementById("scanAlert");
    const alertText = alertEl ? String(alertEl.textContent || "") : "";
    const ready = document.getElementById("offloadReadyBox");
    if (shown(ready) && /album is full/i.test(head)) return true;
    if (/Google album is full/i.test(title)) return true;
    if (/full \(20,000/i.test(hint) || /Pick a new Google album name/i.test(hint)) return true;
    if (/album is full \(20,000/i.test(alertText)) return true;
    if (document.querySelector(".history-status.album-full")) return true;
    const job = jobOf();
    if (job.albumFull || job.phase === "album_full") return true;
    return false;
  }

  function isLiveOffload(ctx) {
    ctx = ctx || getContext();
    if (document.body.classList.contains("offload-live")) return true;
    try {
      if (typeof window.kindBusy === "function" && window.kindBusy("offload")) return true;
    } catch (e) { /* ignore */ }
    const job = jobOf(ctx);
    const phase = String(ctx.livePhase || job.phase || job.status || "");
    if ((ctx.mode === "offload" || ctx.kind === "offload") && /running|uploading|exporting|waiting|batch|continue/i.test(phase)) {
      return true;
    }
    const live = window.liveUI && window.liveUI.offload;
    return !!(live && (live.scanning || live.evt));
  }

  function officialSubtitleIsGood() {
    const sub = textOf("progSubtitle");
    if (sub.length < 24) return false;
    return /20,000|album is full|Pass \d of 2|Waiting on Google|Exporting from Photos|batchCreate|Filling a Google batch|Work is still in flight|Already on Google|Retry in \d|Stopping this run|Reconnecting to the server|photos that failed|never attempted|in flight|Successful uploads have stopped/i.test(sub);
  }

  function happenText(ctx) {
    ctx = ctx || getContext();
    const job = jobOf(ctx);
    const phase = String(ctx.livePhase || job.phase || "");
    if (ctx.liveLine && dashless(ctx.liveLine).length > 20) return dashless(ctx.liveLine);
    if (phase === "album_full" || job.albumFull) {
      return "This Google album hit 20,000. Leftover needs a new name. Do not Remove from Apple.";
    }
    if (phase === "waiting_google" || job.throttled) {
      return "Waiting on Google. This can sit for a bit. Already on Google stay.";
    }
    if (phase === "waiting_batch") return "Filling a Google batch of 50 before send.";
    if (phase === "batch_create") return "Waiting on Google to accept this batch.";
    if (phase === "exporting") return "Photos.app is exporting originals for upload.";
    if (phase === "continue_failed" || job.continuePass === 1) {
      return "Pass 1 of 2 into the new album. Cap and failed photos first. Already on Google are skipped.";
    }
    if (phase === "continue_rest" || job.continuePass === 2) {
      return "Pass 2 of 2. Photos that were never attempted. Already on Google are skipped.";
    }
    if (phase === "stopping") return "Stopping this run. Already uploaded photos stay on Google.";
    return "Offload is running. Already on Google are skipped. Do not Start Offload as a new run.";
  }

  function ensureStyles() {
    if (document.getElementById("aiOffloadStyles")) return;
    const style = document.createElement("style");
    style.id = "aiOffloadStyles";
    style.textContent = [
      "#aiOffloadCoach,.ai-offload-card{margin:10px 0 12px;padding:12px 14px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--warning-bg);color:var(--text);text-align:left;max-width:560px;width:100%;box-sizing:border-box;}",
      "#aiOffloadCoach .ai-offload-card-title,.ai-offload-card .ai-offload-card-title{font-size:14px;font-weight:600;margin:0 0 6px;color:var(--text);}",
      "#aiOffloadCoach .ai-offload-card-body,.ai-offload-card .ai-offload-card-body{font-size:13px;color:var(--text-muted);line-height:1.45;margin:0;}",
      "#aiOffloadCoach .ai-offload-card-body strong,.ai-offload-card .ai-offload-card-body strong{color:var(--text);font-weight:600;}",
      ".history-card .ai-offload-card{margin:8px 0 0;padding:8px 10px;max-width:none;}",
      ".history-card .ai-offload-card-title{font-size:12px;margin-bottom:4px;}",
      ".history-card .ai-offload-card-body{font-size:12px;}",
      ".ai-offload-suggest{height:40px;padding:0 14px;font-size:13px;width:auto !important;flex:0 0 auto;}",
      "#offloadReadyBox .ai-offload-suggest{width:auto !important;}",
      "#aiOffloadNameBtn.offload-suggest-btn{position:absolute;right:34px;top:50%;transform:translateY(-50%);width:28px;height:28px;padding:0;margin:0;border:none;background:transparent;color:var(--accent);box-shadow:none;border-radius:6px;flex:none;align-self:auto;z-index:2;}",
      "#aiOffloadNameBtn.offload-suggest-btn:hover:not(:disabled){background:var(--accent-glow);border-color:transparent;transform:translateY(-50%);}",
      "#aiOffloadNameStatus.offload-suggest-status{position:absolute;left:0;right:0;top:calc(100% + 4px);margin:0;font-size:11px;color:var(--text-muted);line-height:1.35;pointer-events:none;z-index:2;}",
      "#aiOffloadHappen{display:none;width:100%;max-width:560px;font-size:12px;color:var(--text-muted);line-height:1.45;text-align:center;margin:-2px 0 10px;}",
      "#aiOffloadHappen:not(:empty){display:block;}",
      ".ai-offload-explain{margin:8px 0 0;font-size:12px;line-height:1.45;color:var(--text);}",
      ".ai-offload-explain-summary{color:var(--text-muted);margin:0 0 6px;}",
      ".ai-offload-explain-item{padding:6px 0;border-top:1px solid var(--border);}",
      ".ai-offload-explain-item b{font-weight:600;}",
      ".history-actions .ai-offload-suggest{height:32px;font-size:12px;padding:0 12px;}",
    ].join("");
    document.head.appendChild(style);
  }

  function coachBody(name) {
    const full = googleName() || TONIGHT.album1;
    return (
      esc(full) + " is full (Google cap 20,000). Leftover needs <strong>" + esc(name) +
      "</strong>. Continue is two passes into that new name. 7,350+ already on Google are skipped. Do not Remove from Apple. Do not Start Offload as a new run."
    );
  }

  function coachAnchor() {
    const wrap = document.getElementById("offloadRetryWrap");
    if (wrap && wrap.style.display !== "none" && shown(wrap)) return wrap;
    const ready = document.getElementById("offloadReadyBox");
    if (ready && ready.style.display !== "none" && shown(ready)) {
      return document.getElementById("offloadReadyText") || ready.lastElementChild || ready;
    }
    const alertEl = document.getElementById("scanAlert");
    if (alertEl && shown(alertEl)) return alertEl;
    return document.getElementById("progSubtitle");
  }

  function paintCoachCard(name) {
    let card = document.getElementById("aiOffloadCoach");
    const anchor = coachAnchor();
    if (!anchor) return;
    if (!card) {
      card = document.createElement("div");
      card.id = "aiOffloadCoach";
      card.className = "ai-offload-card";
      card.innerHTML =
        '<div class="ai-offload-card-title">Leftover needs a new Google album</div>' +
        '<p class="ai-offload-card-body"></p>';
    }
    const body = card.querySelector(".ai-offload-card-body");
    if (body) body.innerHTML = coachBody(name);
    card.style.display = "";
    if (card.previousElementSibling !== anchor) {
      anchor.insertAdjacentElement("afterend", card);
    }
  }

  function hideMainCoach() {
    const card = document.getElementById("aiOffloadCoach");
    if (card) card.style.display = "none";
  }

  function paintHistoryCoaches(name) {
    const hosts = Array.prototype.slice.call(document.querySelectorAll(".history-card"));
    const detail = document.getElementById("historyDetail");
    if (detail && detail.style.display !== "none") hosts.push(detail);
    hosts.forEach(function (host) {
      const actions = host.querySelector(".history-actions");
      if (!actions) return;
      const cont = Array.prototype.find.call(actions.querySelectorAll("button"), isContinueBtn);
      if (!cont) return;
      let card = host.querySelector(":scope > .ai-offload-card, .history-main > .ai-offload-card");
      if (!card) {
        card = document.createElement("div");
        card.className = "ai-offload-card";
        card.innerHTML =
          '<div class="ai-offload-card-title">Leftover needs a new Google album</div>' +
          '<p class="ai-offload-card-body"></p>';
        actions.insertAdjacentElement("beforebegin", card);
      }
      const body = card.querySelector(".ai-offload-card-body");
      if (body) body.innerHTML = coachBody(name);
      card.style.display = "";
    });
  }

  function injectSuggestBeside(btn, name) {
    let sib = btn.nextElementSibling;
    while (sib && sib.classList && !sib.classList.contains("ai-offload-suggest") && sib.tagName !== "BUTTON") {
      sib = sib.nextElementSibling;
    }
    let suggest = (btn.parentElement && btn.parentElement.querySelector(":scope > .ai-offload-suggest")) || null;
    if (sib && sib.classList && sib.classList.contains("ai-offload-suggest")) suggest = sib;
    if (!suggest) {
      suggest = document.createElement("button");
      suggest.type = "button";
      suggest.className = "btn btn-ghost ai-offload-suggest";
      suggest.textContent = "Suggested name";
      btn.insertAdjacentElement("afterend", suggest);
    }
    suggest.dataset.name = name;
    suggest.style.display = "";
    suggest.style.setProperty("width", "auto", "important");
    const wrap = btn.closest("#offloadRetryWrap");
    if (wrap) {
      wrap.style.display = "flex";
      wrap.style.flexWrap = "wrap";
      wrap.style.gap = "8px";
      wrap.style.alignItems = "center";
      const hint = document.getElementById("offloadRetryHint");
      if (hint) hint.style.flexBasis = "100%";
      btn.style.setProperty("width", "auto", "important");
      btn.style.flex = "1 1 220px";
    }
  }

  function hideSuggestButtons() {
    document.querySelectorAll(".ai-offload-suggest").forEach(function (el) {
      el.style.display = "none";
    });
    document.querySelectorAll(".ai-offload-card").forEach(function (el) {
      if (el.id === "aiOffloadCoach") return;
      if (!el.closest(".history-card, #historyDetail")) return;
      const host = el.closest(".history-card, #historyDetail");
      const still = host && Array.prototype.some.call(host.querySelectorAll("button"), isContinueBtn);
      if (!still) el.style.display = "none";
    });
  }

  async function syncAlbumFullUi() {
    if (!isAlbumFullUi()) {
      hideMainCoach();
      hideSuggestButtons();
      return;
    }
    const name = await resolveSuggestedName(false);
    mutating = true;
    try {
      paintCoachCard(name);
      paintHistoryCoaches(name);
      continueButtons().forEach(function (btn) { injectSuggestBeside(btn, name); });
    } finally {
      mutating = false;
    }
  }

  function errorKind(msg) {
    const m = String(msg || "");
    if (/ERR_PHOTO_PER_ALBUM_LIMIT|maximum number of photos|album is full|20,000/i.test(m)) return "cap";
    if (/aborted/i.test(m)) return "aborted";
    if (/fetch failed/i.test(m)) return "fetch failed";
    return "";
  }

  function localExplain(errors) {
    const items = (errors || []).map(function (e) {
      const kind = errorKind(e.message) || "other";
      if (kind === "cap") {
        return {
          message: e.message,
          count: e.count,
          kind: kind,
          plain: "Google albums stop at 20,000 photos. This album is full.",
          retryable: true,
          whatToDo: "Put leftover in a new Google album name, then Continue. Do not Start Offload as a new run. Do not Remove from Apple.",
        };
      }
      if (kind === "aborted") {
        return {
          message: e.message,
          count: e.count,
          kind: kind,
          plain: "This run stopped before Google finished those photos.",
          retryable: true,
          whatToDo: "Continue retries them into the new album. Photos already on Google are skipped.",
        };
      }
      if (kind === "fetch failed") {
        return {
          message: e.message,
          count: e.count,
          kind: kind,
          plain: "A call to Google failed on the network.",
          retryable: true,
          whatToDo: "Continue retries those. Already on Google stay skipped.",
        };
      }
      return {
        message: e.message,
        count: e.count,
        kind: kind,
        plain: dashless(e.message),
        retryable: true,
        whatToDo: "Continue leftover into a new Google album name.",
      };
    });
    return {
      summary: "These counts are leftover from the full album run, not a reason to start a new Offload.",
      items: items,
    };
  }

  function parseFailRows(list) {
    return Array.prototype.map.call(list.querySelectorAll(".detail-fail-row"), function (row) {
      const countEl = row.querySelector("span");
      const countText = countEl ? countEl.textContent : "1";
      let message = "";
      if (countEl) {
        const clone = row.cloneNode(true);
        const span = clone.querySelector("span");
        if (span) span.remove();
        message = String(clone.textContent || "").trim();
      } else {
        message = String(row.textContent || "").trim();
      }
      const count = Number(String(countText).replace(/[^\d]/g, "")) || 1;
      return { message: message, count: count };
    }).filter(function (e) { return e.message; });
  }

  function jobErrors() {
    const job = jobOf();
    const raw = job.failureReasons || (job.stats && job.stats.failureReasons) || [];
    if (Array.isArray(raw) && raw.length) {
      return raw.map(function (r) {
        if (typeof r === "string") return { message: r, count: 1 };
        return { message: r.message || String(r), count: r.count || 1 };
      });
    }
    const ctx = getContext();
    if (Array.isArray(ctx.errors) && ctx.errors.length) {
      return ctx.errors.map(function (e) {
        if (e && typeof e === "object") return { message: e.message || String(e), count: e.count || 1 };
        return { message: String(e), count: 1 };
      });
    }
    return [];
  }

  function failLists() {
    const lists = [];
    const ready = document.getElementById("offloadFailReasons");
    if (ready) lists.push(ready);
    document.querySelectorAll("#historyDetail .detail-fail-list, #pageHistory .detail-fail-list").forEach(function (el) {
      if (el.id !== "offloadFailReasons") lists.push(el);
    });
    return lists;
  }

  function renderExplain(host, data) {
    let box = host.nextElementSibling;
    if (!box || !box.classList || !box.classList.contains("ai-offload-explain")) {
      box = document.createElement("div");
      box.className = "ai-offload-explain";
      host.insertAdjacentElement("afterend", box);
    }
    const items = (data.items || []).map(function (it) {
      const kind = it.kind || errorKind(it.message) || "error";
      const count = it.count ? " (" + Number(it.count).toLocaleString() + ")" : "";
      const plain = dashless(it.plain || it.message || "");
      const next = dashless(it.whatToDo || "");
      return (
        '<div class="ai-offload-explain-item"><b>' + esc(kind) + esc(count) +
        ":</b> " + esc(plain) + (next ? " " + esc(next) : "") + "</div>"
      );
    }).join("");
    box.innerHTML =
      '<p class="ai-offload-explain-summary">' + esc(dashless(data.summary || "")) + "</p>" + items;
    box.style.display = "";
  }

  function hideExplain(host) {
    const box = host.nextElementSibling;
    if (box && box.classList && box.classList.contains("ai-offload-explain")) box.style.display = "none";
  }

  async function syncErrorExplain() {
    const lists = failLists();
    for (let i = 0; i < lists.length; i++) {
      const list = lists[i];
      const visible = shown(list) || (list.id === "offloadFailReasons" && list.style.display !== "none" && list.innerHTML);
      let errors = parseFailRows(list);
      if (!errors.length && list.id === "offloadFailReasons") errors = jobErrors();
      const interesting = errors.filter(function (e) { return !!errorKind(e.message); });
      if (!visible || !interesting.length) {
        hideExplain(list);
        continue;
      }
      const key = interesting.map(function (e) { return e.message + ":" + e.count; }).join("|");
      if (explainCache[key]) {
        renderExplain(list, explainCache[key]);
        continue;
      }
      renderExplain(list, localExplain(interesting));
      if (explainPending[key]) continue;
      explainPending[key] = true;
      try {
        const data = await ptAi("/explain-errors", {
          errors: interesting,
          context: requestContext(),
        });
        const merged = {
          summary: dashless((data && data.summary) || localExplain(interesting).summary),
          items: (data && Array.isArray(data.items) && data.items.length ? data.items : localExplain(interesting).items).map(function (it, idx) {
            const src = interesting[idx] || {};
            return {
              message: it.message || src.message,
              count: it.count || src.count,
              kind: errorKind(it.message || src.message),
              plain: dashless(it.plain || it.message || ""),
              whatToDo: dashless(it.whatToDo || ""),
            };
          }),
        };
        explainCache[key] = merged;
        renderExplain(list, merged);
      } catch (e) {
        explainCache[key] = localExplain(interesting);
      } finally {
        explainPending[key] = false;
      }
    }
  }

  function updateHappen(ctx) {
    ctx = ctx || getContext();
    let line = document.getElementById("aiOffloadHappen");
    const after = document.getElementById("aiLiveLine") || document.getElementById("progSubtitle");
    if (!line && after) {
      line = document.createElement("div");
      line.id = "aiOffloadHappen";
      line.setAttribute("aria-live", "polite");
      after.insertAdjacentElement("afterend", line);
    }
    if (!line) return;
    const liveLine = document.getElementById("aiLiveLine");
    const coachHasLine = !!(liveLine && dashless(liveLine.textContent).length);
    if (!isLiveOffload(ctx) || officialSubtitleIsGood() || coachHasLine) {
      if (lastHappen) {
        line.textContent = "";
        line.style.display = "none";
        lastHappen = "";
      }
      return;
    }
    const text = happenText(ctx);
    if (!text || text === lastHappen) {
      if (text) line.style.display = "";
      return;
    }
    lastHappen = text;
    line.textContent = text;
    line.style.display = "";
  }

  function injectNameHelper() {
    const input = document.getElementById("offloadGoogleAlbum");
    if (!input) return;
    const combo = input.closest(".combo") || document.getElementById("offloadGoogleAlbumWrap");
    const field = input.closest(".field") || document.getElementById("offloadGoogleField") || (combo && combo.parentElement);
    if (!field) return;
    if (combo) combo.classList.add("combo-with-suggest");
    const group = (combo && combo.querySelector(".input-group")) || field;
    let btn = document.getElementById("aiOffloadNameBtn");
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.id = "aiOffloadNameBtn";
      btn.className = "btn btn-ghost offload-suggest-btn";
      btn.title = "Suggest Google album name";
      btn.setAttribute("aria-label", "Suggest Google album name");
      btn.innerHTML = '<i class="ri-sparkling-2-line"></i>';
      const chevron = group.querySelector(".combo-chevron");
      if (chevron) group.insertBefore(btn, chevron);
      else group.appendChild(btn);
    } else {
      btn.classList.add("offload-suggest-btn");
      if (!btn.title) btn.title = "Suggest Google album name";
      if (!btn.getAttribute("aria-label")) btn.setAttribute("aria-label", "Suggest Google album name");
    }
    if (!btn.dataset.boundSuggest) {
      btn.dataset.boundSuggest = "1";
      btn.addEventListener("mousedown", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
      });
      btn.addEventListener("click", onSuggestAlbumName);
    }
    let status = document.getElementById("aiOffloadNameStatus");
    if (!status) {
      status = document.createElement("div");
      status.id = "aiOffloadNameStatus";
      status.className = "offload-suggest-status";
      status.setAttribute("aria-live", "polite");
      field.appendChild(status);
    } else {
      status.classList.add("offload-suggest-status");
    }
  }

  async function onSuggestAlbumName(ev) {
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    const btn = document.getElementById("aiOffloadNameBtn");
    const status = document.getElementById("aiOffloadNameStatus");
    if (btn) {
      btn.disabled = true;
      btn.dataset.idleHtml = btn.dataset.idleHtml || btn.innerHTML;
      btn.title = "Working";
      btn.innerHTML = '<span class="spinner" style="width:12px;height:12px;border-width:2px;"></span>';
    }
    if (status) status.textContent = "";
    try {
      const name = await resolveSuggestedName(true);
      const filled = fillGoogleAlbum(name);
      if (status) {
        status.textContent = filled
          ? ("Filled " + name + ". Continue when you are ready. This does not start Offload.")
          : ("Suggested " + name + ". Google album box was not found.");
      }
    } catch (e) {
      const name = localSuggestedName();
      fillGoogleAlbum(name);
      if (status) status.textContent = "Used " + name + ". Assistant was offline.";
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.title = "Suggest Google album name";
        btn.innerHTML = btn.dataset.idleHtml || '<i class="ri-sparkling-2-line"></i>';
      }
    }
  }

  function onSuggestClick(ev) {
    const btn = ev.target.closest && ev.target.closest(".ai-offload-suggest");
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    const name = btn.dataset.name || suggested.name || localSuggestedName();
    const filled = fillGoogleAlbum(name);
    const status = document.getElementById("aiOffloadNameStatus");
    if (status) {
      status.textContent = filled
        ? ("Filled " + name + ". Continue when you are ready. This does not start Offload.")
        : ("Suggested " + name + ".");
    }
  }

  function sync() {
    if (mutating) return;
    ensureStyles();
    injectNameHelper();
    updateHappen(getContext());
    syncAlbumFullUi().catch(function () {});
    syncErrorExplain().catch(function () {});
  }

  function scheduleSync() {
    if (syncTimer) return;
    syncTimer = setTimeout(function () {
      syncTimer = 0;
      sync();
    }, 180);
  }

  function onContext(ev) {
    const ctx = (ev && ev.detail) || getContext();
    updateHappen(ctx);
    scheduleSync();
  }

  function mount() {
    ensureStyles();
    injectNameHelper();
    document.addEventListener("pt-ai-context", onContext);
    document.addEventListener("click", onSuggestClick, true);
    const obs = new MutationObserver(function () {
      if (mutating) return;
      scheduleSync();
    });
    obs.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class", "hidden"],
    });
    setInterval(function () {
      updateHappen(getContext());
    }, 4000);
    sync();
  }

  PT.mountOffload = mount;
  PT.suggestGoogleAlbumName = function () { return onSuggestAlbumName(); };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();
