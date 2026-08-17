(function () {
  const STORE = 'pt-ai-job-summaries';
  const SIDECAR = 'http://127.0.0.1:3457';
  const PATH = '/api/ai/summarize-job';
  const ALBUM_FULL_RE = /ERR_PHOTO_PER_ALBUM_LIMIT|maximum number of photos in an album|album is full \(20,000/i;
  const FAILED_RUN_RE = /\bfailed run\b|\brun failed\b|\boffload failed\b|\bthis (run|job|offload) failed\b|\bjob failed\b/i;
  const inflight = new Map();
  const autoTried = new Set();
  const jobMemo = new Map();
  let enhanceTimer = 0;

  function cssId(id) {
    if (window.CSS && typeof CSS.escape === 'function') return CSS.escape(id);
    return String(id).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  const AI = (window.PhotoTriageAI = window.PhotoTriageAI || {});

  function injectStyle() {
    if (document.getElementById('ai-history-style')) return;
    const style = document.createElement('style');
    style.id = 'ai-history-style';
    style.textContent = [
      '.ai-history-box{margin-top:10px;padding:10px 12px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--accent-glow);font-size:12px;line-height:1.45;cursor:default;}',
      '.ai-history-box[hidden]{display:none!important;}',
      '.ai-history-headline{font-weight:600;margin-bottom:4px;color:var(--text);}',
      '.ai-history-text{color:var(--text-muted);}',
      '.ai-history-next{margin-top:6px;color:var(--text);}',
      '.ai-history-box.is-pending .ai-history-headline,.ai-history-box.is-pending .ai-history-text{color:var(--text-muted);font-weight:500;}',
      '.ai-history-box.is-error .ai-history-text{color:var(--danger);}',
      '.ai-history-summarize{flex-shrink:0;}',
    ].join('');
    document.head.appendChild(style);
  }

  function stop(ev) {
    if (!ev) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
  }

  function cacheAll() {
    try { return JSON.parse(sessionStorage.getItem(STORE) || '{}') || {}; }
    catch (e) { return {}; }
  }

  function cacheGet(id) {
    if (!id) return null;
    const row = cacheAll()[id];
    return row && row.headline ? row : null;
  }

  function cacheSet(id, data) {
    if (!id || !data) return;
    try {
      const all = cacheAll();
      all[id] = {
        headline: String(data.headline || ''),
        summary: String(data.summary || ''),
        nextStep: String(data.nextStep || ''),
      };
      sessionStorage.setItem(STORE, JSON.stringify(all));
    } catch (e) {}
  }

  function leftoverOf(job) {
    if (!job) return 0;
    if (typeof window.offloadCounts === 'function') {
      try { return Number(window.offloadCounts(job).leftover) || 0; }
      catch (e) {}
    }
    const uploaded = Number(job.uploaded != null ? job.uploaded : (job.stats && job.stats.uploaded) || 0) || 0;
    const total = Number(job.total != null ? job.total : (job.stats && job.stats.total) || uploaded) || 0;
    return Math.max(0, total - uploaded);
  }

  function failureReasons(job) {
    const a = job && (job.failureReasons || (job.stats && job.stats.failureReasons));
    return Array.isArray(a) ? a : [];
  }

  function isOffload(job) {
    if (typeof window.isOffloadKind === 'function') return window.isOffloadKind(job);
    return !!(job && (job.kind === 'offload' || job.kind === 'offload-deleted'));
  }

  function isAlbumFull(job) {
    if (!job) return false;
    if (typeof window.isOffloadAlbumFull === 'function') {
      try { return !!window.isOffloadAlbumFull(job); }
      catch (e) {}
    }
    if (job.kind && !isOffload(job)) return false;
    if (job.albumFull || (job.stats && job.stats.albumFull)) return true;
    if (job.phase === 'album_full' || (job.stats && job.stats.phase === 'album_full')) return true;
    const err = String(job.error || job.pauseReason || job.topError || (job.stats && (job.stats.error || job.stats.pauseReason || job.stats.topError)) || '');
    if (ALBUM_FULL_RE.test(err)) return true;
    return failureReasons(job).some(function (r) {
      return ALBUM_FULL_RE.test(String((r && r.message) || r || ''));
    });
  }

  function flatten(job) {
    if (!job || typeof job !== 'object') return job;
    if (typeof window.flattenJobSnapshot === 'function' && job.stats) {
      try { return window.flattenJobSnapshot(job); }
      catch (e) {}
    }
    const s = job.stats || {};
    const params = job.params || {};
    return Object.assign({}, job, s, {
      uploaded: s.uploaded != null ? s.uploaded : job.uploaded,
      failed: s.failed != null ? s.failed : job.failed,
      total: s.total != null ? s.total : job.total,
      matches: s.matches != null ? s.matches : job.matches,
      addedToAlbum: s.addedToAlbum != null ? s.addedToAlbum : job.addedToAlbum,
      paidCalls: s.paidCalls != null ? s.paidCalls : job.paidCalls,
      albumFull: !!(s.albumFull || job.albumFull),
      phase: s.phase || job.phase,
      appleAlbum: job.appleAlbum || s.appleAlbum || params.appleAlbum || '',
      googleAlbum: job.googleAlbum || s.googleAlbum || params.googleAlbum || '',
      albumName: job.albumName || s.albumName || params.albumName || '',
    });
  }

  function jobPayload(job) {
    const out = Object.assign({}, flatten(job));
    delete out.items;
    delete out.matchUUIDs;
    delete out.uuids;
    delete out.results;
    Object.keys(out).forEach(function (k) {
      const v = out[k];
      if (Array.isArray(v) && v.length > 40 && v.every(function (x) { return typeof x === 'string'; })) delete out[k];
    });
    if (isAlbumFull(out)) {
      out.albumFull = true;
      out.leftover = leftoverOf(out);
      out.assistHint = 'Google album is full at 20,000 photos. Leftover photos remain on Apple. This is not a failed run.';
    }
    if (out.kind === 'rules') {
      const paid = Number(out.paidCalls || 0) || 0;
      out.assistHint = paid === 0
        ? 'Rules scan. Mention match count and album-add. paidCalls is 0 so cost is $0.'
        : 'Rules scan. Mention match count and album-add.';
    }
    return out;
  }

  function canonicalAlbumFull(job) {
    const n = leftoverOf(job);
    const leftoverBit = n
      ? n.toLocaleString() + ' leftover photos are still on Apple.'
      : 'Leftover photos are still on Apple.';
    return {
      headline: 'Google album is full (20,000 photos). ' + leftoverBit,
      summary: 'This was not a failed run. Google stopped new items at the 20,000 album cap. Photos already on Google stay there. The leftover photos are still on Apple.',
      nextStep: 'Continue with a new Google album for the leftover photos. Do not Remove from Apple until they are on Google.',
    };
  }

  function localSummary(job) {
    const j = flatten(job) || {};
    if (isAlbumFull(j)) return canonicalAlbumFull(j);
    if (j.kind === 'rules') {
      const matches = Number(j.matches || 0) || 0;
      const added = Number(j.addedToAlbum != null ? j.addedToAlbum : j.added) || 0;
      const paid = Number(j.paidCalls || 0) || 0;
      const albumBit = added
        ? added.toLocaleString() + ' photos were album-add to ' + (j.albumName || 'the album') + '.'
        : 'Album-add is how matches are kept together.';
      return {
        headline: matches.toLocaleString() + ' matches' + (added ? ', ' + added.toLocaleString() + ' album-add' : ''),
        summary: albumBit + (paid === 0 ? ' Paid model calls were 0, so this scan was $0.' : ''),
        nextStep: added ? 'Open that album in Photos if you want to review the matches.' : 'Add matches to an album if you want them kept together.',
      };
    }
    const kind = j.kind || 'run';
    return {
      headline: (kind.charAt(0).toUpperCase() + kind.slice(1)) + ' finished.',
      summary: 'Open this card for counts, duration, and what happened.',
      nextStep: '',
    };
  }

  function shapeSummary(job, data) {
    const j = flatten(job) || {};
    const local = localSummary(j);
    let headline = String((data && data.headline) || '');
    let summary = String((data && data.summary) || '');
    let nextStep = String((data && data.nextStep) || '');

    if (isAlbumFull(j)) {
      headline = local.headline;
      if (!summary || FAILED_RUN_RE.test(summary) || !/20,?000/.test(summary) || !/(leftover|still on Apple|remain on Apple)/i.test(summary)) {
        summary = local.summary;
      }
      if (!nextStep || FAILED_RUN_RE.test(nextStep)) nextStep = local.nextStep;
    }

    if (j.kind === 'rules') {
      const matches = Number(j.matches || 0) || 0;
      const added = Number(j.addedToAlbum != null ? j.addedToAlbum : j.added) || 0;
      const paid = Number(j.paidCalls || 0) || 0;
      const blob = headline + ' ' + summary;
      if (!/match/i.test(blob)) {
        summary = (matches.toLocaleString() + ' matches. ' + summary).trim();
      }
      if (!/album-add|added to (the )?album|album add/i.test(headline + ' ' + summary + ' ' + nextStep)) {
        summary = (summary + ' ' + (added
          ? added.toLocaleString() + ' photos were album-add.'
          : 'Album-add is how matches are kept.')).trim();
      }
      if (paid === 0 && !/\$0|0 paid|no paid|zero cost|was \$0/i.test(headline + ' ' + summary)) {
        summary = (summary + ' Paid model calls were 0, so this scan was $0.').trim();
      }
      if (!headline) headline = local.headline;
    }

    if (!headline) headline = local.headline;
    if (!summary) summary = local.summary;
    return { headline: headline, summary: summary, nextStep: nextStep };
  }

  async function aiPost(body) {
    if (AI && typeof AI.post === 'function') return AI.post(PATH, body);
    const opts = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    try {
      const res = await fetch(PATH, opts);
      if (res.ok) return res.json();
      if (res.status !== 404 && res.status !== 501 && res.status !== 502) {
        const err = await res.json().catch(function () { return {}; });
        throw new Error(err.error || 'Summarize failed');
      }
    } catch (e) {
      if (e && e.message && e.message !== 'Summarize failed' && e.name !== 'TypeError' && !/fetch|network|failed to fetch|404/i.test(String(e.message))) {
        throw e;
      }
    }
    const res2 = await fetch(SIDECAR + PATH, opts);
    if (!res2.ok) {
      const err = await res2.json().catch(function () { return {}; });
      throw new Error(err.error || 'Summarize failed');
    }
    return res2.json();
  }

  async function loadJob(id) {
    if (!id) return null;
    const ctx = AI.getContext && AI.getContext();
    if (ctx && ctx.job && (ctx.job.id === id || ctx.job.sourceJobId === id)) {
      const flat = flatten(ctx.job);
      jobMemo.set(id, flat);
      return flat;
    }
    if (jobMemo.has(id) && jobMemo.get(id) && !jobMemo.get(id).live) return jobMemo.get(id);
    try {
      const res = await fetch('/api/history/' + encodeURIComponent(id));
      const data = await res.json();
      if (res.ok && data.item) {
        const flat = flatten(data.item);
        jobMemo.set(id, flat);
        return flat;
      }
    } catch (e) {}
    try {
      const res = await fetch('/api/jobs');
      const data = await res.json();
      const items = data.items || [];
      const found = items.find(function (j) {
        return j && (j.id === id || j.sourceJobId === id);
      });
      if (found) {
        const flat = flatten(found);
        jobMemo.set(id, flat);
        return flat;
      }
    } catch (e) {}
    return jobMemo.get(id) || null;
  }

  function boxesFor(id) {
    return Array.prototype.slice.call(document.querySelectorAll('.ai-history-box[data-job-id="' + cssId(id) + '"]'));
  }

  function buttonsFor(id) {
    return Array.prototype.slice.call(document.querySelectorAll('.ai-history-summarize[data-job-id="' + cssId(id) + '"]'));
  }

  function paintBox(box, data, state) {
    if (!box) return;
    const headline = (data && data.headline) || '';
    const summary = (data && data.summary) || '';
    const nextStep = (data && data.nextStep) || '';
    let h = box.querySelector('.ai-history-headline');
    let t = box.querySelector('.ai-history-text');
    let n = box.querySelector('.ai-history-next');
    if (!h) {
      h = document.createElement('div');
      h.className = 'ai-history-headline';
      box.appendChild(h);
    }
    if (!t) {
      t = document.createElement('div');
      t.className = 'ai-history-text';
      box.appendChild(t);
    }
    if (!n) {
      n = document.createElement('div');
      n.className = 'ai-history-next';
      box.appendChild(n);
    }
    const pending = state === 'pending';
    const error = state === 'error';
    if (!box.hidden && h.textContent === headline && t.textContent === summary && n.textContent === nextStep
      && box.classList.contains('is-pending') === pending && box.classList.contains('is-error') === error) {
      return;
    }
    box.hidden = false;
    box.classList.toggle('is-pending', pending);
    box.classList.toggle('is-error', error);
    h.textContent = headline;
    t.textContent = summary;
    n.textContent = nextStep;
    n.hidden = !nextStep;
  }

  function paintAll(id, data, state) {
    boxesFor(id).forEach(function (box) { paintBox(box, data, state); });
  }

  function setBusy(id, busy) {
    buttonsFor(id).forEach(function (btn) {
      btn.disabled = !!busy;
      btn.textContent = busy ? 'Summarizing...' : (cacheGet(id) ? 'Summarized' : 'Summarize');
    });
  }

  async function runSummarize(id, opts) {
    opts = opts || {};
    if (!id) return null;
    const cached = cacheGet(id);
    if (cached && !opts.force) {
      if (opts.auto) autoTried.add(id);
      paintAll(id, cached, 'ok');
      setBusy(id, false);
      return cached;
    }
    if (opts.auto && autoTried.has(id) && inflight.has(id)) return inflight.get(id);
    if (opts.auto) autoTried.add(id);
    if (inflight.has(id)) return inflight.get(id);

    const work = (async function () {
      setBusy(id, true);
      paintAll(id, { headline: 'Summarizing...', summary: 'Asking Triage help for this run.', nextStep: '' }, 'pending');
      let job = await loadJob(id);
      if (!job) {
        const err = { headline: 'Could not summarize', summary: 'This run was not found.', nextStep: '' };
        paintAll(id, err, 'error');
        setBusy(id, false);
        return null;
      }
      job = flatten(job);
      let shaped = null;
      try {
        const data = await aiPost({ job: jobPayload(job) });
        shaped = shapeSummary(job, data);
        cacheSet(id, shaped);
        paintAll(id, shaped, 'ok');
      } catch (e) {
        shaped = shapeSummary(job, localSummary(job));
        paintAll(id, shaped, 'ok');
      }
      setBusy(id, false);
      return shaped;
    })();

    inflight.set(id, work);
    try { return await work; }
    finally { inflight.delete(id); }
  }

  function ensureActions(root, afterEl) {
    let actions = root.querySelector(':scope > .history-actions') || root.querySelector('.history-actions');
    if (actions) return actions;
    actions = document.createElement('div');
    actions.className = 'history-actions';
    if (afterEl && afterEl.parentNode) afterEl.insertAdjacentElement('afterend', actions);
    else root.appendChild(actions);
    return actions;
  }

  function ensureBox(root, id) {
    let box = root.querySelector(':scope > .ai-history-box') || root.querySelector('.ai-history-box');
    if (!box) {
      box = document.createElement('div');
      box.className = 'ai-history-box';
      box.hidden = true;
      box.addEventListener('click', stop);
      box.addEventListener('keydown', stop);
      root.appendChild(box);
    }
    box.dataset.jobId = id;
    return box;
  }

  function bindButton(btn, id) {
    if (btn.dataset.aiBound === '1') return;
    btn.dataset.aiBound = '1';
    btn.addEventListener('click', function (ev) {
      stop(ev);
      runSummarize(id, { auto: false });
    });
    btn.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') stop(ev);
    });
  }

  function addSummarizeControl(root, id, afterEl) {
    if (!root || !id) return null;
    const actions = ensureActions(root, afterEl);
    let btn = actions.querySelector('.ai-history-summarize');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-ghost ai-history-summarize';
      actions.appendChild(btn);
    }
    btn.dataset.jobId = id;
    btn.textContent = cacheGet(id) ? 'Summarized' : 'Summarize';
    bindButton(btn, id);
    const box = ensureBox(root, id);
    const cached = cacheGet(id);
    if (cached) paintBox(box, cached, 'ok');
    return box;
  }

  function enhanceCard(card) {
    if (!card || !card.getAttribute) return;
    const id = card.getAttribute('data-id');
    if (!id) return;
    if (card.querySelector('.ai-history-summarize')) {
      const btn = card.querySelector('.ai-history-summarize');
      if (btn) {
        btn.dataset.jobId = id;
        bindButton(btn, id);
        const cached = cacheGet(id);
        if (cached) {
          btn.textContent = 'Summarized';
          const box = card.querySelector('.ai-history-box');
          if (box) paintBox(box, cached, 'ok');
        }
      }
      return;
    }
    const main = card.querySelector('.history-main') || card;
    addSummarizeControl(main, id, main.querySelector('.history-stats') || main.querySelector('.history-note'));
  }

  function detailIdFromDom() {
    const params = new URLSearchParams(location.search);
    if (params.get('mode') === 'history' && params.get('id')) return params.get('id');
    const box = document.getElementById('historyDetail');
    if (box && box.dataset && box.dataset.jobId) return box.dataset.jobId;
    return '';
  }

  function enhanceDetail() {
    const box = document.getElementById('historyDetail');
    if (!box || box.style.display === 'none') return '';
    if (box.querySelector('.empty') && !box.querySelector('.detail-card')) return '';
    if (!box.querySelector('.detail-card') && !box.querySelector('.history-card-top')) return '';
    const id = detailIdFromDom();
    if (!id) return '';
    box.dataset.jobId = id;
    addSummarizeControl(box, id, box.querySelector('.detail-card'));
    return id;
  }

  function enhanceAll() {
    document.querySelectorAll('#historyList .history-card[data-id], #historyRunning .history-card[data-id]').forEach(enhanceCard);
    return enhanceDetail();
  }

  function maybeAutoDetail() {
    const params = new URLSearchParams(location.search);
    if (params.get('mode') !== 'history') return;
    const id = enhanceDetail() || params.get('id');
    if (!id) return;
    if (autoTried.has(id)) return;
    const detail = document.getElementById('historyDetail');
    if (!detail || detail.style.display === 'none') return;
    if (!detail.querySelector('.ai-history-summarize')) return;
    runSummarize(id, { auto: true });
  }

  function hookFns() {
    const origLoad = window.loadHistory;
    if (typeof origLoad === 'function' && !origLoad._aiHistory) {
      const wrapped = async function () {
        const r = origLoad.apply(this, arguments);
        try { if (r && typeof r.then === 'function') await r; } catch (e) {}
        enhanceAll();
        return r;
      };
      wrapped._aiHistory = true;
      window.loadHistory = wrapped;
    }
    const origShow = window.showHistoryDetail;
    if (typeof origShow === 'function' && !origShow._aiHistory) {
      const wrapped = async function (id) {
        const r = origShow.apply(this, arguments);
        try { if (r && typeof r.then === 'function') await r; } catch (e) {}
        enhanceDetail();
        maybeAutoDetail();
        return r;
      };
      wrapped._aiHistory = true;
      window.showHistoryDetail = wrapped;
    }
  }

  function isSelfNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return !!(node.closest && (node.closest('.ai-history-box') || node.closest('.ai-history-summarize') || node.classList.contains('ai-history-box') || node.classList.contains('ai-history-summarize')));
  }

  function scheduleEnhance() {
    clearTimeout(enhanceTimer);
    enhanceTimer = setTimeout(function () {
      enhanceAll();
      maybeAutoDetail();
    }, 40);
  }

  function observe() {
    const root = document.getElementById('pageHistory') || document.body;
    const mo = new MutationObserver(function (muts) {
      const relevant = muts.some(function (m) {
        if (isSelfNode(m.target)) return false;
        const added = m.addedNodes || [];
        for (let i = 0; i < added.length; i++) {
          if (!isSelfNode(added[i])) return true;
        }
        const removed = m.removedNodes || [];
        for (let i = 0; i < removed.length; i++) {
          if (!isSelfNode(removed[i])) return true;
        }
        return false;
      });
      if (relevant) scheduleEnhance();
    });
    mo.observe(root, { childList: true, subtree: true });
  }

  function boot() {
    injectStyle();
    hookFns();
    observe();
    enhanceAll();
    maybeAutoDetail();
    document.addEventListener('pt-ai-context', function () {
      enhanceAll();
      maybeAutoDetail();
    });
    window.addEventListener('popstate', function () {
      enhanceAll();
      maybeAutoDetail();
    });
  }

  AI.summarizeHistoryJob = function (id) { return runSummarize(id, { auto: false }); };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
