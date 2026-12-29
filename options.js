/**
 * Options page controller: manages whitelist, custom rules, import/export,
 * cosmetic filtering, and reset. All writes go through the background worker.
 *
 * Performance: loaded with `defer` and only on the options page. The shared
 * validation/rule helpers (lib/shared.js) are lazy-loaded with dynamic import()
 * on the first action that needs them (adding a domain / saving custom rules),
 * so opening Options never parses or executes that code up front. Import/export
 * work also runs only on demand.
 */
(function () {
  'use strict';

  let sharedPromise = null;
  function loadShared() {
    if (globalThis.AdBlockShared) return Promise.resolve(globalThis.AdBlockShared);
    if (!sharedPromise) {
      sharedPromise = import('./lib/shared.js').then(() => {
        if (!globalThis.AdBlockShared) throw new Error('Shared helpers failed to load.');
        return globalThis.AdBlockShared;
      }).catch(err => {
        sharedPromise = null;
        throw err;
      });
    }
    return sharedPromise;
  }

  const $ = id => document.getElementById(id);
  const els = {
    globalStatus: $('globalStatus'),
    enabledToggle: $('enabledToggle'),
    cosmeticToggle: $('cosmeticToggle'),
    navigationToggle: $('navigationToggle'),
    overlayToggle: $('overlayToggle'),
    notificationToggle: $('notificationToggle'),
    whitelistForm: $('whitelistForm'),
    domainInput: $('domainInput'),
    whitelistError: $('whitelistError'),
    whitelistList: $('whitelistList'),
    customRulesInput: $('customRulesInput'),
    saveRulesBtn: $('saveRulesBtn'),
    ruleCount: $('ruleCount'),
    customRulesError: $('customRulesError'),
    customRulesStatus: $('customRulesStatus'),
    exportBtn: $('exportBtn'),
    importFile: $('importFile'),
    dataError: $('dataError'),
    dataStatus: $('dataStatus'),
    resetBtn: $('resetBtn')
  };

  let currentState = null;

  function sendMessage(message) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, response => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(response);
      });
    });
  }

  // Never leave an unhandled rejection from a UI action; convert transport
  // failures (worker asleep/unreachable, context invalidated) into normal errors.
  async function sendSafe(message) {
    try {
      return await sendMessage(message);
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  }

  function showError(el, text) { el.textContent = text || ''; }
  function showGlobalError(text) { els.globalStatus.textContent = text || ''; }

  function render(state) {
    currentState = state;
    els.enabledToggle.checked = Boolean(state.settings.enabled);
    els.cosmeticToggle.checked = Boolean(state.settings.cosmeticEnabled);
    els.navigationToggle.checked = state.settings.navigationGuardEnabled !== false;
    els.overlayToggle.checked = state.settings.overlayGuardEnabled !== false;
    els.notificationToggle.checked = state.settings.notificationGuardEnabled !== false;
    els.customRulesInput.value = state.settings.customRules.join('\n');
    renderWhitelist(state.settings.whitelist);
    renderRuleCount();
  }

  function renderWhitelist(domains) {
    els.whitelistList.replaceChildren();
    domains.forEach(domain => {
      const li = document.createElement('li');
      li.className = 'domain-chip';

      const label = document.createElement('span');
      label.textContent = domain;

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'chip-remove';
      remove.title = 'Remove ' + domain;
      remove.setAttribute('aria-label', 'Remove ' + domain);
      remove.textContent = '×';
      remove.addEventListener('click', () => removeDomain(domain));

      li.append(label, remove);
      els.whitelistList.appendChild(li);
    });
  }

  function renderRuleCount() {
    if (!currentState) return;
    const dynamicCount = currentState.dynamicRuleCount;
    const limit = currentState.dynamicRuleLimit;
    els.ruleCount.textContent = dynamicCount + ' of ' + limit + ' dynamic rules active (2 per whitelisted domain + custom rules)';
  }

  async function loadState() {
    try {
      const state = await sendSafe({ type: 'GET_STATE' });
      if (!state || !state.ok) throw new Error(state && state.error ? state.error : 'Could not load settings.');
      render(state);
      showGlobalError('');
    } catch (err) {
      showGlobalError('Failed to load settings: ' + err.message);
    }
  }

  async function applyState(result, successMessage, errorEl) {
    if (!result || !result.ok) {
      const message = result && result.error ? result.error : 'Could not save settings.';
      if (errorEl) showError(errorEl, message);
      else showGlobalError(message);
      return false;
    }
    render(result);
    showGlobalError('');
    if (errorEl) showError(errorEl, '');
    if (successMessage) showError(els.dataStatus, successMessage);
    return true;
  }

  async function applyToggle(result) {
    const ok = await applyState(result, '', null);
    if (ok) return;
    // Keep the error visible while reloading the real state to revert the checkbox.
    const message = els.globalStatus.textContent;
    await loadState();
    showGlobalError(message);
  }

  els.enabledToggle.addEventListener('change', async () => {
    const result = await sendSafe({ type: 'SET_ENABLED', value: els.enabledToggle.checked });
    await applyToggle(result);
  });

  els.cosmeticToggle.addEventListener('change', async () => {
    const result = await sendSafe({ type: 'SET_COSMETIC', value: els.cosmeticToggle.checked });
    await applyToggle(result);
  });

  for (const [el, key] of [
    [els.navigationToggle, 'navigationGuardEnabled'],
    [els.overlayToggle, 'overlayGuardEnabled'],
    [els.notificationToggle, 'notificationGuardEnabled']
  ]) {
    el.addEventListener('change', async () => {
      const result = await sendSafe({ type: 'SET_SETTING', key, value: el.checked });
      await applyToggle(result);
    });
  }

  els.whitelistForm.addEventListener('submit', async event => {
    event.preventDefault();
    showError(els.whitelistError, '');
    const rawEntries = els.domainInput.value.split(/[\s,;]+/).filter(Boolean);
    if (!rawEntries.length) {
      showError(els.whitelistError, 'Enter at least one domain.');
      return;
    }

    // Never build the new whitelist from an empty fallback: that would erase
    // existing entries if the initial state load failed.
    if (!currentState) await loadState();
    if (!currentState) {
      showError(els.whitelistError, 'Settings are not loaded yet. Reload the page and try again.');
      return;
    }

    const domains = new Set(currentState.settings.whitelist);
    try {
      const S = await loadShared();
      rawEntries.forEach(entry => domains.add(S.parseHostname(entry)));
    } catch (err) {
      showError(els.whitelistError, err.message);
      return;
    }

    const result = await sendSafe({ type: 'SET_WHITELIST', value: Array.from(domains) });
    if (await applyState(result, '', els.whitelistError)) {
      els.domainInput.value = '';
    }
  });

  async function removeDomain(domain) {
    showError(els.whitelistError, '');
    if (!currentState) {
      showError(els.whitelistError, 'Settings are not loaded yet. Reload the page and try again.');
      return;
    }
    const next = currentState.settings.whitelist.filter(d => d !== domain);
    const result = await sendSafe({ type: 'SET_WHITELIST', value: next });
    await applyState(result, '', els.whitelistError);
  }

  els.saveRulesBtn.addEventListener('click', async () => {
    showError(els.customRulesError, '');
    showError(els.customRulesStatus, '');

    const text = els.customRulesInput.value;
    let S;
    try {
      S = await loadShared();
    } catch (err) {
      showError(els.customRulesError, 'Could not load rule helpers: ' + err.message);
      return;
    }
    const parsed = S.parseCustomRules(text);
    if (parsed.errors.length) {
      showError(els.customRulesError, parsed.errors
        .map(e => 'Line ' + e.line + ': ' + e.message)
        .join('\n'));
      return;
    }

    const result = await sendSafe({ type: 'SET_CUSTOM_RULES', value: parsed.rules.map(r => r.raw) });
    if (await applyState(result, '', els.customRulesError)) {
      showError(els.customRulesStatus, 'Saved ' + parsed.rules.length + ' custom rule(s).');
    }
  });

  els.exportBtn.addEventListener('click', () => {
    showError(els.dataError, '');
    showError(els.dataStatus, '');
    if (!currentState) {
      showError(els.dataError, 'Settings are not loaded yet. Reload the page and try again.');
      return;
    }

    const payload = {
      format: 'simple-ad-blocker',
      version: 1,
      settings: Object.assign({}, currentState.settings)
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'simple-ad-blocker-settings.json';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showError(els.dataStatus, 'Settings exported.');
  });

  els.importFile.addEventListener('change', async () => {
    showError(els.dataError, '');
    showError(els.dataStatus, '');
    const file = els.importFile.files && els.importFile.files[0];
    if (!file) return;

    try {
      const text = await file.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (_) {
        throw new Error('The selected file is not valid JSON.');
      }
      // Accept both the exported wrapper ({ settings: {...} }) and a plain settings object.
      const candidate = parsed && typeof parsed === 'object' && parsed.settings ? parsed.settings : parsed;
      const result = await sendSafe({ type: 'IMPORT_SETTINGS', value: candidate });
      await applyState(result, 'Settings imported successfully.', els.dataError);
    } catch (err) {
      showError(els.dataError, 'Import failed: ' + err.message);
    } finally {
      els.importFile.value = '';
    }
  });

  els.resetBtn.addEventListener('click', async () => {
    if (!window.confirm('Reset all settings, whitelist, and custom rules to defaults?')) return;
    showError(els.dataError, '');
    showError(els.dataStatus, '');
    const result = await sendSafe({ type: 'RESET_SETTINGS' });
    if (await applyState(result, '', els.dataError)) {
      showError(els.dataStatus, 'Settings reset to defaults.');
    }
  });

  loadState();
})();
