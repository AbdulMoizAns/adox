/**
 * Cosmetic filtering + overlay/interstitial guard (isolated world, top frame).
 * Injects CSS from cosmetic-selectors.json and overlay-selectors.json, and uses a
 * throttled MutationObserver to hide dynamically inserted ad overlays /
 * clickjacking layers that match conservative heuristics.
 */
(function () {
  'use strict';

  const STORAGE_KEY = 'settings';
  const COSMETIC_STYLE_ID = 'simple-ad-blocker-cosmetic-style';
  const OVERLAY_STYLE_ID = 'simple-ad-blocker-overlay-style';
  // Local fallbacks so cosmetic filtering still applies even before the service
  // worker has seeded storage (e.g. the very first page loaded after install).
  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    cosmeticEnabled: true,
    overlayGuardEnabled: true,
    whitelist: []
  });

  let config = { overlayAdMarkers: [], pushPromptMarkers: [], knownAdDomains: [] };
  const selectorPromises = {};
  const pendingScan = new Set();
  const hiddenNodes = new Set();
  let scheduled = false;
  let overlayObserver = null;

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

  async function applyStyle(id, selectors) {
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
    hiddenNodes.forEach(el => {
      if (el.style) {
        el.style.removeProperty('display');
        delete el.dataset.sabOverlayHidden;
      }
    });
    hiddenNodes.clear();
  }

  function hasAdMarker(el) {
    const haystack = [
      el.id || '',
      typeof el.className === 'string' ? el.className : '',
      el.getAttribute('aria-label') || '',
      el.getAttribute('data-ad-slot') || '',
      el.getAttribute('data-ad-client') || ''
    ].join(' ').toLowerCase();

    if (config.overlayAdMarkers.some(m => haystack.includes(m))) return true;
    if (/advertisement|sponsored/i.test(haystack)) return true;
    if (el.querySelector && el.querySelector(
      'ins.adsbygoogle, iframe[src*="googlesyndication.com"], iframe[src*="doubleclick.net"], [data-ad-slot]'
    )) return true;
    return false;
  }

  function hasPushPromptMarker(el) {
    const haystack = ((el.id || '') + ' ' +
      (typeof el.className === 'string' ? el.className : '')).toLowerCase();
    return config.pushPromptMarkers.some(m => haystack.includes(m));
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

  function processPending() {
    scheduled = false;
    if (hiddenNodes.size >= 25) {
      pendingScan.clear();
      return;
    }
    let processed = 0;
    for (const el of Array.from(pendingScan)) {
      pendingScan.delete(el);
      if (!el.isConnected || hiddenNodes.size >= 25) continue;
      if (isLikelyAdOverlay(el)) {
        el.style.setProperty('display', 'none', 'important');
        el.dataset.sabOverlayHidden = '1';
        hiddenNodes.add(el);
      }
      if (++processed >= 60) break;
    }
  }

  function scheduleScan(el) {
    if (!el || el.nodeType !== 1) return;
    if (el.dataset && el.dataset.sabOverlayHidden) return;
    pendingScan.add(el);
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(processPending);
    }
  }

  function startOverlayObserver() {
    if (overlayObserver) return;
    overlayObserver = new MutationObserver(mutations => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          scheduleScan(node);
          if (node.querySelectorAll) {
            node.querySelectorAll('div, section, aside, iframe, ins').forEach(scheduleScan);
          }
        }
        if (m.type === 'attributes' && m.target && m.target.nodeType === 1) {
          scheduleScan(m.target);
        }
      }
    });
    overlayObserver.observe(document.documentElement || document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'id']
    });
  }

  function stopOverlayObserver() {
    if (overlayObserver) {
      overlayObserver.disconnect();
      overlayObserver = null;
    }
    pendingScan.clear();
    scheduled = false;
    restoreHiddenNodes();
  }

  async function update(settings) {
    const allowedPage = /^https?:\/\//i.test(location.href);
    const active = Boolean(settings && settings.enabled && allowedPage &&
      !isWhitelisted(location.hostname, settings.whitelist));
    const cosmeticActive = active && settings.cosmeticEnabled !== false;
    const overlayActive = active && settings.overlayGuardEnabled !== false;

    if (cosmeticActive) {
      await applyStyle(COSMETIC_STYLE_ID, await loadJson('cosmetic-selectors.json'));
    } else {
      removeStyle(COSMETIC_STYLE_ID);
    }

    if (overlayActive) {
      await applyStyle(OVERLAY_STYLE_ID, await loadJson('overlay-selectors.json'));
      startOverlayObserver();
    } else {
      removeStyle(OVERLAY_STYLE_ID);
      stopOverlayObserver();
    }
  }

  async function init() {
    try {
      config = Object.assign({}, config, await loadJson('protection-config.json'));
    } catch (_) {}
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    await update(Object.assign({}, DEFAULT_SETTINGS, stored[STORAGE_KEY] || {}));
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[STORAGE_KEY]) {
      update(Object.assign({}, DEFAULT_SETTINGS, changes[STORAGE_KEY].newValue || {}));
    }
  });

  init();
})();
