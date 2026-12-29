/**
 * Shared constants, validation, and rule-building helpers.
 * Loaded by background.js (via importScripts) and by popup/options pages
 * (via <script src>). Pure logic only: no DOM and no side effects.
 */
(function (root) {
  'use strict';

  const RULESET_ID = 'ruleset_core';
  const STORAGE_KEY_SETTINGS = 'settings';
  const STORAGE_KEY_STATS = 'stats';

  // Rule ID ranges are disjoint from static rules (1..62 in rules.json)
  // and from each other, so dynamic rules can never collide.
  const WHITELIST_ID_BASE = 1000000;
  const CUSTOM_ID_BASE = 2000000;
  const WHITELIST_PRIORITY = 1000; // Higher than any block rule.
  const CUSTOM_PRIORITY = 10;      // Higher than static rules.
  const STATIC_PRIORITY = 1;

  // All resource types known to Chrome >= 120, used for unconditional allow rules.
  const ALL_RESOURCE_TYPES = [
    'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font',
    'object', 'xmlhttprequest', 'ping', 'csp_report', 'media',
    'websocket', 'other'
  ];

  // Block rules deliberately exclude main_frame so a user rule cannot make
  // a website impossible to navigate to.
  const BLOCKABLE_RESOURCE_TYPES = ALL_RESOURCE_TYPES.filter(t => t !== 'main_frame');

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    cosmeticEnabled: true,
    navigationGuardEnabled: true,
    overlayGuardEnabled: true,
    notificationGuardEnabled: true,
    whitelist: [],
    customRules: []
  });

  const DEFAULT_STATS = Object.freeze({
    totalBlocked: 0,
    lastMatchedTimestamp: 0
  });

  /** Conservative dynamic rule quota (Chrome 121+ exposes 30000 for safe rules). */
  function getDynamicRuleLimit() {
    const api = root.chrome && root.chrome.declarativeNetRequest;
    const limit = api && typeof api.MAX_NUMBER_OF_DYNAMIC_RULES === 'number'
      ? api.MAX_NUMBER_OF_DYNAMIC_RULES
      : 5000;
    return Math.min(limit, 30000);
  }

  /**
   * Validate and canonicalize a hostname (IDN -> punycode).
   * Accepts optional leading "*." and trailing "."; rejects schemes, paths, ports, and IPs.
   * @returns {string} canonical ASCII hostname
   */
  function parseHostname(raw) {
    const value = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!value) throw new Error('Domain cannot be empty.');
    if (value.length > 253) throw new Error('Domain is too long (maximum 253 characters).');
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      throw new Error('Enter a domain only (without http:// or https://).');
    }
    if (/[\s/@:?#*\\]/.test(value.replace(/^\*\./, ''))) {
      throw new Error('Enter a domain only (no wildcards, path, port, or credentials).');
    }

    const cleaned = value.replace(/^\*\./, '').replace(/\.$/, '');
    if (!cleaned) throw new Error('Invalid domain.');

    let hostname;
    try {
      hostname = new URL('https://' + cleaned + '/').hostname;
    } catch (_) {
      throw new Error('Invalid domain: "' + value + '".');
    }

    if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.includes(':')) {
      throw new Error('IP addresses are not supported; enter a domain name.');
    }

    const labels = hostname.split('.');
    if (hostname !== 'localhost') {
      if (labels.length < 2) throw new Error('Enter a full domain name, e.g. example.com.');
      if (!labels.every(l => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
        throw new Error('Invalid domain: "' + value + '".');
      }
      if (labels[labels.length - 1].length < 2) {
        throw new Error('Invalid top-level domain in "' + value + '".');
      }
    }
    return hostname;
  }

  /** True if hostname equals domain or is a subdomain of it. */
  function isWhitelisted(hostname, whitelist) {
    const host = String(hostname || '').toLowerCase();
    if (!host || !Array.isArray(whitelist)) return false;
    return whitelist.some(domain => host === domain || host.endsWith('.' + domain));
  }

  /** Validate a DNR urlFilter pattern (pattern matching syntax, not regex). */
  function validateUrlFilter(filter) {
    if (filter.length > 2048) throw new Error('URL filter is too long (maximum 2048 characters).');
    if (!/^[\x21-\x7e]+$/.test(filter)) {
      throw new Error('URL filters must contain only printable ASCII without spaces.');
    }
    if (filter.startsWith('||*')) {
      throw new Error('A pattern cannot start with "||*". Use "*" instead.');
    }

    let body = filter;
    if (body.startsWith('||')) body = body.slice(2);
    else if (body.startsWith('|')) body = body.slice(1);
    if (body.endsWith('|')) body = body.slice(0, -1);
    if (body.includes('|')) {
      throw new Error('Anchors "|" / "||" are only allowed at the start or end of a filter.');
    }
    if (!body) {
      throw new Error('Add a pattern between the anchor characters.');
    }
    if (/^[*^]+$/.test(body)) {
      throw new Error('A filter cannot consist only of wildcard/separator characters.');
    }
    return filter;
  }

  /**
   * Parse one or more custom rule lines into DNR rule conditions.
   * Supported line formats:
   *   example.com                 -> requestDomains (domain + subdomains)
   *   ||ads.example.com^          -> urlFilter (DNR pattern syntax)
   *   https://example.com/ads/*   -> anchored urlFilter
   *   /banner/creative.js         -> urlFilter substring/pattern
   * Lines starting with '#' or '!' are comments.
   *
   * @param {string|string[]} input
   * @returns {{rules: Array<{raw: string, condition: object}>, errors: Array<{line: number, message: string}>}}
   */
  function parseCustomRules(input) {
    const lines = Array.isArray(input) ? input : String(input || '').split(/\r?\n/);
    const rules = [];
    const errors = [];

    lines.forEach((entry, index) => {
      const line = String(entry).trim();
      const lineNo = index + 1;
      if (!line || line.startsWith('#') || line.startsWith('!')) return;

      try {
        let condition;
        if (/^https?:\/\/\S+$/i.test(line)) {
          condition = {
            urlFilter: validateUrlFilter('|' + line),
            resourceTypes: BLOCKABLE_RESOURCE_TYPES.slice()
          };
        } else if (/^[a-z0-9._-]+$/i.test(line) && (line.includes('.') || line.toLowerCase() === 'localhost')) {
          condition = {
            requestDomains: [parseHostname(line)],
            resourceTypes: BLOCKABLE_RESOURCE_TYPES.slice()
          };
        } else {
          condition = {
            urlFilter: validateUrlFilter(line),
            resourceTypes: BLOCKABLE_RESOURCE_TYPES.slice()
          };
        }
        rules.push({ raw: line, condition: condition });
      } catch (err) {
        errors.push({ line: lineNo, message: err.message });
      }
    });

    return { rules, errors };
  }

  /**
   * Validate and normalize a complete settings object (used for import/export).
   * Throws an Error describing the first problem found.
   */
  function normalizeSettings(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Settings must be a JSON object.');
    }

    const errors = [];
    const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : true;
    const cosmeticEnabled = typeof raw.cosmeticEnabled === 'boolean' ? raw.cosmeticEnabled : true;
    const navigationGuardEnabled = typeof raw.navigationGuardEnabled === 'boolean' ? raw.navigationGuardEnabled : true;
    const overlayGuardEnabled = typeof raw.overlayGuardEnabled === 'boolean' ? raw.overlayGuardEnabled : true;
    const notificationGuardEnabled = typeof raw.notificationGuardEnabled === 'boolean' ? raw.notificationGuardEnabled : true;

    if (raw.whitelist != null && !Array.isArray(raw.whitelist)) {
      errors.push('"whitelist" must be an array of domain strings.');
    }
    if (raw.customRules != null && !Array.isArray(raw.customRules)) {
      errors.push('"customRules" must be an array of rule strings.');
    }
    if (errors.length) throw new Error(errors.join(' '));

    const whitelist = [];
    const seenDomains = new Set();
    (raw.whitelist || []).forEach((entry, i) => {
      try {
        const domain = parseHostname(entry);
        if (!seenDomains.has(domain)) {
          seenDomains.add(domain);
          whitelist.push(domain);
        }
      } catch (err) {
        errors.push('Whitelist entry #' + (i + 1) + ': ' + err.message);
      }
    });

    const parsed = parseCustomRules(raw.customRules || []);
    parsed.errors.forEach(e => errors.push('Custom rule on line ' + e.line + ': ' + e.message));

    if (errors.length) throw new Error(errors.slice(0, 5).join('\n') + (errors.length > 5 ? '\n…and more errors.' : ''));

    const limit = getDynamicRuleLimit();
    const needed = whitelist.length * 2 + parsed.rules.length;
    if (needed > limit) {
      throw new Error('These settings require ' + needed + ' dynamic rules, exceeding the Chrome limit of ' + limit + '.');
    }

    return {
      enabled,
      cosmeticEnabled,
      navigationGuardEnabled,
      overlayGuardEnabled,
      notificationGuardEnabled,
      whitelist,
      customRules: parsed.rules.map(r => r.raw)
    };
  }

  /** Build the complete desired dynamic rule set for current settings. */
  function buildDynamicRules(settings) {
    const rules = [];
    settings.whitelist.forEach((domain, index) => {
      const base = WHITELIST_ID_BASE + index * 2;
      // Allow all requests initiated by pages on the whitelisted domain (incl. subdomains).
      rules.push({
        id: base,
        priority: WHITELIST_PRIORITY,
        action: { type: 'allow' },
        condition: {
          initiatorDomains: [domain],
          resourceTypes: ALL_RESOURCE_TYPES.slice()
        }
      });
      // Allow top-level navigations TO the whitelisted domain from any site.
      rules.push({
        id: base + 1,
        priority: WHITELIST_PRIORITY,
        action: { type: 'allow' },
        condition: {
          requestDomains: [domain],
          resourceTypes: ['main_frame']
        }
      });
    });

    settings.customRules.forEach((raw, index) => {
      const parsed = parseCustomRules([raw]);
      if (parsed.errors.length || !parsed.rules.length) return;
      rules.push({
        id: CUSTOM_ID_BASE + index,
        priority: CUSTOM_PRIORITY,
        action: { type: 'block' },
        condition: parsed.rules[0].condition
      });
    });

    return rules;
  }

  /** Distinguish block matches from allow matches using our ID ranges. */
  function isBlockRule(ruleId, rulesetId) {
    // Every rule in the packaged static ruleset is a block rule.
    if (rulesetId === RULESET_ID) return ruleId >= 1;
    const dynamicId = (root.chrome && root.chrome.declarativeNetRequest &&
      root.chrome.declarativeNetRequest.DYNAMIC_RULESET_ID) || '_dynamic';
    if (rulesetId === dynamicId) return ruleId >= CUSTOM_ID_BASE;
    return false;
  }

  root.AdBlockShared = {
    RULESET_ID,
    STORAGE_KEY_SETTINGS,
    STORAGE_KEY_STATS,
    WHITELIST_ID_BASE,
    CUSTOM_ID_BASE,
    WHITELIST_PRIORITY,
    CUSTOM_PRIORITY,
    STATIC_PRIORITY,
    ALL_RESOURCE_TYPES,
    BLOCKABLE_RESOURCE_TYPES,
    DEFAULT_SETTINGS,
    DEFAULT_STATS,
    getDynamicRuleLimit,
    parseHostname,
    isWhitelisted,
    validateUrlFilter,
    parseCustomRules,
    normalizeSettings,
    buildDynamicRules,
    isBlockRule
  };
})(globalThis);
