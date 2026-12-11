'use strict';

// ── Instructor dashboard ─────────────────────────────────────────────────────
// Drives the four stages: setup → collect (live relay into localStorage) →
// analyze (charts + LLM) → digest (revise four conclusions → report).

(function () {
  const $ = (id) => document.getElementById(id);
  const show = (el) => el && el.classList.remove('hidden');
  const hide = (el) => el && el.classList.add('hidden');
  // URL prefix when hosted behind a reverse proxy (injected by the server).
  const BASE = window.BASE_PATH || '';

  const HOSTKEY_LS = 'evaltool:hostkey';
  let meta = null;
  // The instance key unlocks the AI summaries only. It is sent as a bearer token
  // (Authorization: Bearer <key>) on LLM-related calls and kept in localStorage.
  let hostKey = localStorage.getItem(HOSTKEY_LS) || '';
  let hostKeyVerified = false; // confirmed valid against the server this session
  let keyResolver = null;      // resolves the pending key-modal promise, if any
  let current = null; // active session object (mirrors localStorage)
  let socket = null;

  // ── View / step management ──────────────────────────────────────────────────
  const VIEWS = ['setup', 'collect', 'analyze', 'digest'];
  function showView(name) {
    VIEWS.forEach((v) => (v === name ? show($(`view-${v}`)) : hide($(`view-${v}`))));
    const order = VIEWS.indexOf(name);
    document.querySelectorAll('#steps li').forEach((li) => {
      const i = VIEWS.indexOf(li.dataset.step);
      li.classList.toggle('active', i === order);
      li.classList.toggle('done', i < order);
    });
    window.scrollTo(0, 0);
  }

  function ensureShape(s) {
    s.responses = s.responses || [];
    s.analysis = s.analysis || { freeform: null, tap: {} };
    s.analysis.tap = s.analysis.tap || {};
    s.digest = s.digest || { conclusions: {}, note: '', reviewed: {} };
    s.digest.conclusions = s.digest.conclusions || {};
    s.digest.reviewed = s.digest.reviewed || {};
    if (typeof s.digest.lecturer !== 'string') s.digest.lecturer = '';
    return s;
  }
  function saveCurrent() { if (current) window.Store.saveSession(current); }
  function todayISO() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // ── Init ────────────────────────────────────────────────────────────────────
  async function init() {
    try {
      const r = await fetch(BASE + '/api/meta');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      meta = await r.json();
    } catch (e) {
      // Don't silently assume "no key required" — if a request later 403s, the
      // key field is revealed so the user can still recover (see setup submit).
      console.warn('[evaltool] /api/meta failed:', (e && e.message) || e);
      meta = { defaultTerm: '', questionSets: [], hostKeyRequired: false, llmConfigured: false };
    }
    $('f-term').value = meta.defaultTerm || '';
    const sel = $('f-set');
    sel.innerHTML = '';
    (meta.questionSets || []).forEach((qs) => {
      const opt = document.createElement('option');
      opt.value = qs.id;
      opt.textContent = qs.title;
      opt.dataset.desc = qs.description || '';
      sel.appendChild(opt);
    });
    // Pre-select the configured default set (falls back to the first option).
    if (meta.defaultQuestionSetId) sel.value = meta.defaultQuestionSetId;
    const updateDesc = () => {
      const o = sel.options[sel.selectedIndex];
      $('set-desc').textContent = o ? o.dataset.desc || '' : '';
    };
    sel.addEventListener('change', updateDesc);
    updateDesc();

    // The dashboard (setup → collect → analyze → report) is open to everyone.
    // The instance key is requested lazily, only when an AI summary is generated
    // (see ensureLLMKey). A stored key is verified silently on entering analysis.
    if (!meta.llmConfigured) show($('llm-banner'));

    connectSocket();
    wireStaticButtons();
    renderResumeList();
    showView('setup');
  }

  // ── Socket (live relay) ─────────────────────────────────────────────────────
  function connectSocket() {
    socket = io({ path: BASE + '/socket.io' });
    socket.on('connect', maybeAttach);
    socket.on('host-attached', ({ count } = {}) => {
      setCollectStatus(`Verbunden · die Befragung ist aktiv${count ? ` · ${count} am Server gezählt` : ''}.`, 'ok');
    });
    socket.on('host-attach-failed', () => {
      setCollectStatus('Diese Sitzung ist am Server nicht mehr aktiv. Eine neue Sammlung ist nicht möglich; bereits erfasste Antworten bleiben erhalten.', 'warn');
    });
    socket.on('new-response', (resp) => {
      if (!current) return;
      window.Store.addResponse(current.sessionId, resp);
      current = ensureShape(window.Store.loadSession(current.sessionId));
      updateCount();
    });
    socket.on('disconnect', () => {
      if (current && !current.closedAt) setCollectStatus('Verbindung getrennt – versuche erneut zu verbinden …', 'warn');
    });
  }
  function maybeAttach() {
    if (current && !current.closedAt && socket && socket.connected) {
      socket.emit('host-attach', { sessionId: current.sessionId, hostToken: current.hostToken });
    }
  }

  // ── Instance key: unlocks the AI summaries only ───────────────────────────────
  // Sent as `Authorization: Bearer <key>`. Validated with /api/verify-key (no
  // side effects). Required only on LLM-related calls, never for the dashboard.
  async function verifyKey(key) {
    if (!key) return false;
    try {
      const res = await fetch(BASE + '/api/verify-key', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
      });
      return res.ok && Boolean((await res.json()).valid);
    } catch (_) { return false; }
  }

  // True when AI calls may proceed without asking: an open instance, or a key we
  // have already confirmed valid this session.
  function llmUnlocked() { return !meta.hostKeyRequired || hostKeyVerified; }

  // Resolve true once a valid key is available (asking the user if needed), or
  // false if the user dismisses the prompt. Tries a stored key silently first.
  async function ensureLLMKey() {
    if (!meta.hostKeyRequired) return true;
    if (hostKeyVerified) return true;
    if (hostKey && (await verifyKey(hostKey))) { hostKeyVerified = true; return true; }
    return await promptForKey();
  }

  function promptForKey() {
    return new Promise((resolve) => {
      if (keyResolver) { resolve(false); return; } // a prompt is already open
      keyResolver = resolve;
      hide($('hostkey-error'));
      $('f-hostkey').value = '';
      show($('hostkey-modal'));
      $('f-hostkey').focus();
    });
  }
  function closeKeyModal(result) {
    hide($('hostkey-modal'));
    const r = keyResolver; keyResolver = null;
    if (r) r(result);
  }
  async function submitHostKey() {
    const key = $('f-hostkey').value.trim();
    if (!key) { $('hostkey-error').textContent = 'Bitte den Zugangsschlüssel eingeben.'; show($('hostkey-error')); return; }
    $('unlock-btn').disabled = true;
    const ok = await verifyKey(key);
    $('unlock-btn').disabled = false;
    if (ok) {
      hostKey = key;
      hostKeyVerified = true;
      localStorage.setItem(HOSTKEY_LS, key);
      closeKeyModal(true);
    } else {
      $('hostkey-error').textContent = 'Zugangsschlüssel ungültig.';
      show($('hostkey-error'));
      $('f-hostkey').select();
    }
  }
  $('unlock-btn').addEventListener('click', submitHostKey);
  $('unlock-cancel').addEventListener('click', () => closeKeyModal(false));
  $('hostkey-modal').addEventListener('click', (e) => {
    if (e.target === $('hostkey-modal')) closeKeyModal(false); // click the backdrop
  });
  $('f-hostkey').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitHostKey(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeKeyModal(false); }
  });

  // ── Setup: create a session ─────────────────────────────────────────────────
  $('setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    hide($('setup-error'));
    const title = $('f-title').value.trim();
    const term = $('f-term').value.trim();
    const questionSetId = $('f-set').value;
    if (!title) return setupError('Bitte einen Namen für die Lehrveranstaltung angeben.');

    $('create-btn').disabled = true;
    try {
      const res = await fetch(BASE + '/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, term, questionSetId }),
      });
      const data = await res.json();
      if (!res.ok) {
        return setupError(data.error || 'Anlegen fehlgeschlagen.');
      }

      current = ensureShape({
        sessionId: data.sessionId,
        hostToken: data.hostToken,
        title: data.title,
        term: data.term,
        questionSetId,
        questionSetTitle: data.questionSetTitle || '',
        questions: data.questions,
        createdAt: Date.now(),
        closedAt: null,
        responses: [],
      });
      saveCurrent();
      renderCollect();
      showView('collect');
      maybeAttach();
    } catch (err) {
      setupError('Netzwerkfehler beim Anlegen.');
    } finally {
      $('create-btn').disabled = false;
    }
  });
  function setupError(msg) {
    $('setup-error').textContent = msg;
    show($('setup-error'));
  }

  // ── Collect ─────────────────────────────────────────────────────────────────
  function setCollectStatus(msg, kind) {
    const el = $('c-status');
    el.textContent = msg;
    el.className = 'notice' + (kind === 'ok' ? ' ok' : kind === 'warn' ? ' warn' : '');
  }
  async function renderCollect() {
    $('c-title').textContent = current.title;
    $('c-term').textContent = current.term;
    const link = `${window.location.origin}${BASE}/eval/${current.sessionId}`;
    $('c-link').value = link;
    $('open-eval').href = link;
    $('c-qr-link').textContent = link;
    $('c-qr-link').href = link;
    updateCount();
    setCollectStatus('Verbinde …');
    try {
      const { dataUrl } = await fetch(BASE + '/api/qr?data=' + encodeURIComponent(link)).then((r) => r.json());
      $('c-qr').innerHTML = `<img alt="QR-Code zum Teilnahme-Link" src="${dataUrl}" />`;
    } catch (_) { $('c-qr').textContent = ''; }
  }
  function updateCount() {
    const n = current ? current.responses.length : 0;
    $('c-count').textContent = n;
    $('a-count').textContent = n;
  }
  $('copy-link').addEventListener('click', () => {
    navigator.clipboard && navigator.clipboard.writeText($('c-link').value);
  });

  // ── Analyze ─────────────────────────────────────────────────────────────────
  async function showAnalyze() {
    $('a-title').textContent = current.title;
    $('a-meta').textContent =
      `${current.term} · Befragung vom ${window.Report.formatDate(current.closedAt || current.createdAt)}` +
      (current.questionSetTitle ? ` · Fragebogen: ${current.questionSetTitle}` : '');
    updateCount();
    renderLikertCharts();
    // Silently confirm a stored key so returning users get auto-summaries without
    // a prompt; with no key (or a stale one) the summary blocks render locked.
    if (meta.hostKeyRequired && hostKey && !hostKeyVerified) {
      hostKeyVerified = await verifyKey(hostKey);
    }
    renderFreeformSection();
    renderTapSections();
    $('out-conclusions').innerHTML = '';
    showView('analyze');
  }
  function renderLikertCharts() {
    const box = $('likert-charts');
    box.innerHTML = '';
    const likerts = current.questions.filter((q) => q.type === 'likert');
    if (!likerts.length) { box.innerHTML = '<p class="muted small">Keine Likert-Fragen im Fragebogen.</p>'; return; }
    likerts.forEach((q) => window.Charts.renderLikert(box, q, current.responses));
  }

  // LLM output rendering helper
  function renderLLM(container, result) {
    const box = document.createElement('div');
    if (result && result.available) {
      box.className = 'llm-box md';
      // Render the (basic) Markdown the LLM returns — same converter as the
      // report, so on-screen and printed output match. mdToHtml escapes first.
      box.innerHTML = window.Report.mdToHtml(result.text);
    } else {
      box.className = 'llm-box unavailable';
      box.textContent = (result && result.message) || 'LLM not available at present';
    }
    container.innerHTML = '';
    container.appendChild(box);
  }
  function loadingNote(container) {
    container.innerHTML = '<p class="llm-loading">Zusammenfassung wird erstellt …</p>';
  }
  async function callLLM(promptKey, input, system) {
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (hostKey) headers.Authorization = `Bearer ${hostKey}`;
      const res = await fetch(`${BASE}/api/llm/${promptKey}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input, system }),
      });
      if (res.status === 401) {
        // Key missing or stale (e.g. HOST_KEY changed server-side) → force a
        // fresh prompt on the next attempt.
        meta.hostKeyRequired = true;
        hostKeyVerified = false;
        return { available: false, message: 'Zugangsschlüssel ungültig oder fehlend – KI-Funktionen gesperrt.' };
      }
      if (!res.ok) return { available: false, message: 'LLM not available at present' };
      return await res.json();
    } catch (_) {
      return { available: false, message: 'LLM not available at present' };
    }
  }

  // Input compilers
  function answersFor(qid) {
    return (current.responses || [])
      .map((r) => r.answers && r.answers[qid])
      .filter((v) => typeof v === 'string' && v.trim())
      .map((v) => v.trim());
  }
  function compileFreeform() {
    const qs = current.questions.filter((q) => q.type === 'freeform' && !q.tap);
    const blocks = [];
    qs.forEach((q) => {
      const ans = answersFor(q.id);
      if (ans.length) blocks.push(`Frage: ${q.text}\n` + ans.map((a) => `- ${a}`).join('\n'));
    });
    return blocks.join('\n\n');
  }
  function formatTapAnswers(qid) {
    const ans = answersFor(qid);
    return ans.map((a) => `- ${a}`).join('\n');
  }
  function compileAllFeedback() {
    const lines = ['# Likert-Ergebnisse'];
    current.questions.filter((q) => q.type === 'likert').forEach((q) => {
      const s = window.Charts.likertStats(q, current.responses);
      const dist = q.labels.map((l, i) => `${l}=${s.counts[i]}`).join(', ');
      if (q.jar) {
        // JAR scale: the mean is not meaningful (middle = optimum). Report the
        // share at the optimum and tell the model how to read it.
        lines.push(`- ${q.text} [JAR-Skala, mittlere Kategorie = optimal, nicht „höher = besser"]: ` +
          `im Optimum ${window.Charts.pct(s.optimumShare, s.n)}, darunter ${window.Charts.pct(s.belowShare, s.n)}, ` +
          `darüber ${window.Charts.pct(s.aboveShare, s.n)} (n=${s.n}); Verteilung: ${dist}`);
      } else {
        lines.push(`- ${q.text}: Mittelwert ${window.Charts.fmt(s.mean)} (n=${s.n}); Verteilung: ${dist}`);
      }
    });
    lines.push('', '# Freitextantworten');
    current.questions.filter((q) => q.type === 'freeform').forEach((q) => {
      const ans = answersFor(q.id);
      if (ans.length) { lines.push(`## ${q.text}`); ans.forEach((a) => lines.push(`- ${a}`)); }
    });
    return lines.join('\n');
  }

  function freeformResponsesFlat() {
    const out = [];
    current.questions
      .filter((q) => q.type === 'freeform' && !q.tap)
      .forEach((q) => answersFor(q.id).forEach((a) => out.push(a)));
    return out;
  }

  // Shared AI-summary block: shows the submitted responses, an editable prompt,
  // and the result. Auto-triggers on first render; re-runnable with an edited
  // prompt. Caches { prompt, result } so re-renders restore state faithfully.
  function renderSummaryBlock(opts) {
    const { container, title, promptKey, responses, llmInput, getCache, setCache } = opts;
    container.innerHTML = '';
    const block = document.createElement('div');
    block.className = 'summary-block';

    if (title) {
      const h = document.createElement('h3');
      h.textContent = title;
      block.appendChild(h);
    }

    // Submitted responses
    const respHead = document.createElement('div');
    respHead.className = 'small muted';
    respHead.textContent = `Antworten (${responses.length})`;
    block.appendChild(respHead);
    if (responses.length) {
      const ul = document.createElement('ul');
      ul.className = 'resp-list';
      responses.forEach((a) => {
        const li = document.createElement('li');
        li.textContent = a;
        ul.appendChild(li);
      });
      block.appendChild(ul);
    } else {
      const none = document.createElement('p');
      none.className = 'muted small';
      none.textContent = 'Keine Antworten zu dieser Frage.';
      block.appendChild(none);
    }

    // Editable prompt
    const cache = getCache();
    const promptLabel = document.createElement('label');
    promptLabel.textContent = 'Prompt (anpassbar)';
    block.appendChild(promptLabel);
    const promptTa = document.createElement('textarea');
    promptTa.className = 'prompt-area';
    promptTa.rows = 5;
    promptTa.value = (cache && cache.prompt) || (meta.prompts && meta.prompts[promptKey]) || '';
    block.appendChild(promptTa);

    const btnRow = document.createElement('div');
    btnRow.className = 'btn-row';
    btnRow.style.marginTop = '0.4rem';
    const btn = document.createElement('button');
    btn.className = 'secondary';
    btn.type = 'button';
    btn.textContent = 'Zusammenfassung neu erzeugen';
    btnRow.appendChild(btn);
    block.appendChild(btnRow);

    const result = document.createElement('div');
    result.className = 'result';
    block.appendChild(result);
    container.appendChild(block);

    function lockedNote() {
      result.innerHTML = '<p class="muted small">KI-Zusammenfassung durch den Zugangsschlüssel geschützt. ' +
        'Mit „Zusammenfassung neu erzeugen“ geben Sie ihn ein und starten die Auswertung.</p>';
    }
    async function run() {
      if (!responses.length) {
        result.innerHTML = '<p class="muted small">Keine Antworten zu dieser Frage.</p>';
        return;
      }
      if (!(await ensureLLMKey())) { lockedNote(); return; } // user dismissed the prompt
      btn.disabled = true;
      loadingNote(result);
      const res = await callLLM(promptKey, llmInput, promptTa.value.trim());
      renderLLM(result, res);
      setCache({ prompt: promptTa.value, result: res });
      saveCurrent();
      btn.disabled = false;
    }
    btn.addEventListener('click', run);

    // Restore a cached run; otherwise auto-trigger — but only when AI is already
    // unlocked. When a key is still required, show a locked note and wait for a
    // click, so merely entering the analysis view never triggers a prompt.
    if (cache && cache.result) {
      renderLLM(result, cache.result);
    } else if (!responses.length) {
      result.innerHTML = '<p class="muted small">Keine Antworten zu dieser Frage.</p>';
    } else if (llmUnlocked()) {
      run();
    } else {
      lockedNote();
    }
  }

  function renderFreeformSection() {
    renderSummaryBlock({
      container: $('freeform-section'),
      title: null,
      promptKey: 'freeform_summary',
      responses: freeformResponsesFlat(),
      llmInput: compileFreeform(),
      getCache: () => current.analysis.freeform,
      setCache: (v) => { current.analysis.freeform = v; },
    });
  }

  function renderTapSections() {
    const box = $('tap-sections');
    box.innerHTML = '';
    current.questions.filter((q) => q.tap).forEach((q) => {
      const sec = document.createElement('div');
      sec.className = 'card-sub';
      box.appendChild(sec);
      renderSummaryBlock({
        container: sec,
        title: q.text,
        promptKey: q.promptKey,
        responses: answersFor(q.id),
        llmInput: formatTapAnswers(q.id),
        getCache: () => current.analysis.tap[q.id],
        setCache: (v) => { current.analysis.tap[q.id] = v; },
      });
    });
  }

  // Conclusions
  async function runConclusions() {
    if (!(await ensureLLMKey())) return; // the AI drafts need the key
    const out = $('out-conclusions');
    const input = compileAllFeedback();
    const dims = window.Report.DIMENSIONS;
    let any = false;
    for (let i = 0; i < dims.length; i++) {
      out.innerHTML = `<p class="llm-loading">Erzeuge Entwurf ${i + 1}/${dims.length} (${dims[i].title}) …</p>`;
      const r = await callLLM(dims[i].promptKey, input);
      if (r.available) { current.digest.conclusions[dims[i].key] = r.text; any = true; }
      saveCurrent();
    }
    if (!any) {
      out.innerHTML = '<div class="llm-box unavailable">LLM not available at present – bitte verfassen Sie die Schlussfolgerungen manuell.</div>';
    } else {
      out.innerHTML = '';
    }
    renderDigest();
    showView('digest');
  }

  // ── Digest ──────────────────────────────────────────────────────────────────
  function renderDigest() {
    const box = $('digest-fields');
    box.innerHTML = '';
    window.Report.DIMENSIONS.forEach((d, i) => {
      const wrap = document.createElement('div');
      wrap.style.marginBottom = '1rem';

      const lab = document.createElement('label');
      lab.setAttribute('for', `concl-${d.key}`);
      lab.textContent = `${i + 1}. ${d.title}`;
      wrap.appendChild(lab);

      const ta = document.createElement('textarea');
      ta.id = `concl-${d.key}`;
      ta.rows = 4;
      ta.value = current.digest.conclusions[d.key] || '';
      ta.placeholder = 'Schlussfolgerung formulieren …';
      ta.addEventListener('input', () => {
        current.digest.conclusions[d.key] = ta.value;
        saveCurrent();
      });
      wrap.appendChild(ta);

      const rline = document.createElement('div');
      rline.className = 'reviewed-line';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.id = `rev-${d.key}`;
      cb.checked = !!current.digest.reviewed[d.key];
      cb.addEventListener('change', () => {
        current.digest.reviewed[d.key] = cb.checked;
        saveCurrent();
        updateReportButtons();
      });
      const clab = document.createElement('label');
      clab.setAttribute('for', `rev-${d.key}`);
      clab.textContent = 'geprüft und freigegeben';
      rline.appendChild(cb);
      rline.appendChild(clab);
      wrap.appendChild(rline);

      box.appendChild(wrap);
    });

    const lect = $('d-lecturer');
    lect.value = current.digest.lecturer || '';
    lect.oninput = () => { current.digest.lecturer = lect.value; saveCurrent(); updateReportButtons(); };

    const disc = $('d-discussed');
    if (!current.digest.discussedOn) { current.digest.discussedOn = todayISO(); saveCurrent(); }
    disc.value = current.digest.discussedOn;
    disc.onchange = () => { current.digest.discussedOn = disc.value; saveCurrent(); };

    const note = $('d-note');
    note.value = current.digest.note || '';
    note.oninput = () => { current.digest.note = note.value; saveCurrent(); };

    updateReportButtons();
  }
  function updateReportButtons() {
    const allReviewed = window.Report.DIMENSIONS.every((d) => current.digest.reviewed[d.key]);
    const hasLecturer = (current.digest.lecturer || '').trim().length > 0;
    const ready = allReviewed && hasLecturer;
    $('report-open').disabled = !ready;
    $('report-download').disabled = !ready;
  }

  // ── Resume list ─────────────────────────────────────────────────────────────
  function renderResumeList() {
    const list = window.Store.listSessions();
    const card = $('resume-card');
    const ul = $('resume-list');
    ul.innerHTML = '';
    if (!list.length) { card.style.display = 'none'; return; }
    card.style.display = '';
    list.forEach((s) => {
      const li = document.createElement('li');
      li.className = 'session-item';

      const info = document.createElement('div');
      const status = s.closedAt ? 'beendet' : 'offen';
      info.innerHTML = `<strong></strong><div class="tag"></div>`;
      info.querySelector('strong').textContent = s.title || '(ohne Titel)';
      info.querySelector('.tag').textContent =
        `${s.term} · ${s.count} Antwort(en) · ${status} · ${window.Report.formatDate(s.createdAt)}`;

      const actions = document.createElement('div');
      actions.className = 'btn-row';
      actions.style.margin = '0';
      const openBtn = document.createElement('button');
      openBtn.className = 'secondary';
      openBtn.type = 'button';
      openBtn.textContent = s.closedAt ? 'Auswerten' : 'Fortsetzen';
      openBtn.addEventListener('click', () => resumeSession(s.sessionId));
      const delBtn = document.createElement('button');
      delBtn.className = 'secondary';
      delBtn.type = 'button';
      delBtn.textContent = 'Löschen';
      delBtn.addEventListener('click', () => {
        if (confirm(`Evaluation „${s.title}“ und alle lokal gespeicherten Antworten löschen?`)) {
          window.Store.deleteSession(s.sessionId);
          renderResumeList();
        }
      });
      actions.appendChild(openBtn);
      actions.appendChild(delBtn);

      li.appendChild(info);
      li.appendChild(actions);
      ul.appendChild(li);
    });
  }
  function resumeSession(id) {
    const s = window.Store.loadSession(id);
    if (!s) return;
    current = ensureShape(s);
    if (current.closedAt) {
      showAnalyze();
    } else {
      renderCollect();
      showView('collect');
      maybeAttach();
    }
  }

  // ── Static buttons ──────────────────────────────────────────────────────────
  function wireStaticButtons() {
    $('end-btn').addEventListener('click', () => {
      if (!current) return;
      if (socket && socket.connected) socket.emit('host-end', { sessionId: current.sessionId, hostToken: current.hostToken });
      current.closedAt = Date.now();
      saveCurrent();
      showAnalyze();
    });
    $('new-btn').addEventListener('click', () => {
      current = null;
      renderResumeList();
      $('setup-form').reset();
      $('f-term').value = meta.defaultTerm || '';
      showView('setup');
    });
    $('run-conclusions').addEventListener('click', runConclusions);
    $('skip-conclusions').addEventListener('click', () => { renderDigest(); showView('digest'); });
    $('back-analyze').addEventListener('click', () => showAnalyze());
    $('report-open').addEventListener('click', () => window.Report.openReport(current));
    $('report-download').addEventListener('click', () => window.Report.downloadReport(current));
    const csv = () => window.Store.download(window.Store.csvFilename(current), window.Store.toCSV(current), 'text/csv');
    $('csv-btn').addEventListener('click', csv);
    $('csv-btn2').addEventListener('click', csv);
  }

  init();
})();
