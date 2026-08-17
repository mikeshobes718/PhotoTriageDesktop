(function () {
  const SIDECAR = "http://127.0.0.1:3457/api/ai";
  const CHIPS = [
    { id: "aiRulesChip-screenshots", label: "screenshots" },
    { id: "aiRulesChip-receipts", label: "receipts" },
    { id: "aiRulesChip-documents", label: "documents" },
    { id: "aiRulesChip-blurry", label: "blurry" },
    { id: "aiRulesChip-chats", label: "screenshots of chats" },
  ];

  const PT = (window.PhotoTriageAI = window.PhotoTriageAI || {});

  function findRulesBox() {
    const byId = document.getElementById("rules");
    if (byId && byId.tagName && (byId.tagName === "INPUT" || byId.tagName === "TEXTAREA")) return byId;
    const field = document.getElementById("rulesField");
    if (field) {
      const inp = field.querySelector("input, textarea");
      if (inp && inp.id !== "setRules") return inp;
    }
    return null;
  }

  function isShown(el) {
    if (!el || !el.isConnected) return false;
    return el.getClientRects().length > 0;
  }

  function rulesFormVisible() {
    const field = document.getElementById("rulesField");
    const box = findRulesBox();
    if (!field || !box) return false;
    return isShown(field) && isShown(box);
  }

  function getContext() {
    if (PT.getContext) {
      try { return PT.getContext() || {}; } catch (e) { /* ignore */ }
    }
    return PT.context || {};
  }

  function getAllResults() {
    try {
      if (typeof allResults !== "undefined" && Array.isArray(allResults)) return allResults;
    } catch (e) { /* ignore */ }
    return [];
  }

  function getSelected() {
    try {
      if (typeof selected !== "undefined" && selected && typeof selected.has === "function") return selected;
    } catch (e) { /* ignore */ }
    return new Set();
  }

  function currentMode() {
    const ctx = getContext();
    if (ctx.mode) return ctx.mode;
    try {
      if (typeof activeMode !== "undefined") return activeMode;
    } catch (e) { /* ignore */ }
    if (document.body.classList.contains("mode-offload")) return "offload";
    if (document.body.classList.contains("mode-page")) {
      return document.getElementById("pageHistory") && document.getElementById("pageHistory").style.display !== "none"
        ? "history" : "settings";
    }
    const activeBtn = document.querySelector("#modeToggle button.active");
    return (activeBtn && activeBtn.getAttribute("data-mode")) || "rules";
  }

  function currentRulesText() {
    const box = findRulesBox();
    if (box) return String(box.value || "");
    const ctx = getContext();
    return ctx.rulesText || "";
  }

  function setRulesValue(text) {
    const box = findRulesBox();
    if (!box) return;
    box.value = text;
    box.dataset.touched = "1";
    box.dispatchEvent(new Event("input", { bubbles: true }));
    box.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function ptAi(path, body) {
    if (typeof PT.request === "function") return PT.request(path, body);
    if (typeof PT.ptAi === "function") return PT.ptAi(path, body);
    const urls = ["/api/ai" + path, SIDECAR + path];
    let lastErr = null;
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body || {}),
        });
        if (res.status === 404) {
          lastErr = new Error("Assistant is not on this port yet.");
          continue;
        }
        const data = await res.json().catch(function () { return {}; });
        if (!res.ok) {
          lastErr = new Error(data.error || data.message || ("Assistant error " + res.status));
          if (res.status >= 500) continue;
          throw lastErr;
        }
        return data;
      } catch (err) {
        lastErr = err;
        const msg = String((err && err.message) || err || "");
        if (/Failed to fetch|NetworkError|Load failed|not on this port/i.test(msg)) continue;
        if (i === 0) continue;
        throw err;
      }
    }
    throw lastErr || new Error("Assistant is not running yet. Keep using the app.");
  }

  function ensureStyles() {
    if (document.getElementById("aiRulesStyles")) return;
    const style = document.createElement("style");
    style.id = "aiRulesStyles";
    style.textContent = [
      "#aiRulesAssist{display:flex;flex-direction:column;gap:8px;width:100%;margin-top:2px;}",
      "#aiRulesAssist[hidden],#aiRulesWhyBar[hidden],#aiRulesWhyLb[hidden]{display:none !important;}",
      "#aiRulesRow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;width:100%;}",
      "#aiRulesPromptWrap{position:relative;flex:1 1 240px;min-width:180px;}",
      "#aiRulesPromptWrap > i{position:absolute;left:12px;top:50%;transform:translateY(-50%);color:var(--text-muted);font-size:15px;pointer-events:none;}",
      "#aiRulesPrompt{width:100%;height:36px;padding:8px 12px 8px 34px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-sm);color:var(--text);font-size:13px;font-family:inherit;}",
      "#aiRulesPrompt:focus{border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-glow);outline:none;}",
      "#aiRulesWriteBtn,#aiRulesImproveBtn,#aiRulesWhyBtn,#aiRulesWhyLbBtn{height:36px;padding:0 12px;font-size:12px;flex-shrink:0;}",
      "#aiRulesChips{display:flex;gap:6px;flex-wrap:wrap;align-items:center;}",
      "#aiRulesChips .ai-rules-chip{height:28px;padding:0 10px;border-radius:99px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:11px;font-weight:600;font-family:inherit;cursor:pointer;}",
      "#aiRulesChips .ai-rules-chip:hover{border-color:var(--accent);background:var(--accent-glow);color:var(--accent);}",
      "#aiRulesStatus,#aiRulesWhyOut,#aiRulesWhyLbOut{font-size:12px;color:var(--text-muted);line-height:1.45;min-height:0;}",
      "#aiRulesStatus.is-error,#aiRulesWhyOut.is-error,#aiRulesWhyLbOut.is-error{color:var(--danger);}",
      "#aiRulesWhyBar{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap;max-width:min(520px,46vw);padding:8px 0 8px 12px;}",
      "#aiRulesWhyOut{flex:1 1 160px;padding-top:8px;}",
      "#aiRulesWhyLb{display:flex;flex-direction:column;gap:8px;margin-top:8px;}",
      "#aiRulesWhyLbOut{white-space:pre-wrap;}",
    ].join("");
    document.head.appendChild(style);
  }

  function setStatus(el, text, isError) {
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("is-error", !!isError);
  }

  function setBusy(btn, busy, idleHtml) {
    if (!btn) return;
    btn.disabled = !!busy;
    if (busy) {
      btn.dataset.idleHtml = btn.dataset.idleHtml || idleHtml || btn.innerHTML;
      btn.innerHTML = '<span class="spinner" style="width:12px;height:12px;border-width:2px;"></span> Working';
    } else {
      btn.innerHTML = btn.dataset.idleHtml || idleHtml || btn.innerHTML;
    }
  }

  function insertChip(phrase) {
    const box = findRulesBox();
    if (!box || !rulesFormVisible()) return;
    const cur = String(box.value || "").trim();
    const needle = phrase.toLowerCase();
    if (cur.toLowerCase().split(/\s*,\s*/).indexOf(needle) !== -1) {
      setStatus(document.getElementById("aiRulesStatus"), "Already in the rules box.");
      return;
    }
    setRulesValue(cur ? cur + ", " + phrase : phrase);
    setStatus(document.getElementById("aiRulesStatus"), "Added to the rules box. Scan when you are ready. Nothing starts on its own.");
  }

  async function writeRules(fromImprove) {
    if (!rulesFormVisible()) return;
    const promptEl = document.getElementById("aiRulesPrompt");
    const status = document.getElementById("aiRulesStatus");
    const writeBtn = document.getElementById("aiRulesWriteBtn");
    const improveBtn = document.getElementById("aiRulesImproveBtn");
    const current = currentRulesText().trim();
    const helper = promptEl ? String(promptEl.value || "").trim() : "";
    const prompt = fromImprove
      ? "Improve these rules so they are clearer and more specific for matching photos. Keep the same intent."
      : helper;
    if (!fromImprove && !prompt) {
      setStatus(status, "Type what you want to find, then click Write in plain English.");
      if (promptEl) promptEl.focus();
      return;
    }
    if (fromImprove && !current) {
      setStatus(status, "Add some rules first, or type them in plain English above.");
      return;
    }
    const btn = fromImprove ? improveBtn : writeBtn;
    setBusy(btn, true);
    setStatus(status, fromImprove ? "Improving your rules." : "Turning that into rules.");
    try {
      const data = await ptAi("/suggest-rules", {
        prompt: prompt || current,
        currentRules: current,
      });
      const next = data && data.rules != null ? String(data.rules).trim() : "";
      if (!next) throw new Error("No rules came back. Try a shorter description.");
      setRulesValue(next);
      const extra = data.explanation ? String(data.explanation).trim() : "";
      setStatus(status, extra || "Rules updated. Scan when you are ready. Nothing starts on its own.");
    } catch (err) {
      setStatus(status, (err && err.message) || "Could not reach the assistant. Keep using the app.", true);
    } finally {
      setBusy(btn, false);
    }
  }

  function verdictFields(r) {
    if (!r) return null;
    return {
      route: r.route || "",
      confidence: r.confidence,
      primaryLabel: r.primaryLabel || "",
      shortReason: r.shortReason || "",
      match: r.match,
      fileName: r.fileName || "",
      reusedFromDuplicate: r.reusedFromDuplicate || null,
      reusedFrom: r.reusedFrom || null,
      cached: r.type === "cached" || !!r.cached,
    };
  }

  function resultFromLightbox() {
    const modal = document.getElementById("lightboxModal");
    if (!modal || !modal.classList.contains("visible")) return null;
    const title = ((document.getElementById("lbTitle") || {}).textContent || "").trim();
    const reason = ((document.getElementById("lbReason") || {}).textContent || "").trim();
    const route = ((document.getElementById("lbBadge") || {}).textContent || "").trim().toLowerCase();
    const results = getAllResults();
    return results.find(function (r) {
      const label = r.primaryLabel || r.fileName || "";
      const sameLabel = label === title;
      const sameReason = !reason || (r.shortReason || "") === reason;
      const sameRoute = !route || String(r.route || "").toLowerCase() === route;
      return sameLabel && sameReason && sameRoute;
    }) || results.find(function (r) {
      return (r.primaryLabel || r.fileName || "") === title;
    }) || null;
  }

  function pickExplainTarget() {
    const lb = resultFromLightbox();
    if (lb) return { result: lb, source: "lightbox", extra: 1 };
    const results = getAllResults();
    const sel = getSelected();
    if (sel && sel.size) {
      const id = Array.from(sel)[0];
      const r = results.find(function (x) { return (x.uuid || x.id) === id; });
      if (r) return { result: r, source: "selected", extra: sel.size };
    }
    const matches = results.filter(function (r) { return r.route === "match"; });
    if (matches.length) return { result: matches[0], source: "match-list", extra: matches.length };
    return null;
  }

  function canExplain() {
    const mode = currentMode();
    if (mode !== "rules" && mode !== "duplicates") return false;
    return !!pickExplainTarget();
  }

  async function explainMatch(outEl, btn) {
    const target = pickExplainTarget();
    if (!target) {
      setStatus(outEl, "Select a photo, or wait until a match list is on screen.");
      return;
    }
    const verdict = verdictFields(target.result);
    const rulesText = currentRulesText().trim();
    const ctx = getContext();
    const who = target.source === "match-list"
      ? "This is the first photo in the match list (" + target.extra + " matches)."
      : target.source === "selected" && target.extra > 1
        ? "The user selected " + target.extra + " photos. Explain the first one."
        : "Explain this selected photo.";
    setBusy(btn, true, btn.dataset.idleHtml);
    setStatus(outEl, "Reading the verdict.");
    try {
      const data = await ptAi("/chat", {
        messages: [{
          role: "user",
          content: [
            "Why did this photo match, or why was it classified this way?",
            "Use only the verdict fields. Do not ask for the image.",
            who,
            "Rules: " + (rulesText || "(none on screen)"),
            "Verdict: " + JSON.stringify(verdict),
          ].join(" "),
        }],
        context: {
          mode: currentMode(),
          kind: currentMode(),
          rulesText: rulesText,
          verdict: verdict,
          selectedCount: getSelected().size,
          matchCount: getAllResults().filter(function (r) { return r.route === "match"; }).length,
          albumNames: ctx.albumNames,
        },
      });
      const text = data && data.text ? String(data.text).trim() : "";
      if (!text) throw new Error("No explanation came back.");
      setStatus(outEl, text);
    } catch (err) {
      setStatus(outEl, (err && err.message) || "Could not reach the assistant. Keep using the app.", true);
    } finally {
      setBusy(btn, false);
    }
  }

  function mountAssist() {
    if (document.getElementById("aiRulesAssist")) return;
    const hint = document.getElementById("rulesHintRow");
    const field = document.getElementById("rulesField");
    const inner = document.querySelector(".controls-inner");
    const wrap = document.createElement("div");
    wrap.id = "aiRulesAssist";
    wrap.hidden = true;

    const row = document.createElement("div");
    row.id = "aiRulesRow";

    const promptWrap = document.createElement("div");
    promptWrap.id = "aiRulesPromptWrap";
    promptWrap.innerHTML = '<i class="ri-chat-1-line"></i>';
    const prompt = document.createElement("input");
    prompt.type = "text";
    prompt.id = "aiRulesPrompt";
    prompt.placeholder = "e.g. keep chat screenshots and receipts, skip selfies";
    prompt.setAttribute("autocomplete", "off");
    promptWrap.appendChild(prompt);

    const writeBtn = document.createElement("button");
    writeBtn.type = "button";
    writeBtn.id = "aiRulesWriteBtn";
    writeBtn.className = "btn btn-ghost";
    writeBtn.innerHTML = '<i class="ri-quill-pen-line"></i> Write in plain English';
    writeBtn.dataset.idleHtml = writeBtn.innerHTML;

    const improveBtn = document.createElement("button");
    improveBtn.type = "button";
    improveBtn.id = "aiRulesImproveBtn";
    improveBtn.className = "btn btn-ghost";
    improveBtn.innerHTML = '<i class="ri-magic-line"></i> Improve these rules';
    improveBtn.dataset.idleHtml = improveBtn.innerHTML;

    row.appendChild(promptWrap);
    row.appendChild(writeBtn);
    row.appendChild(improveBtn);

    const chips = document.createElement("div");
    chips.id = "aiRulesChips";
    CHIPS.forEach(function (c) {
      const b = document.createElement("button");
      b.type = "button";
      b.id = c.id;
      b.className = "ai-rules-chip";
      b.textContent = c.label;
      b.addEventListener("click", function () { insertChip(c.label); });
      chips.appendChild(b);
    });

    const status = document.createElement("div");
    status.id = "aiRulesStatus";

    wrap.appendChild(row);
    wrap.appendChild(chips);
    wrap.appendChild(status);

    if (hint && hint.parentNode) hint.insertAdjacentElement("afterend", wrap);
    else if (field && field.parentNode) field.parentNode.appendChild(wrap);
    else if (inner) inner.appendChild(wrap);
    else return;

    writeBtn.addEventListener("click", function () { writeRules(false); });
    improveBtn.addEventListener("click", function () { writeRules(true); });
    prompt.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        writeRules(false);
      }
    });
  }

  function mountWhyBar() {
    if (document.getElementById("aiRulesWhyBar")) return;
    const tabs = document.querySelector(".tabs-container");
    const bar = document.createElement("div");
    bar.id = "aiRulesWhyBar";
    bar.hidden = true;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "aiRulesWhyBtn";
    btn.className = "btn btn-ghost";
    btn.innerHTML = '<i class="ri-question-line"></i> Why did this match?';
    btn.dataset.idleHtml = btn.innerHTML;
    const out = document.createElement("div");
    out.id = "aiRulesWhyOut";
    bar.appendChild(btn);
    bar.appendChild(out);
    if (tabs) tabs.appendChild(bar);
    else {
      const grid = document.getElementById("grid");
      if (grid && grid.parentNode) grid.parentNode.insertBefore(bar, grid);
    }
    btn.addEventListener("click", function () {
      explainMatch(document.getElementById("aiRulesWhyOut"), btn);
    });
  }

  function mountWhyLightbox() {
    if (document.getElementById("aiRulesWhyLb")) return;
    const sidebar = document.querySelector(".lightbox-sidebar");
    if (!sidebar) return;
    const box = document.createElement("div");
    box.id = "aiRulesWhyLb";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "aiRulesWhyLbBtn";
    btn.className = "btn btn-ghost";
    btn.innerHTML = '<i class="ri-question-line"></i> Why did this match?';
    btn.dataset.idleHtml = btn.innerHTML;
    const out = document.createElement("div");
    out.id = "aiRulesWhyLbOut";
    box.appendChild(btn);
    box.appendChild(out);
    const reason = document.getElementById("lbReason");
    if (reason && reason.parentNode) reason.parentNode.insertAdjacentElement("afterend", box);
    else sidebar.appendChild(box);
    btn.addEventListener("click", function () {
      explainMatch(out, btn);
    });
  }

  function syncUi() {
    if (syncUi.busy) return;
    syncUi.busy = true;
    try {
      ensureStyles();
      const visible = rulesFormVisible();
      if (visible) mountAssist();
      mountWhyBar();
      mountWhyLightbox();

      const assist = document.getElementById("aiRulesAssist");
      if (assist) assist.hidden = !visible;

      const why = document.getElementById("aiRulesWhyBar");
      if (why) {
        const showWhy = canExplain();
        why.hidden = !showWhy;
        if (!showWhy) setStatus(document.getElementById("aiRulesWhyOut"), "");
      }

      const lb = document.getElementById("aiRulesWhyLb");
      const modal = document.getElementById("lightboxModal");
      if (lb) {
        const open = !!(modal && modal.classList.contains("visible") && resultFromLightbox());
        lb.hidden = !open;
      }
    } finally {
      syncUi.busy = false;
    }
  }

  function bindObservers() {
    if (bindObservers.bound) return;
    bindObservers.bound = true;
    let timer = 0;
    const kick = function () {
      clearTimeout(timer);
      timer = setTimeout(syncUi, 40);
    };
    const attrObs = new MutationObserver(kick);
    const appearObs = new MutationObserver(function () {
      watchTargets();
      kick();
    });
    function watchTargets() {
      ["rulesField", "rulesHintRow", "grid", "lightboxModal", "actionBar"].forEach(function (id) {
        const el = document.getElementById(id);
        if (el && !el.dataset.aiRulesWatched) {
          el.dataset.aiRulesWatched = "1";
          attrObs.observe(el, { attributes: true, attributeFilter: ["style", "class", "hidden"] });
        }
      });
    }
    attrObs.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    appearObs.observe(document.body, { childList: true, subtree: true });
    watchTargets();
    document.addEventListener("pt-ai-context", kick);
    document.addEventListener("click", function (e) {
      const t = e.target;
      if (!t || !t.closest) return;
      if (t.closest(".card") || t.closest("#modeToggle") || t.closest("#lightboxModal") || t.closest(".expand-btn")) kick();
    });
  }

  function start() {
    bindObservers();
    syncUi();
  }

  PT.findRulesBox = findRulesBox;
  PT.mountRulesAssist = start;
  PT.syncRulesAssist = syncUi;

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
