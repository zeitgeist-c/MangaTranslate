'use strict';
const $ = id => document.getElementById(id);
/* T() comes from i18n.js (loaded first in popup.html); do not redeclare. */
let saved, saving = false, starting = false, generation = 0, quick = false, canTranslate = false;
function notice(text) { $('notice').textContent = text; $('notice').hidden = !text; }
function renderTranslationActions() {
  for (const id of ['btn-full-chapter', 'btn-translate-page']) $(id).disabled = saving || starting || !canTranslate;
  $('chapter-scope').disabled = saving || starting;
  $('btn-quick-translate').disabled = starting || (!quick && (saving || !canTranslate));
  $('btn-quick-translate').textContent = quick ? T('quick_stop') : T('quick');
}

/* UI language lives in Settings only; the popup keeps the stored language via init. */
async function refresh(allowMigration = true) {
  const token = ++generation;
  const config = await MLUI.settings();
  const [keys, prefs] = await Promise.all([MLUI.keys(config.translationProvider), MLProviders.modelPreferences()]);
  if (token !== generation) return;
  saved = config; $('enabled-toggle').checked = config.enabled;
  for (const p of ['gemini', 'openrouter']) $(`provider-${p}`).setAttribute('aria-pressed', String(p === config.translationProvider));
  const provider = config.translationProvider;
  MLUI.models($('model'), provider, config[MLProviders.providerModelKey(provider)], MLProviders.effectiveModels(provider, prefs));
  if (allowMigration && !$('model').value) {
    const moved = MLProviders.migrate(config, prefs);
    if (moved.migrated && moved.model && MLProviders.resolveModel(provider, moved.model, prefs)) {
      await save({ [MLProviders.providerModelKey(provider)]: moved.model }, T('model_auto_pick', { model: moved.model }), false);
      return;
    }
  }
  const stamp = prefs.refreshedAt && prefs.refreshedAt[provider];
  $('catalog-state').textContent = stamp ? T('models_catalog_fresh', { date: new Date(stamp).toLocaleDateString(MLI18N.lang) }) : '';
  $('contributor-row').hidden = !String($('model').value).endsWith('-contributor'); $('contributor-consent').checked = config.contributorConsent;
  const active = keys.find(k => k.active);
  $('key-summary').textContent = active ? T('keys_active_summary', { label: active.label }) : T('keys_none');
  $('key-dot').classList.toggle('ready', !!active); $('add-key').hidden = !!active;
  canTranslate = Boolean(active && config.enabled && $('model').value);
  renderTranslationActions();
  $('model').disabled = saving; $('enabled-toggle').disabled = saving; $('contributor-consent').disabled = saving;
  for (const provider of ['gemini', 'openrouter']) $(`provider-${provider}`).disabled = saving;
}
async function save(patch, successNotice = '', allowMigration = true) {
  if (saving) return; saving = true; generation++;
  for (const id of ['enabled-toggle', 'model', 'contributor-consent', 'provider-gemini', 'provider-openrouter', 'btn-full-chapter', 'btn-translate-page', 'btn-quick-translate']) $(id).disabled = true;
  try { await chrome.storage.sync.set(patch); notice(successNotice); }
  catch (error) { notice(T('settings_save_failed', { error: error.message })); }
  finally { saving = false; await refresh(allowMigration).catch(error => notice(error.message)); }
}
async function start(type) {
  if (starting) return;
  const scope = $('chapter-scope').value;
  starting = true;
  renderTranslationActions();
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !/^https?:\/\//i.test(tab.url || '')) throw new Error(T('need_manga_page'));
    try { await chrome.tabs.sendMessage(tab.id, { type: 'PING_CONTENT' }); }
    catch { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/i18n.js', 'src/i18n-strings-all.js', 'src/content.js', 'src/page-content.js'] }); }
    if (type === 'START_QUICK_TRANSLATE_MODE' || type === 'STOP_QUICK_TRANSLATE_MODE') {
      const current = await chrome.tabs.sendMessage(tab.id, { type: 'GET_TRANSLATION_MODE' });
      type = current?.mode === 'quick' ? 'STOP_QUICK_TRANSLATE_MODE' : 'START_QUICK_TRANSLATE_MODE';
    }
    if (type !== 'STOP_QUICK_TRANSLATE_MODE') {
      const config = await MLUI.settings();
      if (!config.enabled || !(await MLUI.keys(config.translationProvider)).some(k => k.active)) throw new Error(T('need_key_enabled'));
      MLProviders.settings(config, await MLProviders.modelPreferences());
    }
    const message = type === 'START_PAGE_TRANSLATION' ? { type, scope } : { type };
    const response = await chrome.tabs.sendMessage(tab.id, message);
    if (!response || response.ok === false || response.success === false) throw new Error(response?.error || T('op_failed'));
    if (type === 'START_QUICK_TRANSLATE_MODE' || type === 'STOP_QUICK_TRANSLATE_MODE') quick = type === 'START_QUICK_TRANSLATE_MODE';
    else window.close();
    notice('');
  } catch (error) { notice(error.message); }
  finally { starting = false; renderTranslationActions(); }
}
async function stats() {
  const { translationStats: s = {} } = await chrome.storage.local.get('translationStats');
  const now = new Date(), day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  $('ml-stat-minute').textContent = s.minute?.bucket === `${day}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}` ? s.minute.count || 0 : 0;
  $('ml-stat-day').textContent = s.day?.bucket === day ? s.day.count || 0 : 0; $('ml-stat-lifetime').textContent = s.lifetime?.count || 0;
}
$('version').textContent = 'v' + chrome.runtime.getManifest().version;
for (const provider of ['gemini', 'openrouter']) $(`provider-${provider}`).onclick = () => save({ translationProvider: provider });
$('model').onchange = () => save({ [MLProviders.providerModelKey(saved.translationProvider)]: $('model').value });
$('enabled-toggle').onchange = () => save({ enabled: $('enabled-toggle').checked }); $('contributor-consent').onchange = () => save({ contributorConsent: $('contributor-consent').checked });
for (const id of ['settings', 'add-key']) $(id).onclick = () => MLUI.openSettings(saved?.translationProvider || 'gemini').catch(error => notice(error.message));
$('manage-models').onclick = () => MLUI.openSettings(saved?.translationProvider || 'gemini', 'models').catch(error => notice(error.message));
$('btn-full-chapter').onclick = () => start('START_PAGE_TRANSLATION'); $('btn-translate-page').onclick = () => start('START_SELECTION_MODE'); $('btn-quick-translate').onclick = () => start(quick ? 'STOP_QUICK_TRANSLATE_MODE' : 'START_QUICK_TRANSLATE_MODE');
chrome.storage.onChanged.addListener((changes, area) => {
  if (!saving && (area === 'sync' || (area === 'local' && (changes.modelPreferences || changes.googleApiKeys || changes.openrouterApiKeys)))) refresh().catch(error => notice(error.message));
  if (area === 'local' && changes.translationStats) stats().catch(() => {});
});

/* Language comes from storage (Settings owns the picker); static texts follow init. */
(async () => {
  MLI18N.watchStorage();
  await MLI18N.init();
  MLI18N.onChange(() => {
    MLI18N.applyStatic();
    document.documentElement.lang = MLI18N.lang;
    renderTranslationActions();
    if (!saving) refresh().catch(error => notice(error.message));
  });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (tab?.id && /^https?:\/\//i.test(tab.url || '')) {
    const result = await chrome.tabs.sendMessage(tab.id, { type: 'GET_TRANSLATION_MODE' }).catch(() => null);
    quick = result?.mode === 'quick';
  }
  renderTranslationActions();
  refresh().catch(error => notice(error.message)); stats().catch(() => {});
})();
