/**
 * MAIN-world navigation guard (declared with "world": "MAIN" in manifest.json).
 * Runs before page scripts at document_start to guard window.open,
 * Notification.requestPermission, and ServiceWorkerRegistration.showNotification.
 *
 * Note: location.assign / location.replace / location.href cannot be wrapped here
 * because Location members are [LegacyUnforgeable] own properties of `location`
 * in Chromium. Script-driven full-page redirects are therefore handled only for
 * known ad destinations, through declarativeNetRequest main_frame rules.
 *
 * Communicates with the isolated-world navigation-guard.js via window.postMessage
 * using a per-document channel token. It never uses eval or dynamic code injection.
 *
 * Performance: declared top-frame only and scoped to http/https pages (never
 * iframes, chrome://, file://, ftp:// or extension pages). It only installs
 * passive wrappers and a message listener; no polling, DOM scanning or storage
 * access happens here, so the cost on pages that never call the guarded APIs is
 * just a few function objects. Settings arrive once through SAB_CONFIG and live
 * in memory; SYNC_CONFIG is the pre-handshake default.
 */
(function () {
  'use strict';

  // Small public-suffix heuristic for same-site checks (avoids full PSL dependency).
  const MULTI_LABEL_SUFFIXES = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au',
    'co.jp', 'or.jp', 'ne.jp', 'com.br', 'com.cn', 'co.in', 'co.nz', 'co.za'
  ]);

  let channel = null;
  let handshakeDone = false;
  let outbox = [];
  const configWaiters = [];

  // Synchronous defaults so protection is active from document_start, before the
  // isolated world finishes its async config/settings load. MUST stay in sync
  // with protection-config.json (verified by the validation script).
  const SYNC_CONFIG = {
    enabled: true,
    navigationGuardEnabled: true,
    notificationGuardEnabled: true,
    whitelist: [],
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
    ]
  };
  let config = Object.assign({}, SYNC_CONFIG);
  let knownAdSet = new Set(config.knownAdDomains);

  function refreshKnownAds() {
    knownAdSet = new Set((config.knownAdDomains || []).map(d => String(d).toLowerCase()));
  }

  const pending = new Map(); // id -> { allow, deny }
  let nextId = 1;

  function getChannel() {
    return document.documentElement && document.documentElement.getAttribute('data-sab-channel');
  }

  // Before the channel handshake completes, events are queued so early inline
  // scripts still produce a visible warning once the isolated world is ready.
  function post(type, payload, section) {
    if (!channel) {
      if (outbox.length < 25) outbox.push({ type: type, payload: payload || {}, section: section || null });
      return;
    }
    window.postMessage(Object.assign({ channel: channel, type: type }, payload || {}), '*');
  }

  function flushOutbox() {
    const queued = outbox;
    outbox = [];
    queued.forEach(item => {
      window.postMessage(Object.assign({ channel: channel, type: item.type }, item.payload), '*');
    });
  }

  // Defer decisions that depend on real settings until the first SAB_CONFIG
  // arrives. This avoids denying/blocking actions on whitelisted sites before
  // the isolated world has read chrome.storage.
  function onConfigReady(fn) {
    if (handshakeDone) return Promise.resolve().then(fn);
    return new Promise((resolve, reject) => {
      configWaiters.push({ fn: fn, resolve: resolve, reject: reject });
    });
  }

  function register(allow, deny, section) {
    const id = nextId++;
    pending.set(id, { allow: allow, deny: deny || (() => {}), section: section || null });
    setTimeout(() => {
      if (pending.has(id)) {
        const entry = pending.get(id);
        pending.delete(id);
        try { entry.deny(); } catch (_) {}
      }
    }, 60000);
    return id;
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

  function parseUrl(raw) {
    try {
      return new URL(String(raw || '').trim(), location.href);
    } catch (_) {
      return null;
    }
  }

  function isKnownAd(url) {
    if (!url) return false;
    // O(number of labels) lookups against a Set instead of scanning the full domain list.
    let host = url.hostname.toLowerCase();
    while (host) {
      if (knownAdSet.has(host)) return true;
      const dot = host.indexOf('.');
      if (dot === -1) break;
      host = host.slice(dot + 1);
    }
    return false;
  }

  function hasGesture() {
    return Boolean(navigator.userActivation && navigator.userActivation.isActive);
  }

  function guardActive(section) {
    const key = section === 'navigation' ? 'navigationGuardEnabled'
      : section === 'notification' ? 'notificationGuardEnabled'
      : section;
    return Boolean(config.enabled && config[key] && !isWhitelisted(location.hostname, config.whitelist));
  }

  function showToast(message, section) {
    post('SAB_TOAST', { message: message }, section);
  }

  function requestIntervention(event, reason, url, allow, deny) {
    const section = event === 'notification' ? 'notification' : 'navigation';
    const id = register(allow, deny, section);
    post('SAB_EVENT', { event: event, reason: reason, url: url, id: id }, section);
  }

  // --- window.open ---------------------------------------------------------
  const originalOpen = window.open;
  function guardedOpen(url, target, features) {
    const raw = url == null ? '' : String(url).trim();
    const siteWhitelisted = !guardActive('navigation');
    const parsed = parseUrl(raw);
    const isBlank = !raw || /^about:blank$/i.test(raw);

    if (siteWhitelisted || isBlank || !parsed) {
      return originalOpen.call(window, url, target, features);
    }

    if (isKnownAd(parsed)) {
      showToast('Blocked ad popup: ' + parsed.hostname, 'navigation');
      return null;
    }

    if (isSameSite(parsed.hostname, location.hostname)) {
      return originalOpen.call(window, url, target, features);
    }

    const allow = () => originalOpen.call(window, url, target, features);
    requestIntervention(
      'popup',
      hasGesture() ? 'third-party' : 'automatic',
      parsed.href,
      allow,
      () => null
    );
    return null;
  }

  try {
    Object.defineProperty(window, 'open', {
      value: guardedOpen,
      writable: false,
      configurable: false
    });
  } catch (_) {
    // Some environments disallow redefining window.open; DNR still protects network requests.
  }

  // --- Notification permission & unwanted push notifications ---------------
  if (typeof window.Notification !== 'undefined' && Notification.requestPermission) {
    const originalRequestPermission = Notification.requestPermission.bind(Notification);
    try {
      Object.defineProperty(Notification, 'requestPermission', {
        value: function () {
          const args = Array.prototype.slice.call(arguments);
          const gestured = hasGesture();
          return onConfigReady(() => {
            if (!guardActive('notification')) {
              return originalRequestPermission.apply(Notification, args);
            }
            if (!gestured) {
              showToast('Blocked automatic notification permission prompt.', 'notification');
              return 'denied';
            }
            return new Promise(resolve => {
              requestIntervention(
                'notification', 'prompt', location.origin,
                () => {
                  try {
                    Promise.resolve(originalRequestPermission.apply(Notification, args))
                      .then(resolve, () => resolve('denied'));
                  } catch (_) {
                    resolve('denied');
                  }
                },
                () => resolve('denied')
              );
            });
          });
        },
        writable: false,
        configurable: true
      });
    } catch (_) {}
  }

  if (typeof window.ServiceWorkerRegistration !== 'undefined' &&
      ServiceWorkerRegistration.prototype.showNotification) {
    const originalShowNotification = ServiceWorkerRegistration.prototype.showNotification;
    try {
      Object.defineProperty(ServiceWorkerRegistration.prototype, 'showNotification', {
        value: function (title, options) {
          const registration = this;
          const gestured = hasGesture();
          return onConfigReady(() => {
            if (guardActive('notification') && !gestured) {
              showToast('Suppressed unsolicited site notification: ' + String(title || '').slice(0, 60), 'notification');
              return undefined;
            }
            return originalShowNotification.call(registration, title, options);
          });
        },
        writable: true,
        configurable: true
      });
    } catch (_) {}
  }

  // --- Message bridge with isolated world ----------------------------------
  window.addEventListener('message', event => {
    if (event.source !== window || !event.data || typeof event.data !== 'object') return;
    const data = event.data;

    if (data.type === 'SAB_CONFIG') {
      const domChannel = getChannel();
      if (!domChannel || data.channel !== domChannel) return;
      const firstConfig = !handshakeDone;
      channel = domChannel;
      config = Object.assign({}, config, data.config || {});
      refreshKnownAds();

      if (firstConfig) {
        handshakeDone = true;
        const exempt = !config.enabled || isWhitelisted(location.hostname, config.whitelist);
        if (exempt) {
          // This site is actually whitelisted / disabled: release anything that was
          // intercepted while the handshake was still in flight, and drop the queued
          // warnings so the user sees nothing on an exempt site.
          outbox = [];
          pending.forEach((entry, id) => {
            pending.delete(id);
            try { entry.allow(); } catch (_) {}
          });
        } else {
          // Release only intercepts whose own guard section is disabled.
          pending.forEach((entry, id) => {
            if (!guardActive(entry.section)) {
              pending.delete(id);
              try { entry.allow(); } catch (_) {}
            }
          });
          outbox = outbox.filter(item => !item.section || guardActive(item.section));
          flushOutbox();
        }
        const waiters = configWaiters.splice(0);
        waiters.forEach(waiter => {
          try {
            Promise.resolve(waiter.fn()).then(waiter.resolve, waiter.reject);
          } catch (err) {
            waiter.reject(err);
          }
        });
      } else {
        // Live config update (e.g. toggle/whitelist change): release pending
        // interventions belonging to a guard section that was just disabled.
        pending.forEach((entry, id) => {
          if (entry.section && !guardActive(entry.section)) {
            pending.delete(id);
            try { entry.allow(); } catch (_) {}
          }
        });
      }
      return;
    }

    if (data.type === 'SAB_RESOLVE') {
      if (!channel || data.channel !== channel) return;
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      try {
        if (data.allow) entry.allow();
        else entry.deny();
      } catch (err) {
        console.warn('[Simple Ad Blocker] Could not complete allowed action:', err);
      }
    }
  });
})();
