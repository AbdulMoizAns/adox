/**
 * Background service worker: owns settings persistence, DNR rule synchronization,
 * and the best-effort blocked-request counter.
 */
importScripts('lib/shared.js');

const S = globalThis.AdBlockShared;
const dnr = chrome.declarativeNetRequest;

// Serialize rule updates so rapid toggles cannot interleave and leave DNR out of sync.
let syncChain = Promise.resolve();

async function readState() {
  const stored = await chrome.storage.local.get([S.STORAGE_KEY_SETTINGS, S.STORAGE_KEY_STATS]);
  const settings = Object.assign({}, S.DEFAULT_SETTINGS, stored[S.STORAGE_KEY_SETTINGS] || {});
  const stats = Object.assign({}, S.DEFAULT_STATS, stored[S.STORAGE_KEY_STATS] || {});
  return { settings, stats };
}

async function writeSettings(settings) {
  await chrome.storage.local.set({ [S.STORAGE_KEY_SETTINGS]: settings });
}

async function applyRules() {
  const { settings } = await readState();

  // 1. Enable/disable the packaged static ruleset according to the global switch.
  const enabledRulesets = await dnr.getEnabledRulesets();
  const isEnabled = enabledRulesets.includes(S.RULESET_ID);
  if (settings.enabled && !isEnabled) {
    await dnr.updateEnabledRulesets({ enableRulesetIds: [S.RULESET_ID] });
  } else if (!settings.enabled && isEnabled) {
    await dnr.updateEnabledRulesets({ disableRulesetIds: [S.RULESET_ID] });
  }

  // 2. Replace the entire dynamic ruleset with the rules derived from settings.
  //    Removing all existing IDs first avoids ID collisions across upgrades.
  const desired = settings.enabled ? S.buildDynamicRules(settings) : [];
  const existing = await dnr.getDynamicRules();
  const removeRuleIds = existing.map(rule => rule.id);
  await dnr.updateDynamicRules({ removeRuleIds, addRules: desired });

  return desired.length;
}

function syncRules() {
  syncChain = syncChain.then(applyRules).catch(err => {
    console.error('[Simple Ad Blocker] Failed to sync DNR rules:', err);
  });
  return syncChain;
}

async function getStatePayload() {
  const { settings, stats } = await readState();
  const dynamicRules = await dnr.getDynamicRules();
  const enabledRulesets = await dnr.getEnabledRulesets();
  return {
    ok: true,
    settings,
    stats,
    dynamicRuleCount: dynamicRules.length,
    dynamicRuleLimit: S.getDynamicRuleLimit(),
    staticEnabled: enabledRulesets.includes(S.RULESET_ID)
  };
}

/**
 * Best-effort counter using getMatchedRules().
 * With "activeTab" granted (popup user gesture) we can read matches for that tab.
 * Limits: Chrome only keeps recent matches (~5 minutes) and no exact global
 * onRuleMatchedDebug feed exists without extra feedback permissions, so this is
 * a lower-bound estimate rather than an exact total.
 */
async function collectMatches(tabId) {
  const { stats } = await readState();
  const filter = { tabId };
  if (stats.lastMatchedTimestamp > 0) {
    filter.minTimeStamp = stats.lastMatchedTimestamp;
  }

  let result;
  try {
    result = await dnr.getMatchedRules(filter);
  } catch (err) {
    return { ok: false, error: err.message || 'Rule match statistics are unavailable for this tab.' };
  }

  const seen = new Set(Array.isArray(stats.recentKeys) ? stats.recentKeys : []);
  let maxTimestamp = stats.lastMatchedTimestamp || 0;
  let tabBlockedCount = 0;
  let newlyBlocked = 0;

  for (const info of result.rulesMatchedInfo || []) {
    if (!S.isBlockRule(info.rule.ruleId, info.rule.rulesetId)) continue;
    if (info.tabId === tabId || info.tabId === -1) tabBlockedCount++;
    const key = info.timeStamp + ':' + info.rule.ruleId + ':' + info.rule.rulesetId;
    if (!seen.has(key)) {
      seen.add(key);
      newlyBlocked++;
    }
    if (info.timeStamp > maxTimestamp) maxTimestamp = info.timeStamp;
  }

  // Keep a bounded deduplication window for matches at/after the boundary
  // timestamp so simultaneous matches (same millisecond) are not re-counted.
  const recentKeys = Array.from(seen)
    .filter(key => Number(key.split(':')[0]) >= maxTimestamp)
    .slice(-5000);
  const updatedStats = {
    totalBlocked: (stats.totalBlocked || 0) + newlyBlocked,
    lastMatchedTimestamp: maxTimestamp,
    recentKeys
  };
  await chrome.storage.local.set({ [S.STORAGE_KEY_STATS]: updatedStats });

  try {
    chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
    chrome.action.setBadgeText({
      tabId,
      text: tabBlockedCount > 99 ? '99+' : String(tabBlockedCount)
    });
  } catch (_) {
    // Badge updates are purely cosmetic.
  }

  return {
    ok: true,
    tabBlockedCount,
    totalBlocked: updatedStats.totalBlocked,
    approximate: true
  };
}

