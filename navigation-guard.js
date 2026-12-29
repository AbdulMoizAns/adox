/**
 * Isolated-world navigation guard (top frame only, http/https pages).
 * Handles capture-phase external link clicks, meta-refresh heuristics, and the
 * Shadow DOM warning/toast UI. Coordinates with main-guard.js over postMessage.
 * All user-provided strings are rendered with textContent (never innerHTML).
 *
 * Performance design:
 * - Declared top-frame only (all_frames: false), so no per-iframe instances.
 * - Settings are cached in memory and refreshed through chrome.storage.onChanged;
 *   storage is read once per page load, never in click/message handlers.
 * - protection-config.json is fetched lazily, and only while the guard is active.
 * - The meta-refresh MutationObserver is childList-only, filters META nodes in its
 *   callback, and disconnects a few seconds after window load; the Toast/Modal UI
 *   DOM is created lazily on first use.
 */
(function () {
  'use strict';

  const CHANNEL_ATTR = 'data-sab-channel';
  const MULTI_LABEL_SUFFIXES = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au',
    'co.jp', 'or.jp', 'ne.jp', 'com.br', 'com.cn', 'co.in', 'co.nz', 'co.za'
  ]);

  const META_OBSERVER_GRACE_MS = 3000;
  const channel = 'sab_' + Math.random().toString(36).slice(2) + '_' + Date.now().toString(36);

  // Synchronous defaults so meta-refresh protection is active from document_start,
  // before the async config fetch and settings read complete. MUST stay in sync
  // with protection-config.json (verified by the validation script).
  const SYNC_DEFAULTS = {
    knownAdDomains: [
      '2mdn.net', 'adform.net', 'admob.com', 'adnxs.com', 'adroll.com',
      'ads-twitter.com', 'ads.linkedin.com', 'ads.pubmatic.com', 'ads.yahoo.com',
      'adsafeprotected.com', 'adservice.google.com', 'adsrvr.org', 'amazon-adsystem.com',
      'analytics.google.com', 'bat.bing.com', 'bidswitch.net', 'casalemedia.com',
      'chartbeat.net', 'clickserve.dartsearch.net', 'criteo.com', 'doubleclick.net',
      'doubleverify.com', 'google-analytics.com', 'googleads.g.doubleclick.net',
      'googleadservices.com', 'googlesyndication.com', 'googletagmanager.com',
      'googletagservices.com', 'hotjar.com', 'indexww.com', 'moatads.com',
      'openx.net', 'outbrain.com', 'pixel.facebook.com', 'pubmatic.com',
      'quantserve.com', 'rubiconproject.com', 'scorecardresearch.com',
      'sharethrough.com', 'stats.g.doubleclick.net', 'taboola.com', 'tremorad.com',
      'yieldmo.com', 'zemanta.com'
    ],
    safeSchemes: ['mailto:', 'tel:', 'sms:'],
    metaRefreshMaxDelaySec: 2
  };

  let config = Object.assign({
    overlayAdMarkers: [],
    pushPromptMarkers: []
  }, SYNC_DEFAULTS);
  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    navigationGuardEnabled: true,
    overlayGuardEnabled: true,
    notificationGuardEnabled: true,
    whitelist: []
  });
  let settings = Object.assign({}, DEFAULT_SETTINGS);
  // Until storage answers we do not know whether this site is whitelisted or
  // the blocker is off. Meta tags seen before then are queued (not acted on) so
  // a whitelisted page is never stopped during startup.
  let settingsLoaded = false;
  const pendingMeta = [];
  const processedMeta = new WeakSet();
  let preemptedMetaTarget = '';
  let preSettingsMetaTimers = [];

  const queue = [];
  let modalOpen = false;
  let host = null;
  let shadow = null;
  let toastContainer = null;
  let modalContainer = null;
  let configLoaded = false;
  let configPromise = null;
  let knownAdSet = new Set(config.knownAdDomains);
  let metaObserverStopped = false;
  let metaStopTimer = null;

  // --- Helpers -------------------------------------------------------------
  function parseUrl(raw, base) {
    try { return new URL(String(raw || '').trim(), base || location.href); }
    catch (_) { return null; }
  }

  function isWhitelisted(hostname, list) {
    if (!hostname || !Array.isArray(list)) return false;
    const host = String(hostname).toLowerCase();
    return list.some(d => host === d || host.endsWith('.' + d));
  }

  function registrableDomain(hostname) {
    const labels = String(hostname || '').toLowerCase().split('.').filter(Boolean);
    if (labels.length < 2) return labels.join('.');
    const lastTwo = labels.slice(-2).join('.');
    if (labels.length >= 3 && MULTI_LABEL_SUFFIXES.has(lastTwo)) {
      return labels.slice(-3).join('.');
    }
    return lastTwo;
  }

  function isSameSite(a, b) {
    if (!a || !b) return false;
    const ha = String(a).toLowerCase();
    const hb = String(b).toLowerCase();
    return ha === hb || registrableDomain(ha) === registrableDomain(hb);
  }

  function isKnownAd(url) {
    if (!url) return false;
    let host = url.hostname.toLowerCase();
    while (host) {
      if (knownAdSet.has(host)) return true;
      const dot = host.indexOf('.');
      if (dot === -1) break;
      host = host.slice(dot + 1);
    }
    return false;
  }

  function isSafeScheme(url) {
    return (config.safeSchemes || []).some(s => url.protocol.toLowerCase() === s.toLowerCase());
  }

  function guardActive() {
    return Boolean(settingsLoaded && settings.enabled && settings.navigationGuardEnabled &&
      !isWhitelisted(location.hostname, settings.whitelist));
  }

  function sendMessage(msg) {
    return new Promise(resolve => {
      chrome.runtime.sendMessage(msg, response => resolve(response));
    });
  }

  function buildConfig() {
    return Object.assign({}, config, {
      enabled: settings.enabled,
      navigationGuardEnabled: settings.navigationGuardEnabled,
      notificationGuardEnabled: settings.notificationGuardEnabled,
      whitelist: settings.whitelist
    });
  }

  function publishConfig() {
    if (document.documentElement) {
      document.documentElement.setAttribute(CHANNEL_ATTR, channel);
    }
    window.postMessage({ channel: channel, type: 'SAB_CONFIG', config: buildConfig() }, '*');
  }

  // --- Shadow DOM UI -------------------------------------------------------
  function ensureUi() {
    if (host) return;
    host = document.createElement('div');
    host.setAttribute('data-simple-ad-blocker-ui', '');
    shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = [
      ':host { all: initial; font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #0f172a; }',
      '.backdrop { position: fixed; inset: 0; z-index: 2147483646; background: rgba(15,23,42,.55); display: flex; align-items: center; justify-content: center; padding: 16px; }',
      '.modal { width: min(420px, 100%); background: #fff; border-radius: 12px; box-shadow: 0 20px 50px rgba(0,0,0,.35); padding: 18px 20px; }',
      '.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #dbeafe; color: #1d4ed8; font-size: 10px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; margin-bottom: 8px; }',
      '.badge--warn { background: #fef3c7; color: #92400e; }',
      'h2 { margin: 0 0 8px; font-size: 16px; }',
      'p { margin: 0 0 8px; color: #475569; }',
      '.target { padding: 8px 10px; background: #f1f5f9; border-radius: 8px; font: 12px ui-monospace, Menlo, Consolas, monospace; overflow-wrap: anywhere; margin-bottom: 14px; }',
      '.actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }',
      'button { padding: 8px 12px; border-radius: 8px; border: 1px solid #cbd5e1; background: #fff; color: #0f172a; font: inherit; font-weight: 600; cursor: pointer; }',
      'button:hover { background: #f8fafc; }',
      '.primary { background: #2563eb; border-color: #2563eb; color: #fff; }',
      '.primary:hover { background: #1d4ed8; }',
      '.danger { background: #dc2626; border-color: #dc2626; color: #fff; }',
      '.danger:hover { background: #b91c1c; }',
      '.toasts { position: fixed; right: 16px; bottom: 16px; z-index: 2147483645; display: flex; flex-direction: column; gap: 8px; max-width: 320px; }',
      '.toast { background: #0f172a; color: #f8fafc; border-radius: 8px; padding: 10px 12px; box-shadow: 0 8px 24px rgba(0,0,0,.25); font-size: 12px; overflow-wrap: anywhere; }'
    ].join('\n');
    shadow.appendChild(style);

    toastContainer = document.createElement('div');
    toastContainer.className = 'toasts';
    modalContainer = document.createElement('div');
    shadow.append(toastContainer, modalContainer);

    (document.documentElement || document.body || document).appendChild(host);
  }

  function showToast(message) {
    ensureUi();
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    toastContainer.appendChild(el);
    while (toastContainer.children.length > 3) toastContainer.firstChild.remove();
    setTimeout(() => el.remove(), 3500);
  }

  function clearModal() {
    modalContainer.replaceChildren();
    modalOpen = false;
    pumpQueue();
  }

  function pumpQueue() {
    if (modalOpen || !queue.length) return;
    const item = queue.shift();
    modalOpen = true;
    renderModal(item);
  }

  function addButton(actions, label, className, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = label;
    // Execute synchronously inside the click handler to preserve the user gesture.
    btn.addEventListener('click', () => {
      try { onClick(); } finally { clearModal(); }
    });
    actions.appendChild(btn);
  }

  function renderModal(item) {
    ensureUi();
    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');

    const badge = document.createElement('span');
    badge.className = 'badge' + (item.warning ? ' badge--warn' : '');
    badge.textContent = item.badge || 'Protection';

    const title = document.createElement('h2');
    title.textContent = item.title || 'Blocked';

    const desc = document.createElement('p');
    desc.textContent = item.message || '';

    const target = document.createElement('div');
    target.className = 'target';
    target.textContent = item.url || '';

    const actions = document.createElement('div');
    actions.className = 'actions';

    addButton(actions, 'Block', 'danger', () => item.onBlock && item.onBlock());
    addButton(actions, 'Allow this site', '', () => {
      const current = location.hostname;
      if (current) {
        const next = Array.from(new Set((settings.whitelist || []).concat(current)));
        sendMessage({ type: 'SET_WHITELIST', value: next });
      }
      if (item.onAllow) item.onAllow();
    });
    addButton(actions, 'Allow once', 'primary', () => item.onAllow && item.onAllow());

    modal.append(badge, title, desc, target, actions);
    backdrop.appendChild(modal);
    modalContainer.replaceChildren(backdrop);
  }

  function enqueueWarning(item) {
    queue.push(item);
    if (queue.length > 3) queue.shift();
    pumpQueue();
  }

  // --- MAIN-world event handling -------------------------------------------
  function resolveIntervention(id, allow) {
    window.postMessage({ channel: channel, type: 'SAB_RESOLVE', id: id, allow: allow }, '*');
  }

  function handleMainEvent(data) {
    if (typeof data.id !== 'number' || !Number.isFinite(data.id)) return;
    if (data.event === 'deeplink') {
      enqueueWarning({
        badge: 'Deep link',
        warning: true,
        title: 'Deep link / custom scheme',
        message: 'This page wants to open an external app or custom protocol.',
        url: data.url || '',
        onAllow: () => resolveIntervention(data.id, true),
        onBlock: () => resolveIntervention(data.id, false)
      });
      return;
    }
    if (data.reason === 'automatic' || data.reason === 'third-party' ||
        data.reason === 'automatic-redirect' || data.reason === 'prompt') {
      const titles = {
        popup: 'Automatic popup blocked',
        redirect: 'Automatic redirect blocked',
        notification: data.reason === 'prompt' ? 'Notification permission requested' : 'Notification prompt'
      };
      const messages = {
        popup: 'This site tried to open a popup or popunder.',
        redirect: 'This page tried to redirect you to a third-party site automatically.',
        notification: data.reason === 'prompt'
          ? 'This site wants to send you browser notifications. Allow only if you trust it.'
          : 'This site is requesting permission to send push notifications.'
      };
      if (data.reason === 'third-party' && data.event === 'popup') {
        titles.popup = 'Popup blocked';
      }
      const url = data.url || '(no URL)';
      enqueueWarning({
        badge: data.event === 'notification' ? 'Notifications' : 'Navigation guard',
        warning: true,
        title: titles[data.event] || 'External action blocked',
        message: messages[data.event] || 'An external navigation was intercepted.',
        url: url,
        onAllow: () => resolveIntervention(data.id, true),
        onBlock: () => resolveIntervention(data.id, false)
      });
    }
  }

  window.addEventListener('message', event => {
    // Only messages this document sent to itself over the per-document channel are trusted.
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.channel !== channel) return;

    if (data.type === 'SAB_TOAST') {
      showToast(data.message || 'Blocked.');
    } else if (data.type === 'SAB_EVENT') {
      handleMainEvent(data);
    }
  });

  // --- Capture-phase anchor click protection -------------------------------
  function findAnchor(path) {
    for (const node of path) {
      if (node && node.nodeType === 1 &&
          (node.tagName === 'A' || node.tagName === 'AREA') && node.hasAttribute('href')) {
        return node;
      }
    }
    return null;
  }

  function navigateBypass(url, anchorTarget) {
    if (anchorTarget && /^_blank$/i.test(anchorTarget)) {
      window.open(url, '_blank');
    } else if (anchorTarget && anchorTarget !== '_self' && /^[a-zA-Z][\w-]*$/.test(anchorTarget)) {
      window.open(url, anchorTarget);
    } else {
      window.location.assign(url);
    }
  }

  document.addEventListener('click', event => {
    if (!guardActive() || event.defaultPrevented || event.button !== 0 ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;

    const anchor = findAnchor(event.composedPath ? event.composedPath() : []);
    if (!anchor) return;

    const rawHref = String(anchor.getAttribute('href') || '').trim();
    if (!rawHref || rawHref.startsWith('#') || /^javascript:/i.test(rawHref)) return;
    const url = parseUrl(rawHref);
    if (!url) return;
    if (/^https?:$/i.test(url.protocol) && isSameSite(url.hostname, location.hostname)) return;
    if (isSafeScheme(url)) return;

    if (isKnownAd(url)) {
      event.preventDefault();
      showToast('Blocked ad link: ' + url.hostname);
      return;
    }

    event.preventDefault();
    if (!/^https?:$/i.test(url.protocol)) {
      enqueueWarning({
        badge: 'Deep link',
        warning: true,
        title: 'Deep link / custom scheme',
        message: 'A link on this page wants to launch an external application or custom protocol.',
        url: rawHref,
        onAllow: () => navigateBypass(url.href, anchor.getAttribute('target')),
        onBlock: () => {}
      });
      return;
    }

    enqueueWarning({
      badge: 'External link',
      warning: true,
      title: 'Leaving this site',
      message: 'You are about to open a link to a third-party domain.',
      url: url.href,
      onAllow: () => navigateBypass(url.href, anchor.getAttribute('target')),
      onBlock: () => {}
    });
  }, true);

  // Chrome schedules a pending meta refresh when the tag is parsed and does NOT
  // cancel it when the tag is removed or edited. Calling window.stop() before that
  // navigation fires is the only way to cancel it from a content script. For short
  // delays we stop right before the refresh would fire so the page can finish loading.
  function cancelPendingRefresh(delaySec) {
    const delayMs = Math.max(0, (Number(delaySec) || 0) * 1000);
    // Re-check at fire time: if the user whitelisted/disabled protection while a
    // delayed cancel was pending, the page must be allowed to continue.
    const stop = () => {
      if (!guardActive()) return;
      try { window.stop(); } catch (_) {}
    };
    if (document.readyState === 'complete' || delayMs <= 400) {
      stop();
      return;
    }
    setTimeout(stop, delayMs - 350);
  }

  // --- Meta refresh detection ----------------------------------------------
  function parseMetaRefresh(el) {
    const httpEquiv = el.getAttribute('http-equiv') || '';
    if (!/^refresh$/i.test(httpEquiv.trim())) return null;
    const content = el.getAttribute('content') || '';
    const match = /^\s*(\d*(?:\.\d+)?)\s*(?:;\s*url\s*=\s*(.+))?$/i.exec(content);
    if (!match || !match[2]) return null;
    const delay = parseFloat(match[1] || '0');
    const rawTarget = match[2].trim().replace(/^["']|["']$/g, '');
    const url = parseUrl(rawTarget);
    if (!url) return null;
    return { delay: delay, rawTarget: rawTarget, url: url };
  }

  function isExemptMetaTarget(url) {
    if (!url || isSafeScheme(url)) return true;
    if (/^https?:$/i.test(url.protocol) && isSameSite(url.hostname, location.hostname)) return true;
    return false;
  }

  function clearPreSettingsMetaTimers() {
    preSettingsMetaTimers.forEach(clearTimeout);
    preSettingsMetaTimers = [];
  }

  // Before stored settings arrive we do not know whether this site is
  // whitelisted, but a fast meta refresh could already navigate away. Stop it
  // just in time (optimistically); if settings then say the site is exempt, the
  // intended navigation is re-issued from the target URL we saved here.
  function armPreSettingsMetaPreempt(delaySec, href) {
    const delayMs = Math.max(0, (Number(delaySec) || 0) * 1000);
    const fire = () => {
      if (settingsLoaded || preemptedMetaTarget) return;
      preemptedMetaTarget = href;
      try { window.stop(); } catch (_) {}
    };
    if (delayMs <= 400 || document.readyState === 'complete') fire();
    else preSettingsMetaTimers.push(setTimeout(fire, delayMs - 350));
  }

  function inspectMeta(el) {
    if (!el || el.nodeType !== 1 || el.tagName !== 'META') return;
    if (processedMeta.has(el)) return;
    const info = parseMetaRefresh(el);
    if (!info) return;

    if (!settingsLoaded) {
      // Queue (bounded) until settings load; parser-inserted metas are also
      // discovered by the post-load document scan, but queued nodes cover ones
      // that get moved or removed before then.
      if (!pendingMeta.includes(el) && pendingMeta.length < 60) pendingMeta.push(el);
      if (!isExemptMetaTarget(info.url)) {
        armPreSettingsMetaPreempt(info.delay, info.url.href);
      }
      return;
    }

    processedMeta.add(el);
    if (!guardActive()) return;
    if (isExemptMetaTarget(info.url)) return;
    const delay = info.delay;
    const rawTarget = info.rawTarget;
    const url = info.url;

    if (isKnownAd(url)) {
      el.remove();
      cancelPendingRefresh(delay);
      showToast('Blocked meta refresh to ad domain: ' + url.hostname);
      return;
    }

    if (!/^https?:$/i.test(url.protocol)) {
      el.remove();
      cancelPendingRefresh(delay);
      enqueueWarning({
        badge: 'Deep link',
        warning: true,
        title: 'Meta refresh deep link',
        message: 'This page attempted an automatic redirect to a custom protocol.',
        url: rawTarget,
        onAllow: () => window.location.assign(url.href),
        onBlock: () => {}
      });
      return;
    }

    if (delay <= (config.metaRefreshMaxDelaySec || 2)) {
      el.remove();
      cancelPendingRefresh(delay);
      enqueueWarning({
        badge: 'Redirect guard',
        warning: true,
        title: 'Automatic redirect blocked',
        message: 'This page attempted a fast redirect to a third-party domain.',
        url: url.href,
        onAllow: () => window.location.assign(url.href),
        onBlock: () => {}
      });
    }
  }

  function scanForMeta(root) {
    if (!root) return;
    if (root.nodeType === 1 && root.tagName === 'META') inspectMeta(root);
    if (root.querySelectorAll) {
      root.querySelectorAll('meta[http-equiv]').forEach(inspectMeta);
    }
  }

  function processPendingMeta() {
    if (!settingsLoaded) return;
    clearPreSettingsMetaTimers();
    const queued = pendingMeta.splice(0);
    if (!guardActive()) {
      // The page is whitelisted/disabled: replay a refresh that was halted
      // optimistically before settings could be read.
      if (preemptedMetaTarget) {
        const target = preemptedMetaTarget;
        preemptedMetaTarget = '';
        try { window.location.assign(target); } catch (_) {}
      }
      return;
    }
    preemptedMetaTarget = '';
    queued.forEach(inspectMeta);
    scanForMeta(document);
  }

  const metaObserver = new MutationObserver(mutations => {
    if (metaObserverStopped) return;
    for (const m of mutations) {
      for (const node of m.addedNodes) scanForMeta(node);
    }
  });

  // The observer is only needed while the document is parsing/loading and for a
  // short grace window after load (covers parser-inserted and early script-inserted
  // meta refreshes). It then disconnects, so idle pages pay zero observer cost.
  function stopMetaObserver() {
    if (metaObserverStopped) return;
    metaObserverStopped = true;
    if (metaStopTimer) { clearTimeout(metaStopTimer); metaStopTimer = null; }
    metaObserver.disconnect();
  }

  function scheduleMetaObserverStop() {
    if (metaObserverStopped || metaStopTimer) return;
    const arm = () => {
      if (metaObserverStopped || metaStopTimer) return;
      metaStopTimer = setTimeout(stopMetaObserver, META_OBSERVER_GRACE_MS);
    };
    if (document.readyState === 'complete') arm();
    else window.addEventListener('load', arm, { once: true });
  }

  // --- Initialization ------------------------------------------------------
  // protection-config.json is fetched at most once per page and only when the
  // guard is actually active on this site (skipped for disabled/whitelisted sites).
  function ensureConfig() {
    if (configLoaded) return Promise.resolve(config);
    if (!configPromise) {
      configPromise = fetch(chrome.runtime.getURL('protection-config.json'))
        .then(r => r.ok ? r.json() : {})
        .catch(err => {
          console.warn('[Simple Ad Blocker] Could not load protection config:', err);
          return {};
        });
    }
    return configPromise.then(loaded => {
      config = Object.assign({}, config, loaded);
      knownAdSet = new Set((config.knownAdDomains || []).map(d => String(d).toLowerCase()));
      configLoaded = true;
      return config;
    });
  }

  async function refreshSettings() {
    try {
      const stored = await chrome.storage.local.get('settings');
      settings = Object.assign({}, DEFAULT_SETTINGS, stored.settings || {});
    } catch (err) {
      console.warn('[Simple Ad Blocker] Could not read settings:', err);
      settings = Object.assign({}, DEFAULT_SETTINGS);
    }
    settingsLoaded = true;
    publishConfig();
    processPendingMeta();
    if (guardActive() && !configLoaded) ensureConfig();
  }

  function init() {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.settings) return;
      // Reset to defaults when storage is cleared (newValue is undefined).
      settings = Object.assign({}, DEFAULT_SETTINGS, changes.settings.newValue || {});
      publishConfig();
      if (guardActive() && !configLoaded) ensureConfig();
    });
    refreshSettings();
  }

  // Register the observer synchronously at document_start so parser-inserted
  // <meta http-equiv="refresh"> tags are captured (and queued until settings
  // load) before the async init finishes.
  scanForMeta(document);
  metaObserver.observe(document, { childList: true, subtree: true });
  scheduleMetaObserverStop();

  init();
})();
