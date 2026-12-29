/**
 * Popup controller: reads the active tab, reflects settings, and forwards
 * user actions to the background service worker.
 *
 * Performance: loaded with `defer` and only on the popup page; keeps the last
 * state in memory so toggles do not re-fetch it, and defers the stats query
 * (COLLECT_MATCHES) to idle time so the popup paints/becomes interactive first.
 */
(function () {
  'use strict';

  const els = {
    statusPill: document.getElementById('statusPill'),
    hostname: document.getElementById('hostname'),
    siteNote: document.getElementById('siteNote'),
    globalToggle: document.getElementById('globalToggle'),
    siteToggle: document.getElementById('siteToggle'),
    siteToggleDesc: document.getElementById('siteToggleDesc'),
    tabBlocked: document.getElementById('tabBlocked'),
    totalBlocked: document.getElementById('totalBlocked'),
    statusMessage: document.getElementById('statusMessage'),
    optionsBtn: document.getElementById('optionsBtn')
  };

  let activeTab = null;
  let currentHostname = '';
  let currentState = null;

  function isWhitelisted(hostname, whitelist) {
    const host = String(hostname || '').toLowerCase();
    if (!host || !Array.isArray(whitelist)) return false;
    return whitelist.some(d => host === d || host.endsWith('.' + d));
  }

  function whenIdle(callback) {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(callback, { timeout: 500 });
    } else {
      setTimeout(callback, 0);
    }
  }

  function sendMessage(message) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, response => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(response);
        }
      });
    });
  }

  function setStatus(text) {
    els.statusMessage.textContent = text || '';
  }

  function isRestrictedUrl(url) {
    if (!url) return true;
    return !/^https?:\/\//i.test(url);
  }

  function isIpHostname(host) {
    const value = String(host || '').toLowerCase();
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(value) || value.startsWith('[') || value.includes(':');
  }

  function render(state) {
    currentState = state;
    const enabled = Boolean(state.settings.enabled);
    els.globalToggle.checked = enabled;
    els.statusPill.textContent = enabled ? 'ON' : 'OFF';
    els.statusPill.className = 'pill ' + (enabled ? 'pill--on' : 'pill--off');

    const ipHost = isIpHostname(currentHostname);
    const whitelisted = Boolean(currentHostname) && !ipHost && isWhitelisted(currentHostname, state.settings.whitelist);
    els.siteToggle.checked = whitelisted;
    els.siteToggle.disabled = !currentHostname || ipHost || !enabled;
    els.siteToggleDesc.textContent = !currentHostname
      ? 'Not available on this page'
      : ipHost
        ? 'Whitelisting is not available for IP addresses'
        : 'Whitelist ' + currentHostname + ' and its subdomains';
  }

  function renderStats(stats) {
    if (typeof stats.tabBlockedCount === 'number') {
      els.tabBlocked.textContent = stats.tabBlockedCount > 99 ? '99+' : String(stats.tabBlockedCount);
    }
    els.totalBlocked.textContent = String(stats.totalBlocked || 0);
  }

  async function refreshState() {
    try {
      const state = await sendMessage({ type: 'GET_STATE' });
      if (!state || !state.ok) throw new Error(state && state.error ? state.error : 'Could not load settings.');
      render(state);
      return state;
    } catch (err) {
      setStatus('Error: ' + err.message);
      return null;
    }
  }

  async function refreshStats() {
    if (!activeTab || isRestrictedUrl(activeTab.url)) {
      els.tabBlocked.textContent = '—';
      return;
    }
    try {
      const result = await sendMessage({ type: 'COLLECT_MATCHES', tabId: activeTab.id });
      if (!result || !result.ok) {
        els.tabBlocked.textContent = '—';
        return; // Statistics unavailable for this tab; not a fatal error.
      }
      renderStats(result);
    } catch (err) {
      els.tabBlocked.textContent = '—';
    }
  }

  async function init() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      activeTab = tabs && tabs[0] ? tabs[0] : null;
    } catch (err) {
      setStatus('Could not read the active tab.');
    }

    if (activeTab && !isRestrictedUrl(activeTab.url)) {
      try {
        currentHostname = new URL(activeTab.url).hostname;
        els.hostname.textContent = currentHostname;
        if (isIpHostname(currentHostname)) {
          els.siteNote.textContent = 'IP addresses cannot be added to the whitelist. Use the global switch or custom rules instead.';
          els.siteNote.hidden = false;
        }
      } catch (_) {
        currentHostname = '';
      }
    } else {
      els.hostname.textContent = 'Restricted page';
      els.siteNote.textContent = 'Blocking cannot be toggled for chrome://, about:, or extension pages. Global blocking still applies.';
      els.siteNote.hidden = false;
    }

    const state = await refreshState();
    if (state) {
      renderStats({ totalBlocked: state.stats.totalBlocked });
      whenIdle(refreshStats);
    }
  }

  els.globalToggle.addEventListener('change', async () => {
    setStatus('');
    let state;
    try {
      state = await sendMessage({ type: 'SET_ENABLED', value: els.globalToggle.checked });
    } catch (err) {
      setStatus('Error: ' + err.message);
      await refreshState();
      return;
    }
    if (!state || !state.ok) {
      setStatus('Error: ' + (state && state.error ? state.error : 'Could not update blocker.'));
      await refreshState();
      return;
    }
    render(state);
    setStatus(els.globalToggle.checked ? 'Blocker enabled.' : 'Blocker paused globally.');
  });

  els.siteToggle.addEventListener('change', async () => {
    if (!currentHostname || isIpHostname(currentHostname)) {
      els.siteToggle.checked = false;
      return;
    }
    setStatus('');
    // Use the in-memory state; only fetch if the popup somehow never loaded it.
    if (!currentState) await refreshState();
    if (!currentState) {
      els.siteToggle.checked = false;
      setStatus('Error: Settings are not loaded yet.');
      return;
    }
    const next = new Set(currentState.settings.whitelist);
    if (els.siteToggle.checked) {
      next.add(currentHostname);
    } else {
      next.delete(currentHostname);
    }
    let updated;
    try {
      updated = await sendMessage({ type: 'SET_WHITELIST', value: Array.from(next) });
    } catch (err) {
      setStatus('Error: ' + err.message);
      render(currentState);
      return;
    }
    if (!updated || !updated.ok) {
      setStatus('Error: ' + (updated && updated.error ? updated.error : 'Could not update whitelist.'));
      render(currentState);
      return;
    }
    render(updated);
    setStatus(els.siteToggle.checked
      ? 'Disabled on ' + currentHostname + '.'
      : 'Blocking re-enabled on ' + currentHostname + '.');
  });

  els.optionsBtn.addEventListener('click', () => {
    try {
      const result = chrome.runtime.openOptionsPage();
      if (result && typeof result.catch === 'function') {
        result.catch(err => setStatus('Could not open options: ' + err.message));
      }
    } catch (err) {
      setStatus('Could not open options: ' + err.message);
    }
  });

  init().catch(err => setStatus('Error: ' + err.message));
})();