async function handleMessage(message) {
  if (!message || typeof message.type !== 'string') {
    return { ok: false, error: 'Invalid message.' };
  }

  try {
    switch (message.type) {
      case 'GET_STATE':
        return await getStatePayload();

      case 'SET_ENABLED': {
        const { settings } = await readState();
        settings.enabled = Boolean(message.value);
        await writeSettings(settings);
        await syncRules();
        return await getStatePayload();
      }

      case 'SET_COSMETIC': {
        const { settings } = await readState();
        settings.cosmeticEnabled = Boolean(message.value);
        await writeSettings(settings);
        return await getStatePayload();
      }

      case 'SET_SETTING': {
        const allowedKeys = [
          'cosmeticEnabled', 'navigationGuardEnabled',
          'overlayGuardEnabled', 'notificationGuardEnabled'
        ];
        if (!allowedKeys.includes(message.key)) throw new Error('Unknown setting: ' + message.key);
        const { settings } = await readState();
        settings[message.key] = Boolean(message.value);
        await writeSettings(settings);
        return await getStatePayload();
      }

      case 'SET_WHITELIST': {
        if (!Array.isArray(message.value)) throw new Error('Whitelist must be an array.');
        const domains = [];
        const seen = new Set();
        message.value.forEach(raw => {
          const domain = S.parseHostname(raw);
          if (!seen.has(domain)) {
            seen.add(domain);
            domains.push(domain);
          }
        });
        const { settings } = await readState();
        const needed = domains.length * 2 + settings.customRules.length;
        if (needed > S.getDynamicRuleLimit()) {
          throw new Error('Too many rules: ' + needed + ' exceeds the Chrome limit of ' + S.getDynamicRuleLimit() + '.');
        }
        settings.whitelist = domains;
        await writeSettings(settings);
        await syncRules();
        return await getStatePayload();
      }

      case 'SET_CUSTOM_RULES': {
        const parsed = S.parseCustomRules(message.value);
        if (parsed.errors.length) {
          return { ok: false, errors: parsed.errors, error: 'Invalid custom rules.' };
        }
        const { settings } = await readState();
        const needed = settings.whitelist.length * 2 + parsed.rules.length;
        if (needed > S.getDynamicRuleLimit()) {
          return {
            ok: false,
            error: 'These rules require ' + needed + ' dynamic rules, exceeding the Chrome limit of ' + S.getDynamicRuleLimit() + '.'
          };
        }
        settings.customRules = parsed.rules.map(r => r.raw);
        await writeSettings(settings);
        await syncRules();
        return await getStatePayload();
      }

      case 'IMPORT_SETTINGS': {
        const normalized = S.normalizeSettings(message.value);
        await writeSettings(normalized);
        await syncRules();
        return await getStatePayload();
      }

      case 'RESET_SETTINGS': {
        const settings = Object.assign({}, S.DEFAULT_SETTINGS);
        await writeSettings(settings);
        await syncRules();
        return await getStatePayload();
      }

      case 'COLLECT_MATCHES':
        return await collectMatches(message.tabId);

      default:
        return { ok: false, error: 'Unknown message type: ' + message.type };
    }
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

chrome.runtime.onInstalled.addListener(async details => {
  const stored = await chrome.storage.local.get(S.STORAGE_KEY_SETTINGS);
  if (!stored[S.STORAGE_KEY_SETTINGS]) {
    await writeSettings(Object.assign({}, S.DEFAULT_SETTINGS));
  }
  if (details.reason === 'install') {
    await chrome.storage.local.set({ [S.STORAGE_KEY_STATS]: Object.assign({}, S.DEFAULT_STATS) });
  }
  await syncRules();
});

chrome.runtime.onStartup.addListener(() => {
  // Enabled static rulesets are not persisted across extension updates; reconcile on startup.
  syncRules();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[S.STORAGE_KEY_SETTINGS]) {
    syncRules();
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message).then(sendResponse).catch(err => {
    console.error('[Simple Ad Blocker] Message error:', err);
    sendResponse({ ok: false, error: err.message || String(err) });
  });
  return true;
});
