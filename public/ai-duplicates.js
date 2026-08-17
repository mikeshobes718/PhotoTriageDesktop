(function () {
  const ROOT_ID = 'aiDupeHelp';
  const STYLE_ID = 'aiDupeStyles';
  const BAR_BTN_ID = 'aiDupeExplainBarBtn';
  const SIDECAR = 'http://127.0.0.1:3457/api/ai';
  const explainCache = new Map();
  const LOCAL_KEEP = 'Keep the copy that entered your library last. Add earlier versions to the duplicates album so you can review them in Photos. This app cannot delete photos.';

  let explainBusy = false;
  let syncTimer = 0;
  let observersBound = false;

  function pt() {
    return window.PhotoTriageAI || (window.PhotoTriageAI = {});
  }

  function getContext() {
    const ai = pt();
    if (typeof ai.getContext === 'function') {
      try { return ai.getContext() || {}; } catch (e) { return ai.context || {}; }
    }
    return ai.context || {};
  }

  function stripDashChars(s) {
    return String(s || '').replace(/[\u2012\u2013\u2014\u2015]/g, ',');
  }

  function looksLikeDeleteAdvice(text) {
    const s = String(text || '');
    if (/\b(cannot|can't|can not|does not|doesn't|do not|don't|never|will not|won't)\s+\w*\s*delet/i.test(s)) {
      return /\b(should delete|delete the extra|delete them|trash them|script-delete)\b/i.test(s);
    }
    return /\b(delete the extra|delete them|delete the duplicate|delete the rest|trash them|script-delete|remove the extra)\b/i.test(s);
  }

  function softenCopy(text, fallback) {
    const cleaned = stripDashChars(text).replace(/\s+/g, ' ').trim();
    if (!cleaned || looksLikeDeleteAdvice(cleaned)) return fallback;
    return cleaned;
  }

  function isDuplicatesMode() {
    const body = document.body;
    if (body && body.classList.contains('mode-duplicates')) return true;
    const ctx = getContext();
    if (ctx && ctx.mode === 'duplicates') return true;
    const btn = document.querySelector('#modeToggle button[data-mode="duplicates"]');
    return !!(btn && btn.classList.contains('active'));
  }

  function albumName() {
    const el = document.getElementById('dupeAlbumName');
    const v = el && el.value ? el.value.trim() : '';
    return v || 'PhotoTriage Duplicate Matches';
  }

  async function ptAi(path, body) {
    const ai = pt();
    if (typeof ai.ptAi === 'function') return ai.ptAi(path, body);
    const urls = ['/api/ai' + path, SIDECAR + path];
    let lastErr = null;
    for (let i = 0; i < urls.length; i++) {
      try {
        const res = await fetch(urls[i], {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (res.status === 404) continue;
        const data = await res.json().catch(function () { return {}; });
        if (!res.ok) throw new Error(data.error || 'Assistant request failed.');
        return data;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr || new Error('Assistant is not up yet.');
  }

  function parseSize(text) {
    const m = String(text || '').match(/(\d{2,5})\s*[x\u00d7]\s*(\d{2,5})/i);
    return m ? (m[1] + 'x' + m[2]) : '';
  }

  function parseDate(text) {
    const m = String(text || '').match(/\badded\s+([^).]+)/i);
    return m ? m[1].trim() : '';
  }

  function fileFromSrc(src) {
    if (!src) return { fileName: '', directory: '' };
    try {
      const u = new URL(src, location.origin);
      return {
        fileName: u.searchParams.get('filename') || '',
        directory: u.searchParams.get('directory') || '',
      };
    } catch (e) {
      return { fileName: '', directory: '' };
    }
  }

  function parseCard(card) {
    const labelEl = card.querySelector('.label');
    const reasonEl = card.querySelector('.reason');
    const img = card.querySelector('img.thumb');
    const label = ((labelEl && (labelEl.getAttribute('title') || labelEl.textContent)) || '').trim();
    const reason = ((reasonEl && (reasonEl.getAttribute('title') || reasonEl.textContent)) || '').trim();
    const fromSrc = fileFromSrc(img && img.getAttribute('src'));
    const keeperMatch = reason.match(/Earlier version of\s+(.+?),\s+the latest version/i);
    const keeperFile = keeperMatch ? keeperMatch[1].trim() : '';
    const fileName = fromSrc.fileName || (label && !/^duplicate$/i.test(label) ? label : '');
    return {
      id: card.getAttribute('data-id') || '',
      selected: card.classList.contains('selected'),
      label: label,
      reason: reason,
      fileName: fileName,
      directory: fromSrc.directory,
      keeperFile: keeperFile,
      date: parseDate(reason),
      size: parseSize(label + ' ' + reason),
    };
  }

  function isDupeCard(card, parsed) {
    const p = parsed || parseCard(card);
    if (p.keeperFile) return true;
    const badge = card.querySelector('.badge');
    const badgeText = badge ? badge.textContent : '';
    if (/duplicate/i.test(p.label) || /duplicate/i.test(badgeText)) return true;
    return /earlier version/i.test(p.reason);
  }

  function collectGroups() {
    const cards = document.querySelectorAll('#grid .card');
    const groups = new Map();
    const order = [];
    cards.forEach(function (card) {
      const p = parseCard(card);
      if (!isDupeCard(card, p)) return;
      const key = p.keeperFile || p.fileName || p.id || 'group';
      if (!groups.has(key)) {
        groups.set(key, {
          key: key,
          keeperFileName: p.keeperFile || '',
          keeperAdded: p.date || '',
          extras: [],
          selected: false,
        });
        order.push(key);
      }
      const g = groups.get(key);
      if (p.selected) g.selected = true;
      if (p.date && !g.keeperAdded) g.keeperAdded = p.date;
      if (p.keeperFile && !g.keeperFileName) g.keeperFileName = p.keeperFile;
      g.extras.push({
        uuid: p.id,
        fileName: p.fileName,
        directory: p.directory,
        reason: p.reason,
        date: p.date,
        size: p.size,
        selected: p.selected,
      });
    });
    return order.map(function (k) { return groups.get(k); });
  }

  function pickGroup(groups) {
    if (!groups.length) return null;
    const selected = groups.find(function (g) { return g.selected; });
    if (selected) return selected;
    const lb = document.getElementById('lightboxModal');
    if (lb && lb.classList.contains('visible')) {
      const title = (document.getElementById('lbTitle') || {}).textContent || '';
      const reason = (document.getElementById('lbReason') || {}).textContent || '';
      const km = reason.match(/Earlier version of\s+(.+?),\s+the latest version/i);
      const key = (km && km[1].trim()) || title;
      const hit = groups.find(function (g) {
        return g.key === key || g.keeperFileName === key || g.extras.some(function (x) { return x.fileName === title; });
      });
      if (hit) return hit;
    }
    return groups[0];
  }

  function groupPayload(group) {
    const extras = (group.extras || []).map(function (x) {
      const row = { fileName: x.fileName || '', reason: x.reason || '' };
      if (x.date) row.date = x.date;
      if (x.size) row.size = x.size;
      return row;
    });
    return {
      keeperFileName: group.keeperFileName || group.key,
      keeperAdded: group.keeperAdded || '',
      extraCount: extras.length,
      extras: extras,
      albumName: albumName(),
      keepPolicy: 'This app keeps the copy that entered the library last. Earlier versions are listed as matches and added to the duplicates album. The app cannot delete photos. Suggest keep or review only.',
    };
  }

  function localExplain(group) {
    const keeper = group.keeperFileName || 'the latest library copy';
    const n = (group.extras || []).length;
    const when = group.keeperAdded ? ' (added ' + group.keeperAdded + ')' : '';
    const names = (group.extras || []).map(function (x) { return x.fileName; }).filter(Boolean);
    const named = names.length ? ' On screen: ' + names.slice(0, 8).join(', ') + (names.length > 8 ? ', and more' : '') + '.' : '';
    const dates = (group.extras || []).map(function (x) { return x.date; }).filter(Boolean);
    const sizes = (group.extras || []).map(function (x) { return x.size; }).filter(Boolean);
    const extraBits = [];
    if (dates.length) extraBits.push('dates already shown: ' + dates.slice(0, 4).join(', '));
    if (sizes.length) extraBits.push('sizes already shown: ' + sizes.slice(0, 4).join(', '));
    const meta = extraBits.length ? ' ' + extraBits.join('. ') + '.' : '';
    const summary = 'This group has ' + n + ' earlier version' + (n === 1 ? '' : 's') + ' of ' + keeper + when + '.' + named + meta + ' PhotoTriage keeps ' + keeper + ' as the latest library copy and lists the rest as matches.';
    const keepHint = 'Review the group, then add the earlier versions to "' + albumName() + '". That album is the action. This app cannot delete the extras.';
    return { summary: summary, keepHint: keepHint };
  }

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '#' + ROOT_ID + '{width:100%;}',
      '#' + ROOT_ID + '.ai-dupe-hidden{display:none !important;}',
      '.ai-dupe-box{width:100%;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-sm);padding:10px 14px;}',
      '.ai-dupe-box summary{cursor:pointer;font-size:13px;font-weight:600;color:var(--text);list-style:none;display:flex;align-items:center;gap:6px;user-select:none;}',
      '.ai-dupe-box summary::-webkit-details-marker{display:none;}',
      '.ai-dupe-box summary i{color:var(--accent);font-size:15px;}',
      '.ai-dupe-box summary:focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-radius:6px;}',
      '.ai-dupe-copy{margin-top:8px;font-size:13px;color:var(--text-muted);line-height:1.5;}',
      '.ai-dupe-copy p{margin:0 0 8px;}',
      '.ai-dupe-copy p:last-child{margin-bottom:0;}',
      '.ai-dupe-explain{margin-top:10px;padding-top:10px;border-top:1px solid var(--border);}',
      '.ai-dupe-explain[hidden],#aiDupeExplainOut[hidden]{display:none !important;}',
      '.ai-dupe-explain-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;}',
      '.ai-dupe-explain-row .btn{height:32px;padding:0 12px;font-size:12px;}',
      '#aiDupeExplainMeta{font-size:12px;color:var(--text-muted);line-height:1.4;}',
      '#aiDupeExplainOut{margin-top:8px;font-size:13px;color:var(--text);line-height:1.5;}',
      '#aiDupeExplainOut .ai-dupe-keep{margin-top:6px;color:var(--text-muted);}',
      '#aiDupeExplainOut .ai-dupe-err{color:var(--warning);}',
    ].join('');
    document.head.appendChild(style);
  }

  function helpHtml() {
    return '' +
      '<div class="ai-dupe-box">' +
        '<details>' +
          '<summary><i class="ri-information-line" aria-hidden="true"></i> How duplicates work</summary>' +
          '<div class="ai-dupe-copy">' +
            '<p>PhotoTriage hashes photos on this Mac. No vision model, no AI cost.</p>' +
            '<p>It groups near-copies and edit chains (original, then Facetune, then a Lightroom re-export) that share a capture moment.</p>' +
            '<p>It keeps the latest version, the one that entered your library last. Earlier versions show up as matches.</p>' +
            '<p>Matches are added to the album on the right. Open that album in Photos to review. This app cannot delete photos. Album add is the action.</p>' +
          '</div>' +
        '</details>' +
        '<div class="ai-dupe-explain" id="aiDupeExplainWrap" hidden>' +
          '<div class="ai-dupe-explain-row">' +
            '<button type="button" class="btn btn-ghost" id="aiDupeExplainBtn"><i class="ri-question-line" aria-hidden="true"></i> Explain this group</button>' +
            '<span id="aiDupeExplainMeta"></span>' +
          '</div>' +
          '<div id="aiDupeExplainOut" hidden></div>' +
        '</div>' +
      '</div>';
  }

  function ensureRoot() {
    ensureStyles();
    let root = document.getElementById(ROOT_ID);
    if (!root) {
      root = document.createElement('div');
      root.id = ROOT_ID;
      root.className = 'controls-row';
      root.style.marginTop = '8px';
      root.innerHTML = helpHtml();
      const dupeRow = document.getElementById('dupeRow');
      const inner = document.querySelector('.controls-inner');
      if (dupeRow && dupeRow.parentNode) dupeRow.parentNode.insertBefore(root, dupeRow.nextSibling);
      else if (inner) inner.appendChild(root);
      else document.body.appendChild(root);
      const btn = document.getElementById('aiDupeExplainBtn');
      if (btn) btn.addEventListener('click', onExplain);
    }
    return root;
  }

  function ensureBarButton() {
    const actions = document.querySelector('#actionBar .actions');
    if (!actions) return null;
    let btn = document.getElementById(BAR_BTN_ID);
    if (!btn) {
      btn = document.createElement('button');
      btn.id = BAR_BTN_ID;
      btn.type = 'button';
      btn.className = 'btn btn-ghost';
      btn.innerHTML = '<i class="ri-question-line" aria-hidden="true"></i> Explain this group';
      btn.addEventListener('click', onExplain);
      const addBtn = actions.querySelector('button');
      if (addBtn && addBtn.nextSibling) actions.insertBefore(btn, addBtn.nextSibling);
      else actions.appendChild(btn);
    }
    return btn;
  }

  function setExplainMeta(group, groups) {
    const meta = document.getElementById('aiDupeExplainMeta');
    if (!meta) return;
    if (!group) {
      meta.textContent = '';
      return;
    }
    const n = (group.extras || []).length;
    const keeper = group.keeperFileName || 'this group';
    const sel = group.selected ? 'Selected group: ' : (groups.length > 1 ? 'First group on screen: ' : '');
    meta.textContent = sel + keeper + ' · ' + n + ' earlier version' + (n === 1 ? '' : 's') + '. Uses filenames and dates already on screen.';
  }

  function showExplain(result, isError) {
    const out = document.getElementById('aiDupeExplainOut');
    if (!out) return;
    out.hidden = false;
    if (isError) {
      out.innerHTML = '<p class="ai-dupe-err"></p><p class="ai-dupe-keep"></p>';
      out.querySelector('.ai-dupe-err').textContent = result.summary;
      out.querySelector('.ai-dupe-keep').textContent = result.keepHint || LOCAL_KEEP;
      return;
    }
    out.innerHTML = '<p class="ai-dupe-summary"></p><p class="ai-dupe-keep"></p>';
    out.querySelector('.ai-dupe-summary').textContent = result.summary;
    out.querySelector('.ai-dupe-keep').textContent = result.keepHint;
  }

  async function onExplain(ev) {
    if (ev) ev.preventDefault();
    if (explainBusy || !isDuplicatesMode()) return;
    const groups = collectGroups();
    const group = pickGroup(groups);
    if (!group) {
      showExplain({ summary: 'No duplicate group is on screen yet. Run Find Duplicates first, then select a match.', keepHint: LOCAL_KEEP }, true);
      return;
    }
    const cacheKey = group.key + ':' + (group.extras || []).length;
    const btn = document.getElementById('aiDupeExplainBtn');
    const barBtn = document.getElementById(BAR_BTN_ID);
    const cached = explainCache.get(cacheKey);
    if (cached) {
      showExplain(cached, false);
      return;
    }
    explainBusy = true;
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="ri-question-line" aria-hidden="true"></i> Explaining...'; }
    if (barBtn) barBtn.disabled = true;
    const fallback = localExplain(group);
    try {
      const data = await ptAi('/explain-duplicates', { group: groupPayload(group) });
      const result = {
        summary: softenCopy(data && data.summary, fallback.summary),
        keepHint: softenCopy(data && data.keepHint, fallback.keepHint),
      };
      if (!/album/i.test(result.keepHint)) result.keepHint = result.keepHint + ' Add extras to "' + albumName() + '".';
      explainCache.set(cacheKey, result);
      showExplain(result, false);
    } catch (e) {
      showExplain({
        summary: fallback.summary,
        keepHint: fallback.keepHint,
      }, false);
    }
    explainBusy = false;
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="ri-question-line" aria-hidden="true"></i> Explain this group';
    }
    if (barBtn) barBtn.disabled = false;
  }

  function sync() {
    const root = ensureRoot();
    const on = isDuplicatesMode();
    root.classList.toggle('ai-dupe-hidden', !on);
    const groups = on ? collectGroups() : [];
    const group = pickGroup(groups);
    const wrap = document.getElementById('aiDupeExplainWrap');
    if (wrap) wrap.hidden = !(on && groups.length);
    setExplainMeta(group, groups);
    const barBtn = ensureBarButton();
    if (barBtn) {
      const showBar = on && groups.length && group && group.selected;
      barBtn.style.display = showBar ? '' : 'none';
    }
  }

  function scheduleSync() {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(sync, 80);
  }

  function bindObservers() {
    if (observersBound) return;
    observersBound = true;
    document.addEventListener('pt-ai-context', scheduleSync);
    document.addEventListener('click', function (e) {
      if (e.target.closest('#modeToggle, #btnHistory, #btnSettings, #btnHome, .logo, #grid .card, #actionBar')) {
        scheduleSync();
      }
    });
    const obs = new MutationObserver(scheduleSync);
    if (document.body) obs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    const dupeRow = document.getElementById('dupeRow');
    if (dupeRow) obs.observe(dupeRow, { attributes: true, attributeFilter: ['style', 'class'] });
    const grid = document.getElementById('grid');
    if (grid) obs.observe(grid, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    const modeToggle = document.getElementById('modeToggle');
    if (modeToggle) obs.observe(modeToggle, { attributes: true, subtree: true, attributeFilter: ['class'] });
  }

  function init() {
    bindObservers();
    sync();
    const ai = pt();
    ai.mountDuplicatesHelp = sync;
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
