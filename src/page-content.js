(() => {
  'use strict';
  if (globalThis.__mlPageController) return;
  globalThis.__mlPageController = true;
  const T = (key, vars) => (globalThis.MLI18N ? globalThis.MLI18N.t(key, vars) : key);
  globalThis.MLI18N && globalThis.MLI18N.get().catch(() => {});
  let job, running = false, paused = false, epoch = 0, panel, statusNode, original = false, boxes = false;
  const layers = new Map();
  const reportsByPage = new Map();
  let originalRegion, reviewDetails, showTranslated = false;
  let controller, resumePending, actionLink, pauseButton, resumeButton, retryButton, counterNode, panelCollapsed = false;
  let stageNodes = [], barFill, metaNode, logNode, checklist, checklistButton, selectedIssue;
  const issueReasons = new Map([
    ['invalid_translation_result', 'panel_issue_invalid_format'],
    ['unreadable_or_pending', 'panel_issue_unreadable'],
    ['text_overflow', 'panel_issue_overflow'],
    ['card_overlap', 'panel_issue_overlap'],
    ['no_text_detected', 'panel_issue_no_text'],
  ]);
  const eventLog = [];
  function logEvent(text) {
    eventLog.unshift({ at: Date.now(), text });
    if (eventLog.length > 30) eventLog.length = 30;
    if (logNode) {
      logNode.replaceChildren();
      for (const entry of eventLog.slice(0, 8)) {
        const line = document.createElement('div');
        const time = document.createElement('time');
        time.textContent = new Date(entry.at).toLocaleTimeString(globalThis.MLI18N ? globalThis.MLI18N.lang : undefined, { hour12: false }) + ' ';
        line.append(time, document.createTextNode(entry.text));
        logNode.append(line);
      }
    }
  }
  const pendingRequests = new Set();
  let saveChain = Promise.resolve(), segmentClock = 0, blockedTimer, autoResumeTimer, showingBlock = false;
  const request = (type, data = {}, signal = controller?.signal) => new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const cancelLocal = () => {
      if (type === 'ML_PREPARE' || type === 'ML_RENDER') chrome.runtime.sendMessage({ type: 'ML_CANCEL', requestId }).catch(() => {});
    };
    let settled = false;
    const finish = (error, value) => {
      if (settled) return; settled = true;
      clearTimeout(timer); signal?.removeEventListener('abort', abort); pendingRequests.delete(requestId);
      if (error) reject(error); else resolve(value);
    };
    const abort = () => { cancelLocal(); finish(new DOMException(T('panel_paused_abort'), 'AbortError')); };
    const translation = type === 'ML_TRANSLATE' || type === 'ML_RETRY_REGION';
    const limit = type === 'ML_PREPARE' ? 180000 : translation ? 300000 : type === 'ML_RENDER' ? 60000 : 15000;
    const timer = setTimeout(() => {
      cancelLocal(); finish(new Error(translation
        ? T('panel_translate_timeout')
        : T('panel_op_timeout')));
    }, limit);
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true }); pendingRequests.add(requestId);
    Promise.resolve().then(() => {
      if (settled) return;
      return chrome.runtime.sendMessage({ type, ...data, requestId });
    }).then(response => {
      if (settled) return;
      if (!response?.ok) finish(Object.assign(new Error(response?.error || T('panel_conn_lost')),
        { code: response?.code, stopJob: response?.stopJob === true, actionUrl: response?.actionUrl, timing: response?.timing, notSent: response?.notSent, retryAt:response?.retryAt, cooldownScope:response?.cooldownScope }));
      else finish(null, response.value);
    }, error => finish(error));
  });
  function controls() {
    if (!pauseButton) return;
    const blocked = !!job?.blocked, finished = job?.state === 'finished' && !running;
    statusNode.hidden = panelCollapsed && !blocked;
    pauseButton.hidden = !running || paused || blocked || finished;
    resumeButton.hidden = running && !paused && !blocked || finished;
    retryButton.hidden = !blocked && !(job?.pages || []).some(p => p.state === 'error' || p.state === 'review' && p.issues?.some(issue => issue.reason === 'unreadable_or_pending'));
    retryButton.disabled = Number(job?.blocked?.retryAt || 0) > Date.now();
    const phase = job?.state === 'paused' ? T('panel_phase_paused') : blocked ? T('panel_phase_action') : finished ? T('panel_phase_done') :
      ({ detecting: T('panel_phase_detecting'), translating: T('panel_phase_translating'), rendering: T('panel_phase_rendering') })[((job?.pages || []).find(p => ['detecting', 'translating', 'rendering'].includes(p.state)) || {}).state] || T('panel_phase_running');
    counterNode.textContent = job ? `${phase} · ${job.pages.filter(p => ['done', 'review', 'error'].includes(p.state)).length}/${job.pages.length} · ${T('panel_calls', { n: job.providerCalls || 0 })}` : T('panel_preparing');
    renderStages();
  }
  function renderStages() {
    if (!stageNodes.length) return;
    const pages = job?.pages || [], total = pages.length;
    const values = [pages.filter(p => p.imageId).length,
      pages.filter(p => (p.translated || 0) > 0 || ['done', 'review'].includes(p.state)).length,
      pages.filter(p => ['done', 'review'].includes(p.state)).length];
    const activeIndex = !total ? -1 : values[0] < total ? 0 : values[1] < total ? 1 : values[2] < total ? 2 : -1;
    stageNodes.forEach((s, i) => {
      s.count.textContent = total ? `${values[i]}/${total}` : '–';
      s.pill.classList.toggle('done', total > 0 && values[i] >= total);
      s.pill.classList.toggle('active', i === activeIndex && running);
    });
    if (barFill) barFill.style.width = total ? Math.round(100 * values[2] / total) + '%' : '0%';
    if (metaNode) metaNode.textContent = job?.config ? `${job.config.provider} / ${job.config.model} · ${T('panel_scope_counts', {
      found: (job.discovery?.imageCount ?? total) + (job.discovery?.partial ? '+' : ''),
      cached: pages.filter(p => p.cacheComplete && ['done', 'review'].includes(p.state)).length,
      processed: values[2],
    })}` : '';
  }
  function clearBlockNotice() {
    if (blockedTimer) { globalThis.clearInterval?.(blockedTimer); blockedTimer = null; }
    if (autoResumeTimer) { clearTimeout(autoResumeTimer); autoResumeTimer = null; }
    showingBlock = false;
  }
  const status = text => {
    if (showingBlock) return;
    ensurePanel(); statusNode.textContent = text; actionLink.hidden = true; controls();
  };
  const blockedStatus = error => {
    clearBlockNotice();
    status(T('panel_scan_stopped') + '\n' + error.message);
    showingBlock = true;
    const allowed = ['https://openrouter.ai/settings/preferences', 'https://openrouter.ai/settings/privacy'];
    actionLink.hidden = !allowed.includes(error.actionUrl); if (!actionLink.hidden) actionLink.href = error.actionUrl;
    if (error.retryAt > Date.now()) {
      const base=statusNode.textContent;
      const auto = ['GEMINI_BUDGET_EXHAUSTED', 'GEMINI_MODEL_FALLBACK', 'PROVIDER_OVERLOADED', 'PROVIDER_UNAVAILABLE', 'PROVIDER_RATE_LIMITED', 'PROVIDER_COOLDOWN'].includes(error.code);
      const tick=()=>{ const seconds=Math.max(0,Math.ceil((error.retryAt-Date.now())/1000));
        statusNode.textContent=base+'\n'+(seconds ? T('panel_retry_in', { seconds }) : auto ? T('panel_auto_continue') : T('panel_no_auto')); controls();
        if (!seconds && blockedTimer) { globalThis.clearInterval?.(blockedTimer); blockedTimer=null; }
      }; tick(); blockedTimer=globalThis.setInterval?.(tick,1000);
      if (auto) {
        const token = epoch; logEvent(T('panel_wait_limit'));
        const resumeWhenReady = () => {
          if (token !== epoch || paused || job?.state !== 'blocked') return;
          const remaining = error.retryAt - Date.now();
          if (remaining > 0 || running) autoResumeTimer = setTimeout(resumeWhenReady, Math.min(Math.max(100, remaining), 2147483647));
          else start({ resume: true, retry: true }).catch(() => {});
        };
        resumeWhenReady();
      }
    }
  };
  function revealIssue(page, issue) {
    const img = elementFor(page.source);
    if (!img?.isConnected) throw new Error(T('panel_image_changed'));
    selectedIssue = issue?.regionId ? { source: page.source, regionId: issue.regionId } : null;
    synchronize();
    const layer = layers.get(page.source);
    const marker = issue?.regionId ? layer?.markers.get(issue.regionId) : null;
    if (marker && !layer.root.hidden) {
      marker.scrollIntoView({ block: 'center', inline: 'nearest' });
      return;
    }
    const y = issue?.textBox?.[1];
    if (Number.isFinite(y) && y > 0 && img.naturalHeight > 0) {
      img.scrollIntoView({ block: 'start', inline: 'nearest' });
      window.scrollBy(0, Math.min(y / img.naturalHeight, 1) * img.getBoundingClientRect().height - innerHeight / 2);
    } else img.scrollIntoView({ block: 'center', inline: 'nearest' });
  }
  const regionPayload = (page, regionId) => ({ jobId: job.id, source: page.source, imageId: page.imageId, regionId });
  function effectiveTranslations(page) {
    const entries = new Map((page.translations || []).map(region => [region.regionId, region]));
    for (const [regionId, translatedText] of Object.entries(page.edits || {})) {
      if (typeof translatedText === 'string') entries.set(regionId, { ...entries.get(regionId), regionId, translatedText, status: 'translated', validationError: undefined });
    }
    return [...entries.values()];
  }
  async function renderReviewedPage(page, report) {
    const activeJob = job;
    const result = await request('ML_RENDER', { source: page.source, report, translations: effectiveTranslations(page), minFont: 12, style: 'card' }, null);
    if (activeJob !== job || reportsByPage.get(page) !== report || !elementFor(page.source)) return;
    if (!panel?.isConnected) { await save(null); return; }
    draw(page.source, report, result);
    page.translated = result.patches.length; page.issues = result.issues;
    if (!page.error) page.state = result.issues.length ? 'review' : 'done';
    await save(null); controls();
  }
  function reviewButton(parent, label, action) {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = T(label);
    button.onclick = action; parent.append(button);
    return button;
  }
  function revealFullText(text, trigger) {
    const modal = document.createElement('dialog'), value = document.createElement('p');
    modal.className = 'review-text'; modal.setAttribute('aria-label', T('review_full'));
    value.textContent = text; modal.append(value);
    const close = reviewButton(modal, 'panel_close', () => modal.close());
    modal.addEventListener('close', () => { modal.remove(); trigger.focus(); }, { once: true });
    reviewDetails.append(modal); modal.showModal(); close.focus();
  }
  async function glossaryEditor(container, originalText, translatedText) {
    const { series } = await request('ML_GLOSSARY_GET', {}, null);
    if (!series) throw new Error(T('review_series_needed'));
    const form = document.createElement('form'), feedback = document.createElement('div');
    feedback.setAttribute('role', 'status');
    const seriesLabel = document.createElement('div'); seriesLabel.textContent = T('review_series', { series });
    form.append(seriesLabel);
    const addField = (key, value) => {
      const label = document.createElement('label'), input = document.createElement('input');
      label.textContent = T(key); input.value = value; input.required = true; input.maxLength = 300;
      label.append(input); form.append(label); return input;
    };
    const term = addField('review_source', originalText), translation = addField('review_translation', translatedText);
    const submit = document.createElement('button');
    submit.type = 'submit'; submit.textContent = T('review_save');
    let conflict;
    form.onsubmit = async event => {
      event.preventDefault(); submit.disabled = true;
      try {
        const selected = { series, term: term.value, translation: translation.value };
        if (conflict?.term === selected.term && conflict.translation === selected.translation) selected.expectedTranslation = conflict.previous;
        const result = await request('ML_GLOSSARY_ADD', selected, null);
        conflict = result.status === 'conflict' ? { ...selected, previous: result.previous } : null;
        feedback.textContent = conflict ? T('review_glossary_conflict', { previous: result.previous ?? '—' }) : T('review_saved');
        submit.textContent = T(conflict ? 'review_replace' : 'review_save');
      } catch (error) { feedback.textContent = error.message; }
      finally { submit.disabled = false; }
    };
    form.addEventListener('input', () => { conflict = null; feedback.textContent = ''; submit.textContent = T('review_save'); });
    form.append(submit, feedback); container.replaceChildren(form); term.focus();
  }
  function showRegionDetails(page, issue) {
    originalRegion = null; synchronize(); reviewDetails.replaceChildren();
    const report = reportsByPage.get(page);
    if (!issue.regionId || !report) {
      if (issue.translatedText) reviewButton(reviewDetails, 'review_full', event => revealFullText(issue.translatedText, event.currentTarget));
      return;
    }
    const regionId = issue.regionId, payload = regionPayload(page, regionId);
    const base = (page.translations || []).find(region => region.regionId === regionId);
    const translation = page.edits?.[regionId] || base?.translatedText || issue.translatedText || '';
    const model = document.createElement('div'), feedback = document.createElement('div');
    model.textContent = `${job.config.provider} / ${job.config.model}`;
    feedback.setAttribute('role', 'status');
    const editorLabel = document.createElement('label'), editor = document.createElement('textarea');
    editorLabel.textContent = T('review_translation'); editor.value = translation; editor.maxLength = 10000;
    editorLabel.append(editor);
    const glossary = document.createElement('div');
    const run = async (button, task, refresh = true) => {
      if (running || reviewDetails.dataset.busy) return;
      reviewDetails.dataset.busy = '1'; button.disabled = true; feedback.textContent = '';
      const activeJob = job, selected = selectedIssue;
      try {
        await task(activeJob);
        if (refresh && activeJob === job && selectedIssue === selected && panel.isConnected && !checklist.hidden) {
          renderChecklist();
          showRegionDetails(page, { ...issue, translatedText: '' });
          reviewDetails.querySelector?.('textarea')?.focus();
        }
      } catch (error) { feedback.textContent = error.message; }
      finally { delete reviewDetails.dataset.busy; button.disabled = false; }
    };
    if (base?.sourceText) {
      const source = document.createElement('p'); source.textContent = base.sourceText; reviewDetails.append(source);
    }
    reviewDetails.append(model);
    if (translation) reviewButton(reviewDetails, 'review_full', event => revealFullText(translation, event.currentTarget));
    if (layers.get(page.source)?.patches.has(regionId)) {
      const toggle = reviewButton(reviewDetails, 'review_original', () => {
        originalRegion = originalRegion ? null : { source: page.source, regionId };
        toggle.setAttribute('aria-pressed', String(Boolean(originalRegion))); synchronize();
      });
      toggle.setAttribute('aria-pressed', 'false');
    }
    reviewDetails.append(editorLabel);
    reviewButton(reviewDetails, 'review_save', event => run(event.currentTarget, async activeJob => {
      page.edits = await request('ML_REGION_EDIT', { ...payload, text: editor.value }, null);
      if (activeJob === job) await renderReviewedPage(page, report);
    })).disabled = running;
    if (Object.hasOwn(page.edits || {}, regionId)) reviewButton(reviewDetails, 'review_reset', event => run(event.currentTarget, async activeJob => {
      page.edits = await request('ML_REGION_EDIT', { ...payload, text: null }, null);
      if (activeJob === job) await renderReviewedPage(page, report);
    })).disabled = running;
    const region = report.regions.find(item => item.regionId === regionId);
    if (region && !region.needsReview) reviewButton(reviewDetails, 'review_retry', event => run(event.currentTarget, async activeJob => {
      let result;
      try { result = await request('ML_RETRY_REGION', payload, null); }
      catch (error) {
        activeJob.providerCalls = (activeJob.providerCalls || 0) + (error.timing?.providerCalls || 0);
        if (activeJob === job) { controls(); await save(null).catch(() => {}); }
        throw error;
      }
      activeJob.providerCalls = (activeJob.providerCalls || 0) + (result.timing?.providerCalls || 0);
      page.translations = [...(page.translations || []).filter(item => item.regionId !== regionId), ...result.regions];
      if (activeJob === job) await renderReviewedPage(page, report);
    })).disabled = running;
    else {
      const note = document.createElement('p'); note.textContent = T('review_crop_unavailable'); reviewDetails.append(note);
    }
    reviewButton(reviewDetails, 'review_glossary', event => run(event.currentTarget, () => glossaryEditor(glossary, base?.sourceText || '', editor.value), false)).disabled = running;
    reviewDetails.append(glossary, feedback);
  }
  function renderChecklist() {
    if (checklist.hidden) return;
    checklist.replaceChildren();
    const rows = document.createElement('ul'), reviewNotice = document.createElement('div');
    reviewNotice.setAttribute('role', 'status');
    const add = (text, detail, action) => {
      const row = document.createElement('li'), target = document.createElement('button');
      target.type = 'button';
      target.textContent = text;
      target.onclick = () => {
        try { action(); }
        catch (error) { reviewNotice.textContent = error.message; return; }
        reviewNotice.textContent = '';
      };
      row.append(target);
      if (detail) {
        const note = document.createElement('span'); note.textContent = detail; row.append(note);
      }
      rows.append(row);
    };
    let count = 0;
    const translated = document.createElement('label'), toggle = document.createElement('input');
    toggle.type = 'checkbox'; toggle.checked = showTranslated;
    toggle.onchange = () => { showTranslated = toggle.checked; renderChecklist(); checklist.querySelector?.('input')?.focus(); };
    translated.append(toggle, document.createTextNode(T('review_show_translated')));
    checklist.append(translated);
    for (const [index, page] of (job?.pages || []).entries()) {
      if (page.error) {
        add(T('panel_image_error_line', { index: index + 1, error: page.error }), '', () => revealIssue(page));
        count++;
      }
      for (const issue of page.issues || []) {
        const y = Math.round(issue.textBox?.[1] || 0);
        const reason = T(issueReasons.get(issue.reason) || 'panel_issue_unverified');
        add(T('panel_issue_line', { index: index + 1, y, reason }), '', () => { revealIssue(page, issue); showRegionDetails(page, issue); });
        count++;
      }
      if (showTranslated) for (const region of reportsByPage.get(page)?.regions || []) {
        if (!layers.get(page.source)?.patches.has(region.regionId)) continue;
        add(T('panel_issue_line', { index: index + 1, y: Math.round(region.textBox[1]), reason: T('review_translated') }), '',
          () => { revealIssue(page, region); showRegionDetails(page, region); });
        count++;
      }
    }
    if (count) checklist.append(rows, reviewNotice);
    else checklist.append(document.createTextNode(T('panel_no_issues')));
  }
  function ensurePanel() {
    if (panel?.isConnected) return;
    panelCollapsed = false;
    panel = document.createElement('div'); panel.dataset.mangalensUi = 'page';
    panel.style.cssText = 'position:fixed!important;left:12px!important;top:12px!important;z-index:2147483646!important;width:340px!important;max-width:calc(100vw - 24px)!important';
    const shadow = panel.attachShadow({ mode: 'closed' }), style = document.createElement('style');
    style.textContent = ':host{all:initial}[hidden]{display:none!important}section{font:13px/1.5 system-ui,Arial;color:#eef2fa;background:linear-gradient(180deg,#1e2431,#161b25);border:1px solid #3a465e;border-radius:14px;padding:12px;box-shadow:0 8px 28px #0008}header{display:flex;align-items:center;gap:8px}header strong{font-size:14px;flex:1;letter-spacing:.2px}header span{color:#9ba8be;font-size:11px;font-variant-numeric:tabular-nums}.stages{display:flex;gap:6px;margin:10px 0 6px}.stage{flex:1;font-size:11px;color:#8d99ae;background:#202839;border:1px solid #33405a;border-radius:8px;padding:5px 4px;text-align:center;white-space:nowrap;overflow:hidden}.stage b{display:block;font-size:11px;font-variant-numeric:tabular-nums}.stage.done{color:#7fe0a8;border-color:#2f6b4c;background:#1c2f26}.stage.active{color:#fff;border-color:#6b9cff;background:#25324d;box-shadow:0 0 0 1px #6b9cff55}.bar{height:6px;border-radius:4px;background:#242d40;overflow:hidden;margin:2px 0 4px}.bar i{display:block;height:100%;border-radius:4px;background:linear-gradient(90deg,#6b9cff,#57d998);transition:width .3s}.meta{font-size:11px;color:#9ba8be;margin:2px 0 0;font-variant-numeric:tabular-nums}button{font:12px system-ui,Arial;margin:3px;padding:7px 10px;color:#eef2fa;background:#222836;border:1px solid #3c4b65;border-radius:8px;cursor:pointer}button:focus-visible,summary:focus-visible,a:focus-visible{outline:2px solid #6b9cff;outline-offset:2px}button:hover{background:#304366}button:disabled{opacity:.45;cursor:default}p{max-height:120px;overflow:auto;overflow-wrap:anywhere;white-space:pre-wrap;margin:10px 0;color:#c4cfe1}.log{font:11px/1.6 ui-monospace,Consolas,monospace;color:#a9b6cc;background:#141924;border:1px solid #2b3549;border-radius:8px;padding:8px;max-height:132px;overflow:auto;white-space:pre-wrap;margin:6px 0}.log time{color:#66748c}details{border-top:1px solid #303849;margin-top:8px;padding-top:8px}summary{cursor:pointer;color:#9fb9e4}';
    style.textContent += '.checklist{max-height:min(32vh,180px);overflow:auto;margin:6px 0;color:#c4cfe1}.checklist ul{list-style:none;margin:0;padding:0}.checklist button{text-align:start;display:block;width:calc(100% - 6px);overflow-wrap:anywhere}.checklist li span{display:block;padding:0 8px 4px;white-space:pre-wrap;overflow-wrap:anywhere}';
    style.textContent += '.review-details{max-height:min(35vh,260px);overflow:auto;color:#c4cfe1}.review-details label{display:block;margin:6px 0}.review-details input,.review-details textarea{box-sizing:border-box;width:100%;font:inherit;color:#eef2fa;background:#141924;border:1px solid #3c4b65;border-radius:5px;padding:6px}.review-details textarea{resize:vertical;min-height:64px}.review-text{box-sizing:border-box;width:min(620px,calc(100vw - 32px));max-height:80vh;padding:18px;background:#1e2431;color:#eef2fa;border:1px solid #3c4b65;border-radius:10px}.review-text p{max-height:60vh}.review-text::backdrop{background:#0008}section{max-height:calc(100vh - 48px);overflow:auto}';
    const section = document.createElement('section'), title = document.createElement('strong'); title.textContent = 'MangaLens';
    const header = document.createElement('header'); const fold = document.createElement('button'); fold.textContent = '−'; fold.setAttribute('aria-label', T('panel_collapse')); fold.setAttribute('aria-expanded', 'true');
    counterNode = document.createElement('span'); counterNode.textContent = T('panel_preparing'); header.append(title, counterNode, fold);
    const stageRow = document.createElement('div'); stageRow.className = 'stages'; stageNodes = [];
    for (const label of [T('panel_tab_scan'), T('panel_tab_translate'), T('panel_tab_render')]) {
      const pill = document.createElement('div'); pill.className = 'stage';
      const name = document.createElement('span'); name.textContent = label;
      const count = document.createElement('b'); count.textContent = '–';
      pill.append(name, count); stageRow.append(pill); stageNodes.push({ pill, count });
    }
    const bar = document.createElement('div'); bar.className = 'bar'; barFill = document.createElement('i'); barFill.style.width = '0%'; bar.append(barFill);
    metaNode = document.createElement('p'); metaNode.className = 'meta';
    statusNode = document.createElement('p'); statusNode.setAttribute('role', 'status');
    section.append(header, stageRow, bar, metaNode, statusNode);
    actionLink = document.createElement('a'); actionLink.textContent = T('panel_open_router_settings');
    actionLink.href = 'https://openrouter.ai/settings/preferences'; actionLink.target = '_blank'; actionLink.rel = 'noopener noreferrer';
    actionLink.style.cssText = 'color:#b7ccff;margin:8px 0'; actionLink.hidden = true; section.append(actionLink);
    const body = document.createElement('div'); section.append(body);
    const button = (text, action, parent = body) => { const b = document.createElement('button'); b.textContent = text; b.onclick = () => Promise.resolve().then(action).catch(e => status(e.message)); parent.append(b); return b; };
    pauseButton = button(T('panel_pause'), pause); resumeButton = button(T('panel_resume'), () => start({ resume: true }));
    retryButton = button(T('retry_failures'), () => start({ resume: true, retry: true, retryUnreadable: true }));
    const stream = document.createElement('details'), streamSummary = document.createElement('summary'); streamSummary.textContent = T('panel_live');
    logNode = document.createElement('div'); logNode.className = 'log'; logNode.textContent = T('panel_no_events');
    stream.append(streamSummary, logNode); body.append(stream);
    const tools = document.createElement('details'), summary = document.createElement('summary'); summary.textContent = T('panel_tools'); tools.append(summary); body.append(tools);
    fold.onclick = () => { body.hidden = !body.hidden; panelCollapsed = body.hidden; controls(); fold.textContent = body.hidden ? '+' : '−'; fold.setAttribute('aria-expanded', String(!body.hidden)); fold.setAttribute('aria-label', body.hidden ? T('panel_expand') : T('panel_collapse')); };
    button(T('panel_toggle_original'), () => { original = !original; synchronize(); }, tools);
    button(T('panel_toggle_boxes'), () => { boxes = !boxes; synchronize(); }, tools);
    checklistButton = button(T('panel_checklist'), () => {
      checklist.hidden = !checklist.hidden;
      reviewDetails.hidden = checklist.hidden;
      if (checklist.hidden) { originalRegion = null; reviewDetails.replaceChildren(); synchronize(); }
      checklistButton.setAttribute('aria-expanded', String(!checklist.hidden));
      renderChecklist();
    }, tools);
    checklistButton.setAttribute('aria-expanded', 'false');
    checklistButton.setAttribute('aria-controls', 'mangalens-checklist');
    checklist = document.createElement('div'); checklist.id = 'mangalens-checklist'; checklist.className = 'checklist'; checklist.hidden = true; tools.append(checklist);
    reviewDetails = document.createElement('div'); reviewDetails.className = 'review-details'; reviewDetails.hidden = true; tools.append(reviewDetails);
    const diagnostics = document.createElement('p');
    diagnostics.hidden = true;
    button(T('panel_diag'), async () => {
      const groups = job?.metrics?.groups || [], summary = {
        model: job?.config?.model, provider: job?.config?.provider, providerCalls: job?.providerCalls || 0,
        issueReasons: {}, failedGroups: {}, elapsedMs: (job?.elapsedMs || 0) + (segmentClock ? performance.now() - segmentClock : 0),
        images: job?.pages?.length || 0, cards: job?.pages?.reduce((n,p)=>n+(p.translated||0),0) || 0,
        imageTimings: (job?.pages || []).flatMap((p, i) => p.timing ? [{ image: i + 1, ...p.timing }] : []),
        errors: (job?.pages || []).map((p,index)=>p.error ? {image:index+1,message:p.error} : null).filter(Boolean),
        groups: groups.map(g=>({groupId:g.groupId,regions:g.regions || g.regionCount,queueMs:g.queueMs,providerMs:g.providerMs,wallMs:g.wallMs,concurrency:g.concurrency,cached:g.cached,failed:g.failed,code:g.code}))
      };
      for (const p of job?.pages || []) for (const issue of p.issues || []) summary.issueReasons[issue.reason || T('panel_unknown')] = (summary.issueReasons[issue.reason || T('panel_unknown')] || 0) + 1;
      for (const g of groups) if (g.failed) summary.failedGroups[g.code || T('panel_unknown')] = (summary.failedGroups[g.code || T('panel_unknown')] || 0) + 1;
      const text = JSON.stringify(summary, null, 2); diagnostics.textContent = text; diagnostics.hidden = false;
      try { await navigator.clipboard.writeText(text); } catch { /* Summary remains selectable in the panel. */ }
    }, tools);
    tools.append(diagnostics);
    button(T('panel_close'), () => {
      if (running || showingBlock) pause();
      panel.remove();
      selectedIssue = null;
      originalRegion = null;
      for (const entry of layers.values()) entry.root.remove();
      layers.clear();
    }, tools);
    shadow.append(style, section); document.documentElement.append(panel);
  }
  async function save(signal = controller?.signal) { if (job) { job.updatedAt = Date.now(); const snapshot = structuredClone(job); snapshot.pages?.forEach(p => { delete p.translations; delete p.edits; }); const task = saveChain.catch(() => {}).then(() => request('ML_JOB_SAVE', { job: snapshot }, signal)); saveChain = task; await task; } }
  function pause() {
    clearBlockNotice();
    logEvent(T('panel_paused_log'));
    if (job && segmentClock) { job.elapsedMs = (job.elapsedMs || 0) + performance.now() - segmentClock; segmentClock = 0; }
    paused = true; epoch++; resumePending = null; controller?.abort();
    if (job?.id) chrome.runtime.sendMessage({ type: 'ML_JOB_CONTROL', jobId: job.id, paused: true }).catch(() => {});
    if (job) { job.state = 'paused'; save(null).catch(() => {}); }
    status(T('panel_paused_desc'));
  }
  const alive = token => { if (paused || token !== epoch) throw new DOMException(T('panel_paused_abort'), 'AbortError'); };
  function candidates() {
    return [...document.images].filter(img => !img.closest('[data-mangalens-ui]') && !img.dataset.mlPagePatch &&
      (img.naturalWidth >= 400 || img.getBoundingClientRect().width >= 350) &&
      (img.naturalHeight >= 300 || img.getBoundingClientRect().height >= 300));
  }
  function viewportAnchor(images) {
    const ranked = images.map(img => {
      const bounds = img.getBoundingClientRect();
      const width = Math.max(0, Math.min(bounds.right, innerWidth) - Math.max(bounds.left, 0));
      const height = Math.max(0, Math.min(bounds.bottom, innerHeight) - Math.max(bounds.top, 0));
      return { img, area: width * height };
    }).filter(entry => entry.area > 0).sort((a, b) => b.area - a.area);
    if (!ranked.length) throw new Error(T('panel_no_manga_images'));
    if (ranked[1]?.area >= ranked[0].area * .99) throw new Error(T('panel_scope_ambiguous'));
    return ranked[0].img;
  }
  async function discover(token, scope) {
    const initial = { left: scrollX, top: scrollY, behavior: 'instant' };
    const chapter = location.href.split('#')[0];
    const anchor = scope === 'all' ? null : viewportAnchor(candidates());
    const anchorTop = anchor ? anchor.getBoundingClientRect().top + scrollY : 0;
    let lastHeight = 0, stable = 0, partial = false;
    const found = new Map();
    const collect = images => {
      for (const img of images) {
        const source = img.currentSrc || img.src;
        if (!/^https?:/.test(source || '')) continue;
        if (!found.has(source)) found.set(source, new Set());
        found.get(source).add(img);
      }
    };
    if (scope === 'current') {
      let timer;
      try { if (!anchor.complete) await Promise.race([anchor.decode().catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, 3000); })]); }
      finally { clearTimeout(timer); }
      alive(token);
      if (location.href.split('#')[0] !== chapter) throw new Error(T('panel_image_changed'));
      collect([anchor]);
    } else {
      try {
        if (scope === 'all' && initial.top !== 0) window.scrollTo({ ...initial, top: 0 });
        // Bounded lazy-load scan. Stay on this chapter and allow images to settle.
        for (let step = 0; step < 120; step++) {
          alive(token);
          if (location.href.split('#')[0] !== chapter) throw new Error(T('panel_image_changed'));
          const images = candidates();
          const startIndex = anchor ? images.indexOf(anchor) : 0;
          collect(startIndex >= 0 ? images.slice(startIndex) : images.filter(img => img.getBoundingClientRect().top + scrollY >= anchorTop));
          const height = document.documentElement.scrollHeight;
          const atBottom = scrollY + innerHeight >= height - 4;
          stable = atBottom && height === lastHeight ? stable + 1 : 0;
          if (stable >= 3) break;
          lastHeight = height;
          if (!atBottom) window.scrollBy({ top: Math.max(300, innerHeight * .8), behavior: 'instant' });
          await new Promise(resolve => setTimeout(resolve, atBottom ? 160 : 40));
        }
        partial = stable < 3;
      } finally { if (location.href.split('#')[0] === chapter) window.scrollTo(initial); }
    }
    if (!found.size) throw new Error(T('panel_no_manga_images'));
    return { pages: [...found.keys()].map(source => ({ source, state: 'queued' })),
      discovery: { imageCount: [...found.values()].reduce((n, images) => n + images.size, 0), partial } };
  }
  function elementFor(source) {
    for (const img of document.images) if ((img.currentSrc || img.src) === source) return img;
  }
  function synchronize() {
    if (!layers.size) return;
    // Rebuild once per frame so lazy loading and replaced nodes are picked up.
    const images = new Map();
    for (const img of document.images) {
      const source = img.currentSrc || img.src;
      if (layers.has(source) && !images.has(source)) images.set(source, img);
      if (images.size === layers.size) break;
    }
    for (const [source, entry] of layers) {
      const warn = message => { entry.geometryError = message; if (entry.lastWarning !== message) { entry.lastWarning = message; status(message + T('panel_original_kept')); } };
      const img = images.get(source);
      if (!img?.isConnected) { entry.root.hidden = true; continue; }
      const r = img.getBoundingClientRect(), css = getComputedStyle(img), matrix = css.transform;
      if (!r.width || !r.height) { entry.root.hidden = true; continue; }
      // Rotation/skew/perspective needs a matrix-aware fixture; refuse guessed alignment.
      const transform = matrix === 'none' ? null : new DOMMatrixReadOnly(matrix);
      if (transform && (!transform.is2D || Math.abs(transform.b) > .0001 || Math.abs(transform.c) > .0001 || transform.a <= 0 || transform.d <= 0)) {
        entry.root.hidden = true; warn(T('panel_geom_rotate')); continue;
      }
      if (img.naturalWidth !== entry.width || img.naturalHeight !== entry.height) { entry.root.hidden = true; warn(T('panel_geom_resize')); continue; }
      const sx = r.width / (img.offsetWidth || r.width), sy = r.height / (img.offsetHeight || r.height);
      const insetLeft = (parseFloat(css.borderLeftWidth) + parseFloat(css.paddingLeft)) * sx;
      const insetTop = (parseFloat(css.borderTopWidth) + parseFloat(css.paddingTop)) * sy;
      const cw = r.width - insetLeft - (parseFloat(css.borderRightWidth) + parseFloat(css.paddingRight)) * sx;
      const ch = r.height - insetTop - (parseFloat(css.borderBottomWidth) + parseFloat(css.paddingBottom)) * sy;
      let width = cw, height = ch;
      if (css.objectFit === 'contain' || css.objectFit === 'cover' || css.objectFit === 'scale-down' || css.objectFit === 'none') {
        let scale = css.objectFit === 'cover' ? Math.max(cw / entry.width, ch / entry.height) : Math.min(cw / entry.width, ch / entry.height);
        if (css.objectFit === 'none') scale = 1;
        if (css.objectFit === 'scale-down') scale = Math.min(1, scale);
        width = entry.width * scale; height = entry.height * scale;
      }
      const positions = css.objectPosition.split(/\s+/);
      const offset = (value, remaining) => value.endsWith('%') ? remaining * parseFloat(value) / 100 : value.endsWith('px') ? parseFloat(value) : null;
      const px = offset(positions[0], cw - width), py = offset(positions[1] || '50%', ch - height);
      if (px === null || py === null) { entry.root.hidden = true; warn(T('panel_geom_position')); continue; }
      entry.geometryError = null;
      if (entry.root.hidden !== original) entry.root.hidden = original;
      const left = r.left + scrollX + insetLeft, top = r.top + scrollY + insetTop;
      const g = entry.geometry;
      if (!g || g.left !== left || g.top !== top || g.cw !== cw || g.ch !== ch) {
        entry.root.style.cssText = `position:absolute!important;pointer-events:none!important;z-index:2147483000!important;overflow:hidden!important;left:${left}px!important;top:${top}px!important;width:${cw}px!important;height:${ch}px!important;`;
      }
      if (!g || g.px !== px || g.py !== py || g.width !== width || g.height !== height) {
        entry.inner.style.cssText = `position:absolute;left:${px}px;top:${py}px;width:${width}px;height:${height}px`;
      }
      entry.geometry = { left, top, cw, ch, px, py, width, height };
      if (entry.visibility && entry.visibility.boxes === boxes && entry.visibility.selected === selectedIssue && entry.visibility.region === originalRegion) continue;
      entry.visibility = { boxes, selected: selectedIssue, region: originalRegion };
      for (const [id, patch] of entry.patches) patch.hidden = originalRegion?.source === source && originalRegion.regionId === id;
      for (const [id, marker] of entry.markers) {
        const selected = selectedIssue?.source === source && selectedIssue.regionId === id;
        marker.hidden = !boxes && !selected;
        marker.style.outline = selected ? '2px solid #ff9b40' : '';
      }
    }
  }
  function draw(source, report, result) {
    const previous = layers.get(source); previous?.root.remove();
    const root = document.createElement('div'); root.dataset.mangalensUi = 'layer';
    const shadow = root.attachShadow({ mode: 'closed' }), inner = document.createElement('div'); shadow.append(inner);
    const position = (el, b) => { el.style.cssText = `position:absolute;left:${b[0] / report.width * 100}%;top:${b[1] / report.height * 100}%;width:${(b[2] - b[0]) / report.width * 100}%;height:${(b[3] - b[1]) / report.height * 100}%;box-sizing:border-box;`; };
    const patches = new Map();
    for (const patch of result.patches) {
      const image = document.createElement('img'); image.src = patch.dataUrl; image.alt = ''; image.dataset.mlPagePatch = '1'; position(image, patch.box); inner.append(image);
      patches.set(patch.regionId, image);
    }
    const markers = new Map();
    for (const region of report.regions) {
      const el = document.createElement('div'); position(el, region.textBox);
      el.style.border = `1px solid ${result.issues.some(i => i.regionId === region.regionId) ? '#ff9b40' : '#57d998'}`;
      inner.append(el); markers.set(region.regionId, el);
    }
    document.documentElement.append(root);
    layers.set(source, { root, inner, markers, patches, width: report.width, height: report.height }); synchronize();
  }
  async function processChapter(token, retry, retryUnreadable) {
    const reports = reportsByPage, pending = new Set(), rendering = new Map(), seenRegions = new Set();
    reports.clear();
    const caps = job.config.batching || { maxRegions: job.config.provider === 'openrouter' ? 12 : 6 };
    let buffer = [], bytes = 65536, stopError, detecting;
    job.metrics ||= { groups: [] };
    const renderItem = item => {
      const work = (rendering.get(item) || Promise.resolve()).catch(() => {}).then(async () => {
        alive(token); const report = reports.get(item); if (!report) return;
        const translations = effectiveTranslations(item);
        const result = await request('ML_RENDER', { source: item.source, report, translations, minFont: 12, style: 'card' }); alive(token);
        if (!elementFor(item.source)) throw new Error(T('panel_source_removed'));
        draw(item.source, report, result);
        if (layers.get(item.source)?.geometryError) throw new Error(layers.get(item.source).geometryError);
        if (!report.regions.length) result.issues.push({ regionId: null, textBox: [0, 0, report.width, report.height], reason: 'no_text_detected' });
        item.translated = result.patches.length; item.issues = result.issues;
        item.timing.renderMs = (item.timing.renderMs || 0) + (result.timing?.renderMs || 0);
        const eligible = report.regions.filter(r => !r.needsReview && (r.bubbleId || r.kind === 'text_free'));
        if (!item.error) item.state = eligible.every(r => translations.some(t => t.regionId === r.regionId)) ? (result.issues.length ? 'review' : 'done') : 'translating';
        await save();
      }); rendering.set(item, work); return work;
    };
    const dispatch = async () => {
      if (!buffer.length || stopError) return;
      while (pending.size >= (caps.maxPending || 8)) { await Promise.race(pending); alive(token); if (stopError) return; }
      const group = buffer; buffer = []; bytes = 65536;
      logEvent(T('panel_group_sent', { n: group.length, model: job.config.model }));
      const imageIds = new Set(group.map(r => r.imageId));
      const affectedItems = () => job.pages.filter(p => imageIds.has(p.imageId) && reports.has(p));
      const started = performance.now();
      const operation = (async () => {
        let result;
        try {
          result = await request('ML_TRANSLATE', { jobId: job.id, config: job.config, regions: group, context: job.fixedContext || [], retry, retryUnreadable }); alive(token);
        } catch (error) {
          if (error.name === 'AbortError') return;
          alive(token);
          job.metrics.groups.push({ ...error.timing, failed: true, code: error.code, wallMs: performance.now() - started, regionCount: group.length });
          job.providerCalls = (job.providerCalls || 0) + (error.timing?.providerCalls || 0);
          logEvent(T('panel_group_error', { code: error.code || T('panel_unknown'), n: group.length }));
          for (const item of affectedItems()) { item.state = 'error'; item.error = error.message; item.errorCode = error.code; }
          if (error.stopJob) {
            if (!stopError || stopError.code === 'DISPATCH_STOPPED' && error.code !== 'DISPATCH_STOPPED') { stopError = error; job.blocked = { error: error.message, code: error.code, actionUrl: error.actionUrl, retryAt:error.retryAt, cooldownScope:error.cooldownScope }; }
            detecting?.abort();
          }
          await save();
          return;
        }
        job.providerCalls = (job.providerCalls || 0) + (result.timing?.providerCalls || 0);
        logEvent(result.cached ? T('panel_group_cached', { n: group.length }) : T('panel_group_done', { n: group.length, seconds: ((result.timing?.providerMs || 0) / 1000).toFixed(1) }));
        job.metrics.groups.push({ groupId: result.groupId, ...result.timing, wallMs: performance.now() - started, cached: !!result.cached });
        const imageByRegion = new Map(group.map(region => [region.regionId, region.imageId]));
        const cachedIds = new Set(result.timing?.cachedRegionIds || []);
        for (const item of affectedItems()) {
          if (!result.cached && group.some(region => region.imageId === item.imageId && !cachedIds.has(region.regionId))) item.cacheComplete = false;
          else item.cacheComplete ??= true;
          const byId = new Map((item.translations || []).map(r => [r.regionId, r]));
          for (const region of result.regions) if (imageByRegion.get(region.regionId) === item.imageId) byId.set(region.regionId, region);
          item.translations = [...byId.values()];
          try { await renderItem(item); alive(token); }
          catch (error) {
            alive(token);
            item.state = 'error'; item.error = error.message; await save();
          }
        }
      })();
      pending.add(operation); operation.finally(() => pending.delete(operation)).catch(() => {});
    };
    for (const item of job.pages) {
      alive(token); if (stopError) break;
      if (item.state === 'error' && !retry) continue;
        delete item.error; delete item.errorCode; delete item.cacheComplete; item.state = 'detecting'; await save(); alive(token);
      if (stopError) { item.state = 'queued'; break; }
      status(`Yerel tarama ${job.pages.indexOf(item) + 1}/${job.pages.length} · ${pending.size} grup bekleniyor · ${job.pages.reduce((n,p) => n + (p.translated || 0),0)} kart`);
      try {
        const img = elementFor(item.source);
        if (img && !img.naturalWidth) {
          let timer; const loading = img.getAttribute('loading'); img.loading = 'eager';
          try { await Promise.race([img.decode(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(T('panel_image_load_fail'))), 15000); })]); }
          finally { clearTimeout(timer); if (loading === null) img.removeAttribute('loading'); else img.setAttribute('loading', loading); }
        }
        detecting = new AbortController(); const abortDetection = () => detecting?.abort();
        controller.signal.addEventListener('abort', abortDetection, { once: true });
        let report;
        try { report = await request('ML_PREPARE', { source: item.source, detector: job.config.localDetector }, detecting.signal); }
        finally { controller.signal.removeEventListener('abort', abortDetection); detecting = null; }
        alive(token);
        const image = elementFor(item.source);
        if (!image || image.naturalWidth !== report.width || image.naturalHeight !== report.height) throw new Error(T('panel_image_changed'));
        reports.set(item, { ...report, regions: report.regions.map(({ crop, ...region }) => region) });
        if (item.imageId !== report.imageId) delete item.translations;
        item.imageId = report.imageId; item.regions = report.regions.length;
        const { edits, modelResults } = report.regions.some(region => region.regionId.startsWith(`${report.imageId}:`))
          ? await request('ML_REGION_EDITS', regionPayload(item)) : { edits: {}, modelResults: [] };
        alive(token);
        item.edits = edits;
        item.timing = { ...report.timing, renderMs: 0 }; item.backend = report.backend;
        const sibling = job.pages.find(p => p !== item && p.imageId === report.imageId && p.translations?.length);
        item.translations ||= sibling ? [...sibling.translations] : [];
        for (const region of modelResults) if (!item.translations.some(item => item.regionId === region.regionId)) item.translations.push(region);
        const eligible = report.regions.filter(r => r.crop && !r.needsReview && (r.bubbleId || r.kind === 'text_free'));
        item.state = 'translating';
        if (!eligible.length || eligible.every(r => item.translations.some(t => t.regionId === r.regionId) || Object.hasOwn(item.edits, r.regionId))) await renderItem(item);
        for (const region of eligible) {
          alive(token); if (stopError) break;
          if (Object.hasOwn(item.edits, region.regionId)) continue;
          if (seenRegions.has(region.regionId)) continue; seenRegions.add(region.regionId);
          const value = { ...region, imageId: report.imageId }, size = new TextEncoder().encode(JSON.stringify(value)).length + 1024;
          if (size + 65536 > 8 * 1024 * 1024) throw new Error(T('panel_crop_too_big'));
          if (buffer.length && (buffer.length >= caps.maxRegions || bytes + size > 8 * 1024 * 1024)) await dispatch();
          if (stopError) break; buffer.push(value); bytes += size;
          if (buffer.length >= caps.maxRegions) await dispatch();
        }
      } catch (error) {
        if (error.name === 'AbortError' && stopError) { item.state = 'queued'; break; }
        if (error.name === 'AbortError') throw error;
        item.state = 'error'; item.error = error.message; await save();
      }
    }
    if (!stopError) await dispatch();
    await Promise.allSettled([...pending]); alive(token);
    await Promise.allSettled([...rendering.values()]); alive(token);
    if (stopError) { job.state = 'blocked'; await save(); blockedStatus(stopError); return false; }
    return true;
  }
  async function start({ resume = false, retry = false, retryUnreadable = false, scope = 'all' } = {}) {
    ensurePanel();
    if (!['all', 'current', 'remaining'].includes(scope)) scope = 'all';
    if (running) {
      if (paused) { resumePending = { resume, retry, retryUnreadable, scope }; status(T('panel_resume_pending')); }
      return;
    }
    clearBlockNotice();
    selectedIssue = null;
    originalRegion = null;
    checklist.hidden = true;
    reviewDetails.hidden = true; reviewDetails.replaceChildren();
    checklistButton.setAttribute('aria-expanded', 'false');
    running = true; paused = false; controller = new AbortController(); const token = ++epoch, segmentStarted = performance.now(); segmentClock = segmentStarted;
    if (!resume) { eventLog.length = 0; if (logNode) logNode.textContent = T('panel_no_events'); }
    try {
      const settings = await chrome.storage.sync.get({ enabled: true });
      alive(token);
      if (!settings.enabled) throw new Error(T('panel_ext_off'));
      if (resume) job = job || await request('ML_JOB_GET');
      if (resume && job) {
        const current = await request('ML_CONFIG');
        if (job.config.processingVersion !== current.processingVersion) throw new Error(T('panel_version_changed'));
        if (job.blocked && !retry) {
          job.state = 'blocked';
          blockedStatus({ ...job.blocked, message: job.blocked.error });
          return;
        }
      }
      if (!resume || !job) {
        const config = await request('ML_CONFIG');
        status(T('panel_loading_images'));
        const { pages, discovery } = await discover(token, scope); alive(token);
        job = { id: crypto.randomUUID(), url: location.href, config, scope, pages, discovery, context: [], fixedContext: [], elapsedMs: 0, createdAt: Date.now(), state: 'running' };
      }
      job.id ||= crypto.randomUUID();
      alive(token); delete job.blocked; job.state = 'running'; await save(); alive(token);
      logEvent(resume ? T('panel_resumed', { n: job.pages.length, model: job.config.model }) : T('panel_started', { n: job.pages.length, model: job.config.model }));
      const control=await request('ML_JOB_CONTROL', { jobId: job.id, paused: false, retry, config:job.config }); alive(token);
      if (control?.batching) { job.config.batching=control.batching; await save(); alive(token); }
      if (!await processChapter(token, retry, retryUnreadable)) return;
      alive(token); job.state = 'finished'; await save(); alive(token);
      const done = job.pages.filter(p => p.state === 'done').length, review = job.pages.filter(p => p.state === 'review').length, errors = job.pages.filter(p => p.state === 'error').length;
      const cards = job.pages.reduce((n, p) => n + (p.translated || 0), 0), issues = job.pages.reduce((n, p) => n + (p.issues?.length || 0), 0);
      const elapsed = ((job.elapsedMs || 0) + performance.now() - segmentStarted) / 1000;
      const groups = job.metrics?.groups || [];
      const seconds = name => (job.pages.reduce((n, p) => n + (p.timing?.[name] || 0), 0) / 1000).toFixed(1);
      status(T('panel_report', { cards, done: done + review, total: job.pages.length, issues, errors, provider: job.config.provider, model: job.config.model, calls: job.providerCalls || 0, elapsed: elapsed.toFixed(1), scan: seconds('totalMs'), render: seconds('renderMs'), ok: groups.filter(g => !g.cached && !g.failed).length, failed: groups.filter(g => g.failed).length, cached: groups.filter(g => g.cached).length, parallel: (groups.reduce((n,g) => n + (g.providerMs || 0),0)/1000).toFixed(1) }) + (errors ? T('panel_report_first_error', { error: job.pages.find(p => p.error)?.error }) : ''));
    } catch (error) {
      if (error.name !== 'AbortError' && token === epoch) status(error.message);
    } finally {
      if (job && token === epoch && segmentClock) { job.elapsedMs = (job.elapsedMs || 0) + performance.now() - segmentClock; segmentClock = 0; await save(null).catch(() => {}); }
      running = false;
      controls();
      if (panel.isConnected) renderChecklist();
      const next = resumePending; resumePending = null;
      if (next) start(next);
    }
  }
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message.type === 'START_PAGE_TRANSLATION') { start(message); respond({ ok: true }); }
    if (message.type === 'ML_PAGE_PROGRESS' && running && !paused && pendingRequests.has(message.requestId)) status(message.text);
  });
  let scheduled = false;
  function schedule() { if (scheduled || !layers.size) return; scheduled = true; requestAnimationFrame(() => { scheduled = false; synchronize(); }); }
  window.addEventListener('scroll', schedule, { passive: true }); window.addEventListener('resize', schedule);
  window.addEventListener('blur', () => {
    if (!originalRegion) return;
    originalRegion = null;
    reviewDetails?.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
    synchronize();
  });
  new MutationObserver(records => { if (records.some(record => !record.target.closest?.('[data-mangalens-ui]'))) schedule(); })
    .observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset', 'class', 'style'] });
  new ResizeObserver(schedule).observe(document.documentElement);
})();
