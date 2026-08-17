(function () {
  'use strict';

  var PT = (window.PhotoTriageAI = window.PhotoTriageAI || {});
  var rootEl = null;
  var drawerEl = null;
  var toggleEl = null;
  var coachEl = null;
  var threadEl = null;
  var chipsEl = null;
  var offlineEl = null;
  var inputEl = null;
  var sendBtn = null;
  var mounted = false;
  var open = false;
  var aiUp = false;
  var busy = false;
  var messages = [];
  var coachTimer = null;
  var lastCoachKey = '';
  var lastMode = '';
  var preferredBase = '';
  var skipSameOrigin = false;
  var lastOfflineReason = '';
  var dockObs = null;
  var snapEl = null;
  var lastSnapAt = 0;
  var lastSnapUrl = '';
  var snapInFlight = null;
  var h2cPromise = null;
  var SNAP_MS = 15000;
  var SNAP_MAX_EDGE = 1280;
  var SNAP_QUALITY = 0.55;
  var SNAP_MAX_CHARS = 700000;
  var CHAT_STORE_KEY = 'pt-ai-chat-v1';
  var CHAT_STORE_MAX_MSGS = 80;
  var CHAT_STORE_MAX_BYTES = 200 * 1024;
  var SYSTEM_HINT = 'Ask anything. Short answers. Next click first when it is about this screen.';

  var CHIPS = {
    rules: [
      'What should I do?',
      'Improve my rules',
      'Name a Photos album',
      'Why is this a match?'
    ],
    duplicates: [
      'What should I do?',
      'Which copy should I keep?',
      'How does this scan work?',
      'Name an album for extras'
    ],
    offload: [
      'What should I do?',
      'When can I remove from Apple?',
      'Google album hit 20,000',
      'Continue leftover to a new album'
    ],
    history: [
      'What should I do?',
      'Summarize this job',
      'What went wrong?',
      'Is leftover still on Apple?'
    ],
    settings: [
      'What should I do?',
      'Same key as classify?',
      'What does cache clear do?',
      'Which model is for scanning?'
    ]
  };

  function cleanCopy(s) {
    return String(s == null ? '' : s)
      .replace(/\u2014/g, '. ')
      .replace(/\u2013/g, ', ')
      .replace(/[ \t]+\./g, '.')
      .replace(/,\s*,/g, ',')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function offlineCopy() {
    return 'The assistant starts when the AI service is up. Keep using the app.';
  }

  function networkCopy() {
    return 'Could not reach the AI helper on this Mac (this page, then port 3457). Offload is fine. Refresh and ask again.';
  }

  function modelCopy(msg) {
    var t = cleanCopy(msg || '');
    if (!t) return 'The model hit an error. Offload is still running. Ask again in a moment.';
    return t;
  }

  function aiErr(kind, message) {
    var e = new Error(message);
    e.kind = kind;
    return e;
  }

  function readContext() {
    var api = window.PhotoTriageAI || {};
    if (typeof api.getContext === 'function') {
      try {
        var ctx = api.getContext();
        if (ctx && typeof ctx === 'object') return ctx;
      } catch (e) {}
    }
    if (api.context && typeof api.context === 'object') return api.context;
    return {};
  }

  function currentMode() {
    var ctx = readContext();
    var m = String(ctx.mode || ctx.kind || '').toLowerCase();
    if (m === 'classify') m = 'rules';
    if (['rules', 'duplicates', 'offload', 'history', 'settings'].indexOf(m) !== -1) return m;
    var active = document.querySelector('.header-nav-btn.active[data-mode], [data-mode].active');
    if (active) {
      var dm = String(active.getAttribute('data-mode') || '').toLowerCase();
      if (['rules', 'duplicates', 'offload', 'history', 'settings'].indexOf(dm) !== -1) return dm;
    }
    if (document.body && document.body.classList.contains('mode-offload')) return 'offload';
    return 'rules';
  }

  function jobOf(ctx) {
    ctx = ctx || readContext();
    if (ctx.job && typeof ctx.job === 'object') return ctx.job;
    if (ctx.offload && typeof ctx.offload === 'object') return ctx.offload;
    return {};
  }

  function inferLivePhase(ctx) {
    ctx = ctx || readContext();
    var job = jobOf(ctx);
    var phase = String(ctx.livePhase || job.phase || '').trim();
    var blob = '';
    try {
      blob = [
        (document.getElementById('progTitle') || {}).textContent,
        (document.getElementById('progSubtitle') || {}).textContent,
        (document.getElementById('progLiveText') || {}).textContent
      ].join(' ').toLowerCase();
    } catch (e) {}
    if (!phase) {
      if (/batchcreate|waiting on a google batch/.test(blob)) phase = 'batch_create';
      else if (/filling a (google )?batch/.test(blob)) phase = 'waiting_batch';
      else if (/waiting on google/.test(blob)) phase = 'waiting_google';
      else if (/continuing into|pass 1 of 2|pass 2 of 2/.test(blob)) phase = 'continue_failed';
      else if (/exporting from photos/.test(blob)) phase = 'exporting';
    }
    var status = String(job.status || '').toLowerCase();
    var live = job.live === true || status === 'running' || status === 'live'
      || /^(uploading|waiting_batch|batch_create|waiting_google|exporting|continue_failed|continue_rest|retrying_failed)$/i.test(phase)
      || (document.body && document.body.classList.contains('offload-live'))
      || Number(job.inFlight) > 0;
    if (live && phase !== 'album_full') return { live: true, phase: phase || 'uploading', job: job };
    if ((job.albumFull || phase === 'album_full') && !live) return { live: false, phase: 'album_full', job: job };
    return { live: live, phase: phase, job: job };
  }

  function liveOffloadCoach() {
    var info = inferLivePhase();
    if (!info.live) return null;
    var n = Number(info.job.batchSize || info.job.albumBatchSize || 50) || 50;
    if (!/waiting_batch|batch_create|waiting_google|uploading|continue_|retrying|exporting/i.test(info.phase) && !(Number(info.job.inFlight) > 0)) {
      return null;
    }
    return {
      title: 'Leave this run',
      body: 'Leave this run. Waiting on a Google batch of ' + n + '. Do not Cancel. Do not Remove from Apple yet.',
      steps: [
        'Leave Offload running.',
        'Waiting on a Google batch of ' + n + '.',
        'Do not press Cancel.',
        'Do not Remove from Apple yet.'
      ]
    };
  }

  function localCoach(mode) {
    if (mode === 'offload') {
      var live = liveOffloadCoach();
      if (live) return live;
    }
    var map = {
      rules: {
        title: 'Rules scan',
        body: 'Tell PhotoTriage what to find, then start a scan. Matches can go into a Photos album.',
        steps: [
          'Write or improve your rules.',
          'Pick a vision model.',
          'Press Start Scan and wait for matches.',
          'Add matches to an album when the results look right.'
        ]
      },
      duplicates: {
        title: 'Duplicates',
        body: 'This scan is local. It keeps the latest version in an edit chain and sends earlier copies to an album.',
        steps: [
          'Confirm the album for extras.',
          'Start the duplicates scan.',
          'Check a group if a keep choice looks off.',
          'Leave the latest version in the library.'
        ]
      },
      offload: {
        title: 'Offload to Google',
        body: 'Copy the Apple album to Google first. Do not Remove from Apple until leftover is on Google. Google albums cap at 20,000. If album 1 is full, continue into a new Google album name.',
        steps: [
          'Confirm the Apple album and Google album names.',
          'If Google hit 20,000, use a new album name for leftover.',
          'Let the upload finish. Already on Google are skipped.',
          'Only then consider Remove from Apple, after leftover is on Google.'
        ]
      },
      history: {
        title: 'History',
        body: 'Open a job to see what finished, what failed, and whether leftover is still on Apple.',
        steps: [
          'Open the job you care about.',
          'Read the counts before you press Continue.',
          'Album full means leftover needs a new Google album.',
          'Do not Remove from Apple until leftover is on Google.'
        ]
      },
      settings: {
        title: 'Settings',
        body: 'Triage help uses the same OpenRouter key as classify. No second key.',
        steps: [
          'Keep album names you already use.',
          'Cache clear only forgets AI answers. It does not delete photos.',
          'Classify models stay on the scan form.',
          'Come back here if a screen feels stuck.'
        ]
      }
    };
    return map[mode] || map.rules;
  }

  function normQ(s) {
    return String(s || '')
      .toLowerCase()
      .replace(/[?!.,]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function stampClock(ctx) {
    var d = new Date();
    var out = {};
    if (ctx && typeof ctx === 'object') {
      Object.keys(ctx).forEach(function (k) { out[k] = ctx[k]; });
    }
    out.now = d.toISOString();
    out.today = d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    return out;
  }

  function isScreenQuestion(text) {
    var q = normQ(text);
    if (!q) return false;
    if (/\bcan you see\b/.test(q)) return true;
    if (/\bwhat do you see\b/.test(q)) return true;
    if (/\blook at (?:my |the )?(?:screen|page|ui)\b/.test(q)) return true;
    if (/\bsee (?:my |the )?(?:screen|page)\b/.test(q)) return true;
    if (/\bscreenshot\b/.test(q)) return true;
    if (/\bwhat(?:'?s| is) on (?:my |the )?screen\b/.test(q)) return true;
    return false;
  }

  function setSnapStatus(on) {
    if (!snapEl) return;
    if (on) {
      snapEl.textContent = 'Includes a snapshot of this page';
      snapEl.classList.add('is-on');
    } else {
      snapEl.textContent = '';
      snapEl.classList.remove('is-on');
    }
  }

  function loadHtml2Canvas() {
    if (window.html2canvas) return Promise.resolve(window.html2canvas);
    if (h2cPromise) return h2cPromise;
    h2cPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = '/html2canvas.min.js';
      s.async = true;
      s.onload = function () {
        if (window.html2canvas) resolve(window.html2canvas);
        else {
          h2cPromise = null;
          reject(new Error('html2canvas missing'));
        }
      };
      s.onerror = function () {
        h2cPromise = null;
        reject(new Error('html2canvas failed to load'));
      };
      document.head.appendChild(s);
    });
    return h2cPromise;
  }

  function captureTarget() {
    return document.getElementById('app')
      || document.querySelector('main')
      || document.body;
  }

  function canvasToJpeg(canvas) {
    if (!canvas || typeof canvas.toDataURL !== 'function') return '';
    var w = canvas.width || 0;
    var h = canvas.height || 0;
    if (w < 1 || h < 1) return '';
    var long = Math.max(w, h);
    var src = canvas;
    if (long > SNAP_MAX_EDGE) {
      var s = SNAP_MAX_EDGE / long;
      var fitted = document.createElement('canvas');
      fitted.width = Math.max(1, Math.round(w * s));
      fitted.height = Math.max(1, Math.round(h * s));
      var fctx = fitted.getContext('2d');
      if (!fctx) return '';
      fctx.imageSmoothingEnabled = true;
      fctx.imageSmoothingQuality = 'medium';
      fctx.drawImage(canvas, 0, 0, fitted.width, fitted.height);
      src = fitted;
    }
    var q = SNAP_QUALITY;
    var url = '';
    try { url = src.toDataURL('image/jpeg', q); } catch (e) { return ''; }
    while (url.length > SNAP_MAX_CHARS && q > 0.28) {
      q -= 0.07;
      try { url = src.toDataURL('image/jpeg', q); } catch (e2) { return ''; }
    }
    if (!url || url.indexOf('data:image/jpeg') !== 0) return '';
    if (url.length > 850000) return '';
    return url;
  }

  function captureSimpleJpeg() {
    var vw = Math.max(320, window.innerWidth || 320);
    var vh = Math.max(240, window.innerHeight || 240);
    var long = Math.max(vw, vh);
    var scale = long > SNAP_MAX_EDGE ? SNAP_MAX_EDGE / long : 1;
    var w = Math.max(1, Math.round(vw * scale));
    var h = Math.max(1, Math.round(vh * scale));
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    var ctx = canvas.getContext('2d');
    if (!ctx) return '';
    var cs = window.getComputedStyle(document.body);
    ctx.fillStyle = (cs && cs.backgroundColor) || '#f5f5f7';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = (cs && cs.color) || '#1d1d1f';
    ctx.font = Math.max(11, Math.round(13 * scale)) + 'px Inter, sans-serif';
    var y = Math.round(22 * scale);
    var x = Math.round(16 * scale);
    var lineH = Math.round(18 * scale);
    var lines = ['PhotoTriage'];
    var header = document.querySelector('header');
    if (header) lines.push(String(header.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 180));
    ['progPct', 'progTitle', 'progSubtitle', 'aiLiveLine', 'progLiveText', 'photosCount'].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el) return;
      var t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) lines.push(t);
    });
    lines.forEach(function (line) {
      ctx.fillText(line.slice(0, 90), x, y, w - x * 2);
      y += lineH;
    });
    return canvasToJpeg(canvas);
  }

  function withTimeout(p, ms) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error('capture timeout')); }, ms);
      Promise.resolve(p).then(function (v) {
        clearTimeout(t);
        resolve(v);
      }, function (e) {
        clearTimeout(t);
        reject(e);
      });
    });
  }

  async function capturePageJpeg() {
    var el = captureTarget();
    if (!el) return '';
    try {
      var h2c = await withTimeout(loadHtml2Canvas(), 4000);
      var vw = Math.max(1, window.innerWidth || 1);
      var vh = Math.max(1, window.innerHeight || 1);
      var long = Math.max(vw, vh);
      var scale = long > SNAP_MAX_EDGE ? SNAP_MAX_EDGE / long : 1;
      var canvas = await withTimeout(h2c(el, {
        scale: scale,
        logging: false,
        useCORS: true,
        allowTaint: false,
        imageTimeout: 1500,
        backgroundColor: (window.getComputedStyle(document.body).backgroundColor) || '#ffffff',
        x: window.scrollX || 0,
        y: window.scrollY || 0,
        width: vw,
        height: vh,
        windowWidth: vw,
        windowHeight: vh,
        ignoreElements: function (node) {
          if (!node) return false;
          if (node.id === 'aiPanelRoot' || node.id === 'aiPanelDrawer' || node.id === 'aiPanelToggle') return true;
          var cls = node.classList;
          if (cls && (cls.contains('pt-ai-drawer') || cls.contains('pt-ai-toggle'))) return true;
          if (node.tagName === 'IMG' && node.closest && node.closest('#grid')) return true;
          return false;
        },
        onclone: function (doc) {
          var root = doc.getElementById('aiPanelRoot');
          if (root) root.style.display = 'none';
          var drawer = doc.getElementById('aiPanelDrawer');
          if (drawer) drawer.style.display = 'none';
          var toggle = doc.getElementById('aiPanelToggle');
          if (toggle) toggle.style.display = 'none';
        }
      }), 8000);
      var url = canvasToJpeg(canvas);
      if (url) return url;
    } catch (e) {}
    try {
      return captureSimpleJpeg() || '';
    } catch (e2) {
      return '';
    }
  }

  async function maybeCapture(force) {
    var now = Date.now();
    if (!force && lastSnapUrl && (now - lastSnapAt) < SNAP_MS) return lastSnapUrl;
    if (snapInFlight) return snapInFlight;
    snapInFlight = (async function () {
      var url = '';
      try { url = await capturePageJpeg(); } catch (e) { url = ''; }
      if (url) {
        lastSnapAt = Date.now();
        lastSnapUrl = url;
        setSnapStatus(true);
        return url;
      }
      if (!force && lastSnapUrl && (Date.now() - lastSnapAt) < SNAP_MS) return lastSnapUrl;
      setSnapStatus(false);
      return '';
    })();
    try {
      return await snapInFlight;
    } finally {
      snapInFlight = null;
    }
  }

  function isDateTimeQuestion(text) {
    var q = normQ(text);
    if (!q) return false;
    if (/\btoday'?s?\s+date\b/.test(q)) return true;
    if (/\bwhat(?:'?s|s| is)?\s+(?:the\s+)?(?:current\s+)?date\b/.test(q)) return true;
    if (/\bwhat\s+day\s+(?:is\s+it|is\s+today)\b/.test(q)) return true;
    if (/\bwhat\s+time\s+is\s+it\b/.test(q)) return true;
    if (/\bcurrent\s+(?:date|time)\b/.test(q)) return true;
    if (/\bdate\s+today\b/.test(q)) return true;
    if (/\btell me (?:the |today'?s? )?(?:date|time)\b/.test(q)) return true;
    return false;
  }

  function localDateReply(text) {
    if (!isDateTimeQuestion(text)) return '';
    var d = new Date();
    var q = normQ(text);
    if (/\btime\b/.test(q) && !/\bdate\b/.test(q)) {
      return d.toLocaleString('en-US', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit'
      }) + '.';
    }
    return d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }) + '.';
  }

  function batchN() {
    var info = inferLivePhase();
    return Number(info.job.batchSize || info.job.albumBatchSize || 50) || 50;
  }

  function isStaleAssistantText(s) {
    var t = cleanCopy(s);
    if (!t) return false;
    if (t === offlineCopy() || t === networkCopy()) return true;
    return /assistant starts when the AI service is up/i.test(t)
      || /AI helper was not found on this page or on port 3457/i.test(t)
      || /Could not reach the AI helper on this Mac/i.test(t);
  }

  function localChatReply(text) {
    var dateReply = localDateReply(text);
    if (dateReply) return dateReply;
    var q = normQ(text);
    var mode = currentMode();
    var info = inferLivePhase();
    var live = !!(info && info.live);
    var n = batchN();
    var isWhat = q === 'what should i do' || q.indexOf('what should i do') === 0;
    var isRemove = /when can i remove from apple|remove from apple/.test(q);
    var isCap = /google album hit 20|hit 20 ?000|20 ?000/.test(q);
    var isContinue = /continue leftover|leftover to a new album/.test(q);

    if (live && (isWhat || isRemove || isCap || isContinue)) {
      if (isRemove) {
        return 'Not yet. Leave this run. Waiting on a Google batch of ' + n + '. Do not Remove from Apple until leftover is on Google and this upload has finished.';
      }
      if (isCap) {
        return 'Album 1 already hit 20,000. Continue into the next Google album is already running. Leave this run. Waiting on a Google batch of ' + n + '. Do not start leftover continue again.';
      }
      if (isContinue) {
        return 'Continue leftover is already in progress. Leave this run. Waiting on a Google batch of ' + n + '. Do not press Continue again. Do not Cancel. Do not Remove from Apple yet.';
      }
      return 'Leave this run. Waiting on a Google batch of ' + n + '. Do not Cancel. Do not Remove from Apple yet. Continue leftover to a new album is already in progress, so that is not the current action.';
    }

    if (isWhat) {
      var coach = localCoach(mode);
      return cleanCopy((coach && coach.body) || '');
    }
    if (mode === 'offload' || mode === 'history') {
      if (isRemove) return 'Do not Remove from Apple until leftover photos are on Google and the upload has finished.';
      if (isCap) return 'Google albums cap at 20,000. If album 1 is full, continue leftover into a new Google album name. Do not reuse the full album.';
      if (isContinue) return 'If leftover remains because album 1 hit 20,000, continue into a NEW Google album name. Do not reuse the full album. Do not Remove from Apple yet.';
    }
    return '';
  }

  function shouldPreferLocal(text) {
    if (isScreenQuestion(text)) return false;
    if (isDateTimeQuestion(text)) return true;
    var q = normQ(text);
    var info = inferLivePhase();
    if (!(info && info.live)) return false;
    if (q === 'what should i do' || q.indexOf('what should i do') === 0) return true;
    if (/when can i remove from apple|remove from apple/.test(q)) return true;
    if (/google album hit 20|hit 20 ?000|20 ?000/.test(q)) return true;
    if (/continue leftover|leftover to a new album/.test(q)) return true;
    return false;
  }

  function clearStaleOffline(keepEl) {
    if (threadEl) {
      var nodes = threadEl.querySelectorAll('.pt-ai-msg.assistant');
      for (var i = 0; i < nodes.length; i++) {
        if (keepEl && nodes[i] === keepEl) continue;
        if (isStaleAssistantText(nodes[i].textContent)) {
          nodes[i].parentNode.removeChild(nodes[i]);
        }
      }
    }
    messages = messages.filter(function (m) {
      return m.role !== 'assistant' || !isStaleAssistantText(m.content);
    });
  }

  function messagesForAi() {
    return messages.slice(-16).filter(function (m) {
      return m.role !== 'assistant' || !isStaleAssistantText(m.content);
    });
  }

  function isPersistableText(s) {
    s = String(s == null ? '' : s);
    if (!s) return false;
    if (s.length > 12000) return false;
    if (/^data:image\//i.test(s)) return false;
    if (/base64,/i.test(s) && s.length > 400) return false;
    return true;
  }

  function persistableMessages() {
    return messages.filter(function (m) {
      return m && (m.role === 'user' || m.role === 'assistant') && isPersistableText(m.content);
    }).map(function (m) {
      return { role: m.role, content: String(m.content) };
    });
  }

  function capStored(list) {
    var out = Array.isArray(list) ? list.slice(-CHAT_STORE_MAX_MSGS) : [];
    while (out.length && JSON.stringify(out).length > CHAT_STORE_MAX_BYTES) {
      out.shift();
    }
    return out;
  }

  function persistChat() {
    try {
      var list = capStored(persistableMessages());
      var json = JSON.stringify(list);
      try {
        localStorage.setItem(CHAT_STORE_KEY, json);
      } catch (e1) {
        while (list.length) {
          list.shift();
          json = JSON.stringify(list);
          try {
            localStorage.setItem(CHAT_STORE_KEY, json);
            return;
          } catch (e2) {}
        }
        try { localStorage.removeItem(CHAT_STORE_KEY); } catch (e3) {}
      }
    } catch (e) {}
  }

  function loadChat() {
    try {
      var raw = localStorage.getItem(CHAT_STORE_KEY);
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return capStored(parsed.filter(function (m) {
        return m && (m.role === 'user' || m.role === 'assistant') && isPersistableText(m.content);
      }));
    } catch (e) {
      return [];
    }
  }

  function restoreThread() {
    var saved = loadChat();
    messages = saved.slice();
    if (!threadEl) return;
    threadEl.innerHTML = '';
    appendMsg('system', SYSTEM_HINT);
    for (var i = 0; i < saved.length; i++) {
      appendMsg(saved[i].role, saved[i].content);
    }
  }

  function clearChat() {
    messages = [];
    try { localStorage.removeItem(CHAT_STORE_KEY); } catch (e) {}
    if (!threadEl) return;
    threadEl.innerHTML = '';
    appendMsg('system', SYSTEM_HINT);
  }

  function finishReply(bubble, reply) {
    reply = cleanCopy(reply) || 'Got it. Ask another question if you need a next click.';
    if (bubble) bubble.textContent = reply;
    messages.push({ role: 'assistant', content: reply });
    clearStaleOffline(bubble);
    persistChat();
    if (threadEl) threadEl.scrollTop = threadEl.scrollHeight;
    return reply;
  }

  function aiPath(p) {
    p = String(p || '');
    if (p.indexOf('/api/ai') === 0) return p.replace(/^\/api\/ai/, '') || '/';
    return p.charAt(0) === '/' ? p : '/' + p;
  }

  function candidateUrls(path) {
    path = aiPath(path);
    var bases = ['/api/ai', 'http://127.0.0.1:3457/api/ai', 'http://localhost:3457/api/ai'];
    if (preferredBase) {
      bases = [preferredBase].concat(bases.filter(function (b) { return b !== preferredBase; }));
    }
    var urls = [];
    var seen = {};
    bases.forEach(function (base) {
      var url = String(base).replace(/\/$/, '') + path;
      if (seen[url]) return;
      seen[url] = true;
      urls.push(url);
    });
    return urls;
  }

  function isMissingRoute(res, ct) {
    if (!res) return false;
    if (res.status === 404) return true;
    if (ct && ct.indexOf('text/html') !== -1) return true;
    return false;
  }

  function isNetworkFail(err) {
    if (!err) return false;
    if (err.name === 'TypeError' || err.name === 'AbortError') return true;
    var msg = String(err.message || err);
    return /Failed to fetch|NetworkError|Load failed|not found|ECONNREFUSED|timed out|The AI helper timed out/i.test(msg);
  }

  function timeoutForUrl(url, opts) {
    if (String(url).indexOf('://') === -1) return 2500;
    return (opts && opts.timeoutMs) || 28000;
  }

  async function ptAi(path, body, opts) {
    opts = opts || {};
    var tryUrls = candidateUrls(path);
    var method = opts.method || (body === undefined ? 'GET' : 'POST');
    var lastErr = null;
    var sawMissing = false;
    var sawNetwork = false;
    var sidecarTried = false;
    for (var i = 0; i < tryUrls.length; i++) {
      var url = tryUrls[i];
      var isRemote = String(url).indexOf('://') !== -1;
      if (!isRemote && skipSameOrigin) continue;
      if (isRemote) sidecarTried = true;
      var localCtrl = new AbortController();
      var onOuterAbort = null;
      if (opts.signal) {
        if (opts.signal.aborted) throw aiErr('network', networkCopy());
        onOuterAbort = function () { localCtrl.abort(); };
        opts.signal.addEventListener('abort', onOuterAbort);
      }
      var timer = setTimeout(function () {
        localCtrl.abort();
      }, timeoutForUrl(url, opts));
      try {
        var res = await fetch(url, {
          method: method,
          mode: 'cors',
          credentials: 'omit',
          headers: body !== undefined ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: localCtrl.signal
        });
        var ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.status === 413) {
          lastErr = aiErr('model', 'payload too large');
          throw lastErr;
        }
        if (isMissingRoute(res, ct)) {
          sawMissing = true;
          if (!isRemote) skipSameOrigin = true;
          lastErr = aiErr('notfound', 'AI routes are not on this port.');
          continue;
        }
        if (ct && ct.indexOf('json') === -1 && ct.indexOf('text/event-stream') === -1) {
          sawMissing = true;
          if (!isRemote) skipSameOrigin = true;
          lastErr = aiErr('notfound', 'AI routes are not on this port.');
          continue;
        }
        var base = url.replace(/\/api\/ai.*$/, '/api/ai');
        if (!res.ok) {
          var errJson = {};
          try { errJson = await res.json(); } catch (e2) {}
          var msg = cleanCopy(errJson.error || errJson.message || ('Request failed (' + res.status + ')'));
          lastErr = aiErr('model', msg);
          if (res.status >= 500) continue;
          throw lastErr;
        }
        preferredBase = base;
        if (ct.indexOf('text/event-stream') !== -1) {
          return { stream: res };
        }
        var data = await res.json();
        return data;
      } catch (err) {
        if (err && err.kind === 'model') throw err;
        if (err && err.name === 'AbortError' && opts.signal && opts.signal.aborted) throw err;
        sawNetwork = sawNetwork || isNetworkFail(err) || (err && err.name === 'AbortError');
        lastErr = err && err.kind ? err : aiErr('network', (err && err.message) || 'Failed to fetch');
      } finally {
        clearTimeout(timer);
        if (onOuterAbort && opts.signal) opts.signal.removeEventListener('abort', onOuterAbort);
      }
    }
    if (sawNetwork) throw aiErr('network', networkCopy());
    if (sawMissing && sidecarTried) throw aiErr('notfound', 'The AI helper was not found on this page or on port 3457.');
    if (sawMissing) throw aiErr('notfound', 'The AI helper was not found on this page or on port 3457.');
    throw lastErr || aiErr('network', networkCopy());
  }

  function setOnline(on, reason) {
    var was = aiUp;
    aiUp = !!on;
    if (reason) lastOfflineReason = reason;
    if (toggleEl) {
      toggleEl.classList.toggle('is-online', aiUp);
      toggleEl.classList.toggle('is-offline', !aiUp);
    }
    if (offlineEl) {
      offlineEl.textContent = aiUp ? '' : (lastOfflineReason || offlineCopy());
      offlineEl.classList.toggle('is-on', !aiUp);
    }
    if (aiUp && !was) {
      lastCoachKey = '';
      if (open) refreshCoach();
    }
  }

  async function pingStatus() {
    try {
      var st = await ptAi('/status');
      var ok = !!(st && st.ok !== false && (st.hasKey !== false));
      setOnline(ok, ok ? '' : 'The AI helper is up but the OpenRouter key is missing.');
      return ok ? st : null;
    } catch (e) {
      var kind = e && e.kind;
      var msg = kind === 'network' ? networkCopy()
        : kind === 'notfound' ? 'The AI helper was not found on this page or on port 3457.'
        : (e && e.message) || offlineCopy();
      setOnline(false, msg);
      return null;
    }
  }

  function syncDock() {
    if (!rootEl) return;
    var pad = 28;
    var gap = 12;
    var clear = pad;
    ['jumpTop', 'jumpBottom'].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el || !el.classList.contains('visible')) return;
      var vis = window.getComputedStyle(el);
      if (vis.visibility === 'hidden' || vis.opacity === '0') return;
      var r = el.getBoundingClientRect();
      if (r.height < 8) return;
      var fromBottom = window.innerHeight - r.top + gap;
      if (fromBottom > clear) clear = fromBottom;
    });
    var val = Math.round(clear) + 'px';
    rootEl.style.setProperty('--pt-ai-clear', val);
  }

  function watchDock() {
    if (dockObs) return;
    dockObs = new MutationObserver(syncDock);
    ['jumpTop', 'jumpBottom', 'actionBar'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) dockObs.observe(el, { attributes: true, attributeFilter: ['class', 'style'] });
    });
    window.addEventListener('scroll', syncDock, { passive: true });
    window.addEventListener('resize', syncDock);
  }

  function renderCoach(data, loading) {
    if (!coachEl) return;
    var mode = currentMode();
    var fallback = localCoach(mode);
    var title = cleanCopy((data && data.title) || fallback.title);
    var body = cleanCopy((data && data.body) || fallback.body);
    var steps = (data && Array.isArray(data.steps) && data.steps.length)
      ? data.steps.map(cleanCopy).filter(Boolean).slice(0, 4)
      : fallback.steps.slice(0, 4);
    var actions = (data && Array.isArray(data.actions)) ? data.actions : [];
    coachEl.classList.toggle('is-loading', !!loading);
    var html = '<div class="pt-ai-coach-label">Now</div>'
      + '<div class="pt-ai-coach-title">' + esc(title) + '</div>'
      + '<div class="pt-ai-coach-body">' + esc(body) + '</div>';
    if (steps.length) {
      html += '<ol class="pt-ai-coach-steps">';
      steps.forEach(function (s) { html += '<li>' + esc(s) + '</li>'; });
      html += '</ol>';
    }
    if (actions.length) {
      html += '<div class="pt-ai-coach-actions">';
      actions.slice(0, 4).forEach(function (a) {
        var label = cleanCopy(a && (a.label || a.id) || '');
        if (!label) return;
        html += '<button type="button" class="pt-ai-act" data-act="' + esc(label) + '">' + esc(label) + '</button>';
      });
      html += '</div>';
    }
    coachEl.innerHTML = html;
  }

  async function refreshCoach() {
    var ctx = readContext();
    var mode = currentMode();
    var key = mode + '|' + JSON.stringify(ctx || {});
    if (key === lastCoachKey) return;
    lastCoachKey = key;
    renderCoach(localCoach(mode), true);
    var payload = { context: stampClock(ctx) };
    var live = mode === 'offload' ? liveOffloadCoach() : null;
    if (!live) {
      try {
        var snap = await maybeCapture(false);
        if (snap) payload.image = snap;
      } catch (e0) {}
    }
    try {
      var data = await ptAi('/coach', payload);
      if (!aiUp) setOnline(true);
      renderCoach(data || localCoach(mode), false);
    } catch (e) {
      if (e && e.kind === 'model') {
        renderCoach(localCoach(mode), false);
        return;
      }
      if (e && (e.kind === 'network' || e.kind === 'notfound' || e.kind === 'offline')) {
        setOnline(false, e.kind === 'network' ? networkCopy() : (e.message || offlineCopy()));
      }
      renderCoach(localCoach(mode), false);
    }
  }

  function scheduleCoach() {
    var mode = currentMode();
    if (mode !== lastMode) {
      lastMode = mode;
      renderChips();
    }
    if (!open) return;
    clearTimeout(coachTimer);
    coachTimer = setTimeout(function () {
      refreshCoach();
    }, 1200);
  }

  function renderChips() {
    if (!chipsEl) return;
    var list = (CHIPS[currentMode()] || CHIPS.rules).slice();
    list = ['What should I do?'].concat(list.filter(function (x) { return x !== 'What should I do?'; }));
    chipsEl.innerHTML = '';
    list.forEach(function (label) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pt-ai-chip' + (label === 'What should I do?' ? ' is-pinned' : '');
      btn.textContent = label;
      btn.addEventListener('click', function () { sendMessage(label); });
      chipsEl.appendChild(btn);
    });
  }

  function appendMsg(role, text, typing) {
    if (!threadEl) return null;
    var el = document.createElement('div');
    el.className = 'pt-ai-msg ' + role;
    if (typing) {
      el.innerHTML = '<span class="pt-ai-typing" aria-label="Thinking"><i></i><i></i><i></i></span>';
    } else {
      el.textContent = text;
    }
    threadEl.appendChild(el);
    threadEl.scrollTop = threadEl.scrollHeight;
    return el;
  }

  async function consumeStream(res, bubble) {
    if (!res.body || !res.body.getReader) {
      var json = await res.json().catch(function () { return {}; });
      bubble.textContent = cleanCopy(json.text || json.reply || '') || 'Got it. Ask another question if you need a next click.';
      return bubble.textContent;
    }
    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var acc = '';
    var text = '';
    bubble.textContent = '';
    while (true) {
      var chunk = await reader.read();
      if (chunk.done) break;
      acc += decoder.decode(chunk.value, { stream: true });
      var lines = acc.split('\n');
      acc = lines.pop();
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i].replace(/^data:\s*/, '').trim();
        if (!line || line === '[DONE]') continue;
        try {
          var j = JSON.parse(line);
          var bit = j.text || j.delta
            || (j.choices && j.choices[0] && (
              (j.choices[0].delta && j.choices[0].delta.content)
              || (j.choices[0].message && j.choices[0].message.content)
            ))
            || '';
          if (bit) {
            text += bit;
            bubble.textContent = cleanCopy(text);
            threadEl.scrollTop = threadEl.scrollHeight;
          }
        } catch (e3) {
          text += line;
          bubble.textContent = cleanCopy(text);
        }
      }
    }
    if (!text) {
      text = 'Got it. Ask another question if you need a next click.';
      bubble.textContent = text;
    }
    return text;
  }

  async function sendMessage(raw) {
    var text = cleanCopy(raw || (inputEl && inputEl.value) || '');
    if (!text || busy) return;
    if (inputEl) inputEl.value = '';
    openPanel();
    appendMsg('user', text);
    messages.push({ role: 'user', content: text });
    persistChat();
    busy = true;
    if (sendBtn) sendBtn.disabled = true;
    var bubble = appendMsg('assistant', '', true);
    var local = localChatReply(text);
    var preferLocal = shouldPreferLocal(text) && !!local;
    var payload = {
      messages: messagesForAi(),
      context: stampClock(readContext())
    };
    try {
      if (preferLocal) {
        finishReply(bubble, local);
        ptAi('/chat', payload).then(function () {
          setOnline(true);
        }).catch(function () {
          pingStatus();
        });
        return;
      }
      var snap = '';
      try { snap = await maybeCapture(true); } catch (e0) { snap = ''; }
      if (snap) payload.image = snap;
      setSnapStatus(!!snap);
      var data;
      try {
        data = await ptAi('/chat', payload);
      } catch (firstErr) {
        if (payload.image && /413|too large|payload/i.test(String((firstErr && firstErr.message) || ''))) {
          delete payload.image;
          setSnapStatus(false);
          data = await ptAi('/chat', payload);
        } else {
          throw firstErr;
        }
      }
      setOnline(true);
      if (data && data.stream) {
        var streamed = await consumeStream(data.stream, bubble);
        finishReply(bubble, streamed);
      } else {
        var reply = cleanCopy((data && (data.text || data.reply || data.message)) || '');
        finishReply(bubble, reply || local || 'Got it. Ask another question if you need a next click.');
      }
    } catch (err) {
      if (local) {
        finishReply(bubble, local);
        return;
      }
      var kind = err && err.kind;
      if (kind === 'model') {
        bubble.textContent = modelCopy(err.message);
      } else if (kind === 'network') {
        setOnline(false, networkCopy());
        bubble.textContent = networkCopy();
      } else if (kind === 'notfound') {
        var nf = 'The AI helper was not found on this page or on port 3457. Offload is fine.';
        setOnline(false, nf);
        bubble.textContent = nf;
      } else {
        setOnline(false, lastOfflineReason || networkCopy());
        bubble.textContent = lastOfflineReason || networkCopy();
      }
      messages.push({ role: 'assistant', content: bubble.textContent });
      persistChat();
    } finally {
      busy = false;
      if (sendBtn) sendBtn.disabled = false;
      if (threadEl) threadEl.scrollTop = threadEl.scrollHeight;
    }
  }

  function buildDom(host) {
    host.innerHTML = ''
      + '<button type="button" class="pt-ai-toggle" id="aiPanelToggle" aria-label="Triage help" aria-expanded="false" title="Triage help">'
      + '<i class="ri-sparkling-2-line" aria-hidden="true"></i>'
      + '<span class="pt-ai-dot" aria-hidden="true"></span>'
      + '</button>'
      + '<aside class="pt-ai-drawer" id="aiPanelDrawer" role="dialog" aria-labelledby="aiPanelTitle" aria-hidden="true">'
      + '<div class="pt-ai-head">'
      + '<div class="pt-ai-head-text"><div class="pt-ai-kicker">PhotoTriage</div><h2 id="aiPanelTitle">Triage help</h2></div>'
      + '<div class="pt-ai-head-actions">'
      + '<button type="button" class="pt-ai-clear-chat" id="aiPanelClear">Clear chat</button>'
      + '<button type="button" class="pt-ai-close" id="aiPanelClose" aria-label="Close Triage help"><i class="ri-close-line" aria-hidden="true"></i></button>'
      + '</div>'
      + '</div>'
      + '<div class="pt-ai-offline" id="aiPanelOffline"></div>'
      + '<div class="pt-ai-snap" id="aiPanelSnap"></div>'
      + '<section class="pt-ai-coach" id="aiPanelCoach" aria-live="polite"></section>'
      + '<div class="pt-ai-thread" id="aiPanelThread"></div>'
      + '<div class="pt-ai-chips" id="aiPanelChips"></div>'
      + '<form class="pt-ai-form" id="aiPanelForm">'
      + '<input id="aiPanelInput" type="text" autocomplete="off" placeholder="Ask anything.">'
      + '<button type="submit" class="pt-ai-send" id="aiPanelSend" aria-label="Send"><i class="ri-send-plane-2-fill" aria-hidden="true"></i></button>'
      + '</form>'
      + '</aside>';

    toggleEl = host.querySelector('#aiPanelToggle');
    drawerEl = host.querySelector('#aiPanelDrawer');
    coachEl = host.querySelector('#aiPanelCoach');
    threadEl = host.querySelector('#aiPanelThread');
    chipsEl = host.querySelector('#aiPanelChips');
    offlineEl = host.querySelector('#aiPanelOffline');
    snapEl = host.querySelector('#aiPanelSnap');
    inputEl = host.querySelector('#aiPanelInput');
    sendBtn = host.querySelector('#aiPanelSend');

    toggleEl.addEventListener('click', togglePanel);
    host.querySelector('#aiPanelClose').addEventListener('click', closePanel);
    host.querySelector('#aiPanelClear').addEventListener('click', clearChat);
    host.querySelector('#aiPanelForm').addEventListener('submit', function (e) {
      e.preventDefault();
      sendMessage(inputEl.value);
    });
    coachEl.addEventListener('click', function (e) {
      var btn = e.target.closest('.pt-ai-act');
      if (btn) sendMessage(btn.getAttribute('data-act') || btn.textContent);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && open) closePanel();
    });
  }

  function openPanel() {
    if (!mounted) mountPanel();
    open = true;
    if (drawerEl) {
      drawerEl.classList.add('is-open');
      drawerEl.setAttribute('aria-hidden', 'false');
    }
    if (toggleEl) toggleEl.setAttribute('aria-expanded', 'true');
    syncDock();
    if (inputEl) setTimeout(function () { inputEl.focus(); }, 30);
    lastCoachKey = '';
    refreshCoach();
  }

  function closePanel() {
    open = false;
    if (drawerEl) {
      drawerEl.classList.remove('is-open');
      drawerEl.setAttribute('aria-hidden', 'true');
    }
    if (toggleEl) toggleEl.setAttribute('aria-expanded', 'false');
  }

  function togglePanel() {
    if (open) closePanel();
    else openPanel();
  }

  function bindContext() {
    document.addEventListener('pt-ai-context', scheduleCoach);
    setInterval(function () {
      pingStatus().then(function (st) {
        if (st && open) {
          var mode = currentMode();
          var key = mode + '|' + JSON.stringify(readContext() || {});
          if (key !== lastCoachKey) refreshCoach();
        }
      });
    }, 20000);
  }

  function mountPanel(target) {
    if (mounted) return rootEl;
    var host = target || document.getElementById('aiPanelRoot');
    if (!host) {
      host = document.createElement('div');
      host.id = 'aiPanelRoot';
      document.body.appendChild(host);
    }
    rootEl = host;
    buildDom(host);
    mounted = true;
    lastMode = currentMode();
    renderChips();
    renderCoach(localCoach(lastMode), false);
    restoreThread();
    watchDock();
    syncDock();
    bindContext();
    loadHtml2Canvas().catch(function () {});
    pingStatus().then(function () {
      scheduleCoach();
    });
    return rootEl;
  }

  PT.mountPanel = mountPanel;
  PT.openPanel = openPanel;
  PT.closePanel = closePanel;
  PT.togglePanel = togglePanel;
  PT.ptAi = ptAi;
  PT.capturePageJpeg = capturePageJpeg;

  function autoMount() {
    if (!document.body) return;
    mountPanel(document.getElementById('aiPanelRoot'));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoMount);
  } else {
    autoMount();
  }
})();
