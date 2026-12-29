/**
 * Cosmetic filtering + overlay/interstitial guard (isolated world, top frame,
 * http/https pages only, runs at document_idle).
 *
 * Performance design:
 * - Cosmetic hiding is pure CSS (a tiny injected stylesheet), applied once per
 *   relevant settings change; no JS scanning is done for cosmetic selectors.
 * - The overlay heuristic MutationObserver watches childList only (never style/
 *   class/id attributes), pre-filters added nodes with one compiled selector,
 *   debounces work by 200 ms, caps pending candidates and hidden overlays, and
 *   disconnects itself when it hits the cap or the overlay guard is turned off.
 * - Settings are read from chrome.storage.local once per page and then kept in
 *   memory (updated through chrome.storage.onChanged). JSON config/selectors are
 *   fetched only when the page is active, so disabled / whitelisted pages do no
 *   JSON fetch and inject no styles.
 */
(function () {
  'use strict';

  const STORAGE_KEY = 'settings';
  const COSMETIC_STYLE_ID = 'simple-ad-blocker-cosmetic-style';
  const OVERLAY_STYLE_ID = 'simple-ad-blocker-overlay-style';
  const SCAN_DEBOUNCE_MS = 200;
  const MAX_PENDING_CANDIDATES = 80;
  const MAX_HIDDEN_OVERLAYS = 25;
  const EMBED_SELECTOR = 'ins.adsbygoogle, iframe[src*="googlesyndication.com"], iframe[src*="doubleclick.net"], [data-ad-slot]';

  // Local fallbacks so cosmetic filtering still applies even before the service
  // worker has seeded storage (e.g. the very first page loaded after install).
  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    cosmeticEnabled: true,
    overlayGuardEnabled: true,
    whitelist: []
  });

  let config = { overlayAdMarkers: [], pushPromptMarkers: [], knownAdDomains: [] };
  let configPromise = null;
  const selectorPromises = {};
  const pendingScan = new Set();
  const hiddenNodes = new Map(); // element -> previous inline display { value, priority }
  let scanTimer = null;
  let overlayObserver = null;
  let candidateSelector = EMBED_SELECTOR;
  let updateSeq = 0;
  let lastRelevanceKey = '';

  function loadJson(file) {
    if (!selectorPromises[file]) {
      selectorPromises[file] = fetch(chrome.runtime.getURL(file))
        .then(response => {
          if (!response.ok) throw new Error('HTTP ' + response.status);
          return response.json();
        })
        .catch(err => {
          console.warn('[Simple Ad Blocker] Could not load ' + file + ':', err);
          return [];
        });
    }
    return selectorPromises[file];
  }

  function isWhitelisted(hostname, whitelist) {
    if (!Array.isArray(whitelist)) return false;
    const host = String(hostname || '').toLowerCase();
    return whitelist.some(d => host === d || host.endsWith('.' + d));
  }

  function removeStyle(id) {
    const existing = document.getElementById(id);
    if (existing) existing.remove();
  }

  function applyStyle(id, selectors) {
    removeStyle(id);
    if (!Array.isArray(selectors) || !selectors.length || !document.documentElement) return;

    const style = document.createElement('style');
    style.id = id;
    style.setAttribute('data-simple-ad-blocker', id === OVERLAY_STYLE_ID ? 'overlay' : 'cosmetic');
    document.documentElement.appendChild(style);

    // Insert each selector independently so one invalid selector cannot break the rest.
    let index = 0;
    for (const selector of selectors) {
      try {
        style.sheet.insertRule(selector + ' { display: none !important; }', index++);
      } catch (_) {
        console.warn('[Simple Ad Blocker] Ignoring invalid CSS selector:', selector);
      }
    }
  }

  function restoreHiddenNodes() {
    hiddenNodes.forEach((original, el) => {
      if (el.style) {
        if (original && original.value) {
          el.style.setProperty('display', original.value, original.priority || '');
        } else {
          el.style.removeProperty('display');
        }
        delete el.dataset.sabOverlayHidden;
      }
    });
    hiddenNodes.clear();
  }

  function pruneHiddenNodes() {
    for (const el of hiddenNodes.keys()) {
      if (!el.isConnected) hiddenNodes.delete(el);
    }
  }

  // Build one compiled selector from the configured markers/embeds. Added nodes are
  // matched against it natively, so non-candidate DOM churn costs a single matches()
  // call instead of queueing every div/section/iframe for JS inspection.
  function buildCandidateSelector() {
    const markers = Array.from(new Set([]
      .concat(config.overlayAdMarkers || [], config.pushPromptMarkers || [])
      .map(m => String(m || '').toLowerCase())
      .filter(Boolean)));
    const parts = [EMBED_SELECTOR];
    for (const marker of markers.slice(0, 40)) {
      const quoted = JSON.stringify(marker);
      parts.push(
        '[id*=' + quoted + ' i]',
        '[class*=' + quoted + ' i]',
        '[aria-label*=' + quoted + ' i]'
      );
    }
    candidateSelector = parts.join(',');
  }

  function hasAdMarker(el) {
    const haystack = [
      el.id || '',
      typeof el.className === 'string' ? el.className : '',
      el.getAttribute('aria-label') || '',
      el.getAttribute('data-ad-slot') || '',
      el.getAttribute('data-ad-client') || ''
    ].join(' ').toLowerCase();

    if ((config.overlayAdMarkers || []).some(m => haystack.includes(m))) return true;
    if (/advertisement|sponsored/i.test(haystack)) return true;
    if (el.querySelector && el.querySelector(EMBED_SELECTOR)) return true;
    return false;
  }

  function hasPushPromptMarker(el) {
    const haystack = ((el.id || '') + ' ' +
      (typeof el.className === 'string' ? el.className : '')).toLowerCase();
    return (config.pushPromptMarkers || []).some(m => haystack.includes(m));
  }

  function isLikelyAdOverlay(el) {
    if (!el || el.nodeType !== 1 || el.dataset.sabOverlayHidden) return false;
    if (el.closest('[data-simple-ad-blocker-ui]')) return false;
    if (el.tagName === 'HTML' || el.tagName === 'BODY' || el.tagName === 'SCRIPT') return false;

    const pushPrompt = hasPushPromptMarker(el);
    const adMarker = hasAdMarker(el);
    if (!pushPrompt && !adMarker) return false;

    let computed;
    try { computed = window.getComputedStyle(el); } catch (_) { return false; }
    if (!computed || computed.display === 'none' || computed.visibility === 'hidden') return false;
    if (computed.position !== 'fixed' && computed.position !== 'absolute') return false;

    if (pushPrompt) return true;

    const z = parseInt(computed.zIndex, 10) || 0;
    if (z < 1000) return false;

    const rect = el.getBoundingClientRect();
    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
    return (rect.width * rect.height) / viewportArea >= 0.2;
  }

  function disconnectOverlayObserver() {
    if (overlayObserver) {
      overlayObserver.disconnect();
      overlayObserver = null;
    }
    if (scanTimer) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    pendingScan.clear();
  }

  function stopOverlayObserver() {
    disconnectOverlayObserver();
    restoreHiddenNodes();
  }

  function enqueueCandidate(el) {
    if (!el || el.nodeType !== 1 || pendingScan.size >= MAX_PENDING_CANDIDATES) return;
    if (el.dataset && el.dataset.sabOverlayHidden) return;
    pendingScan.add(el);
  }

  function enqueueMatchedNode(candidate) {
    enqueueCandidate(candidate);
    if (candidate.matches(EMBED_SELECTOR)) {
      const wrapper = candidate.closest('div, section, aside');
      if (wrapper) enqueueCandidate(wrapper);
    }
  }

  function queueAddedNode(node) {
    if (!node || node.nodeType !== 1) return;
    if (hiddenNodes.size >= MAX_HIDDEN_OVERLAYS) {
      pruneHiddenNodes();
      if (hiddenNodes.size >= MAX_HIDDEN_OVERLAYS) return;
    }

    if (node.matches && node.matches(candidateSelector)) {
      enqueueMatchedNode(node);
    }
    // Leaf nodes (the common case for DOM churn) cannot contain descendant candidates.
    if (node.firstElementChild && node.querySelectorAll) {
      const found = node.querySelectorAll(candidateSelector);
      const limit = Math.min(found.length, 20);
      for (let i = 0; i < limit; i++) {
        enqueueMatchedNode(found[i]);
      }
    }
  }

  // One bounded scan for overlays already parsed before document_idle (or
  // before the overlay guard was re-enabled). New nodes are handled by the observer.
  function scanExistingOverlays() {
    const root = document.documentElement || document;
    if (!root || !root.querySelectorAll) return;
    let found;
    try { found = root.querySelectorAll(candidateSelector); } catch (_) { return; }
    const limit = Math.min(found.length, MAX_PENDING_CANDIDATES);
    for (let i = 0; i < limit; i++) {
      const el = found[i];
      if (hiddenNodes.size >= MAX_HIDDEN_OVERLAYS) break;
      if (el.dataset && el.dataset.sabOverlayHidden) continue;
      enqueueMatchedNode(el);
    }
    if (pendingScan.size) scheduleScan();
  }

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(processPending, SCAN_DEBOUNCE_MS);
  }

  function processPending() {
    scanTimer = null;
    if (!pendingScan.size) return;
    if (hiddenNodes.size >= MAX_HIDDEN_OVERLAYS) pruneHiddenNodes();

    let processed = 0;
    for (const el of Array.from(pendingScan)) {
      pendingScan.delete(el);
      if (!el.isConnected || hiddenNodes.size >= MAX_HIDDEN_OVERLAYS) continue;
      if (isLikelyAdOverlay(el)) {
        const originalDisplay = el.style.getPropertyValue('display');
        const originalPriority = el.style.getPropertyPriority('display');
        el.style.setProperty('display', 'none', 'important');
        el.dataset.sabOverlayHidden = '1';
        hiddenNodes.set(el, { value: originalDisplay, priority: originalPriority });
      }
      if (++processed >= 60) break;
    }

    if (hiddenNodes.size >= MAX_HIDDEN_OVERLAYS) pruneHiddenNodes();
    if (hiddenNodes.size >= MAX_HIDDEN_OVERLAYS) {
      // Cap reached: no more overlays will be touched, so stop observing.
      disconnectOverlayObserver();
      return;
    }
    if (pendingScan.size) scheduleScan();
  }

  function startOverlayObserver() {
    if (overlayObserver) return;
    overlayObserver = new MutationObserver(mutations => {
      if (!overlayObserver) return;
      for (const m of mutations) {
        const added = m.addedNodes;
        for (let i = 0; i < added.length; i++) queueAddedNode(added[i]);
      }
      if (pendingScan.size) scheduleScan();
    });
    overlayObserver.observe(document.documentElement || document, {
      childList: true,
      subtree: true
    });
    scanExistingOverlays();
  }

  async function ensureConfig() {
    if (configPromise) return configPromise;
    configPromise = loadJson('protection-config.json').then(loaded => {
      if (loaded && !Array.isArray(loaded)) config = Object.assign({}, config, loaded);
      buildCandidateSelector();
      return config;
    });
    return configPromise;
  }

  // Only settings that can change what this page does trigger DOM/CSS work.
  // Unrelated changes (e.g. editing customRules) are ignored by the content script.
  function relevanceKey(settings) {
    return [
      settings.enabled ? '1' : '0',
      settings.cosmeticEnabled !== false ? '1' : '0',
      settings.overlayGuardEnabled !== false ? '1' : '0',
      isWhitelisted(location.hostname, settings.whitelist) ? '1' : '0'
    ].join('|');
  }

  async function update(settings) {
    const key = relevanceKey(settings);
    if (key === lastRelevanceKey) return;
    lastRelevanceKey = key;
    const seq = ++updateSeq;

    const allowedPage = /^https?:\/\//i.test(location.href);
    const active = Boolean(settings.enabled && allowedPage &&
      !isWhitelisted(location.hostname, settings.whitelist));
    const cosmeticActive = active && settings.cosmeticEnabled !== false;
    const overlayActive = active && settings.overlayGuardEnabled !== false;

    if (cosmeticActive) {
      const cosmeticSelectors = await loadJson('cosmetic-selectors.json');
      if (seq !== updateSeq) return;
      applyStyle(COSMETIC_STYLE_ID, cosmeticSelectors);
    } else {
      removeStyle(COSMETIC_STYLE_ID);
    }

    if (overlayActive) {
      await ensureConfig();
      const overlaySelectors = await loadJson('overlay-selectors.json');
      if (seq !== updateSeq) return;
      applyStyle(OVERLAY_STYLE_ID, overlaySelectors);
      startOverlayObserver();
    } else {
      removeStyle(OVERLAY_STYLE_ID);
      stopOverlayObserver();
    }
  }

  async function init() {
    let stored = {};
    try {
      stored = await chrome.storage.local.get(STORAGE_KEY);
    } catch (_) {}
    await update(Object.assign({}, DEFAULT_SETTINGS, stored[STORAGE_KEY] || {}));
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[STORAGE_KEY]) {
      update(Object.assign({}, DEFAULT_SETTINGS, changes[STORAGE_KEY].newValue || {}));
    }
  });

  init();
})();
