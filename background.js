/**
 * Background service worker: owns settings persistence, DNR rule synchronization,
 * and the best-effort blocked-request counter.
 *
 * Performance design:
 * - Settings/stats are cached in memory after the first storage read and kept
 *   fresh through chrome.storage.onChanged, so popup/options messages do not hit
 *   chrome.storage.local on every call.
 * - DNR syncs are serialized and coalesced: rule-relevant storage changes that
 *   were already applied by a message handler do not trigger a second sync.
 * - Dynamic rules are minimal and regex-free (2 allow rules per whitelisted
 *   domain + 1 block rule per custom rule).
 */
importScripts('lib/shared.js');

const S = globalThis.AdBlockShared;
const dnr = chrome.declarativeNetRequest;

// Serialize rule updates so rapid toggles cannot interleave and leave DNR out of sync.
let syncChain = Promise.resolve();

// --- In-memory caches (rebuilt from storage after a service-worker wake-up) ---
let settingsCache = null;
let statsCache = null;
let syncedRulesKey = '';
let pendingStorageSync = null;

function normalizeSettings(raw) {
  return Object.assign({}, S.DEFAULT_SETTINGS, raw || {});
}

function normalizeStats(raw) {
  return Object.assign({}, S.DEFAULT_STATS, raw || {});
}

// Only these settings affect DNR rules; cosmetic/guard toggles are content-only.
function rulesKeyOf(settings) {
  return settings.enabled + '|' + JSON.stringify(settings.whitelist) + '|' + JSON.stringify(settings.customRules);
}

async function getSettings() {
  if (!settingsCache) {
    const stored = await chrome.storage.local.get(S.STORAGE_KEY_SETTINGS);
    settingsCache = normalizeSettings(stored[S.STORAGE_KEY_SETTINGS]);
  }
  return settingsCache;
}

async function getStats() {
  if (!statsCache) {
    const stored = await chrome.storage.local.get(S.STORAGE_KEY_STATS);
    statsCache = normalizeStats(stored[S.STORAGE_KEY_STATS]);
  }
  return statsCache;
}

async function writeSettings(settings) {
  settingsCache = settings;
  await chrome.storage.local.set({ [S.STORAGE_KEY_SETTINGS]: settings });
}

async function writeStats(stats) {
  statsCache = stats;
  await chrome.storage.local.set({ [S.STORAGE_KEY_STATS]: stats });
}

async function applyRules() {
  const settings = await getSettings();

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

  syncedRulesKey = rulesKeyOf(settings);
  return desired.length;
}

function syncRules() {
  // Keep the serialization chain alive even when a sync fails, but return the
  // real promise so callers can roll back or report the failure.
  const run = syncChain.then(applyRules);
  syncChain = run.catch(() => {});
  return run;
}

function logSyncError(err) {
  console.error('[Simple Ad Blocker] Failed to sync DNR rules:', err);
}

// Persist settings and apply their DNR rules atomically from the user's point of
// view: if applying rules fails, restore the previous settings and ruleset.
async function commitSettings(nextSettings) {
  const previous = Object.assign({}, await getSettings());
  await writeSettings(nextSettings);
  try {
    await syncRules();
    return null;
  } catch (err) {
    await writeSettings(previous);
    try {
      await syncRules();
    } catch (rollbackErr) {
      console.error('[Simple Ad Blocker] Failed to restore rules after sync error:', rollbackErr);
    }
    return err;
  }
}

async function getStatePayload() {
  const settings = await getSettings();
  const stats = await getStats();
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
let statsChain = Promise.resolve();

function collectMatches(tabId) {
  // Serialize stats updates so two popups/tabs collecting at once cannot
  // overwrite each other's counters with stale cache snapshots.
  const run = statsChain.then(() => collectMatchesInner(tabId));
  statsChain = run.catch(() => {});
  return run;
}

async function collectMatchesInner(tabId) {
  const stats = await getStats();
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
  // Avoid a storage write on every popup open when nothing new matched.
  if (newlyBlocked > 0 || maxTimestamp !== (stats.lastMatchedTimestamp || 0)) {
    await writeStats(updatedStats);
  }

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
        const settings = Object.assign({}, await getSettings());
        settings.enabled = Boolean(message.value);
        const err = await commitSettings(settings);
        if (err) return { ok: false, error: 'Could not apply blocking rules: ' + (err.message || err) };
        return await getStatePayload();
      }

      case 'SET_COSMETIC': {
        const settings = Object.assign({}, await getSettings());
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
        const settings = Object.assign({}, await getSettings());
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
        const settings = Object.assign({}, await getSettings());
        const needed = domains.length * 2 + settings.customRules.length;
        if (needed > S.getDynamicRuleLimit()) {
          throw new Error('Too many rules: ' + needed + ' exceeds the Chrome limit of ' + S.getDynamicRuleLimit() + '.');
        }
        settings.whitelist = domains;
        const err = await commitSettings(settings);
        if (err) return { ok: false, error: 'Could not apply blocking rules: ' + (err.message || err) };
        return await getStatePayload();
      }

      case 'SET_CUSTOM_RULES': {
        const parsed = S.parseCustomRules(message.value);
        if (parsed.errors.length) {
          return { ok: false, errors: parsed.errors, error: 'Invalid custom rules.' };
        }
        const settings = Object.assign({}, await getSettings());
        const needed = settings.whitelist.length * 2 + parsed.rules.length;
        if (needed > S.getDynamicRuleLimit()) {
          return {
            ok: false,
            error: 'These rules require ' + needed + ' dynamic rules, exceeding the Chrome limit of ' + S.getDynamicRuleLimit() + '.'
          };
        }
        settings.customRules = parsed.rules.map(r => r.raw);
        const err = await commitSettings(settings);
        if (err) return { ok: false, error: 'Could not apply blocking rules: ' + (err.message || err) };
        return await getStatePayload();
      }

      case 'IMPORT_SETTINGS': {
        const normalized = S.normalizeSettings(message.value);
        const err = await commitSettings(normalized);
        if (err) return { ok: false, error: 'Could not apply blocking rules: ' + (err.message || err) };
        return await getStatePayload();
      }

      case 'RESET_SETTINGS': {
        const settings = Object.assign({}, S.DEFAULT_SETTINGS);
        const err = await commitSettings(settings);
        if (err) return { ok: false, error: 'Could not apply blocking rules: ' + (err.message || err) };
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
  } else {
    settingsCache = normalizeSettings(stored[S.STORAGE_KEY_SETTINGS]);
  }
  if (details.reason === 'install') {
    await writeStats(Object.assign({}, S.DEFAULT_STATS));
  }
  syncRules().catch(logSyncError);
});

chrome.runtime.onStartup.addListener(() => {
  // Enabled static rulesets are not persisted across extension updates; reconcile on startup.
  syncRules().catch(logSyncError);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;

  if (changes[S.STORAGE_KEY_SETTINGS]) {
    settingsCache = normalizeSettings(changes[S.STORAGE_KEY_SETTINGS].newValue);
    // Message handlers already sync synchronously before replying. This coalesced
    // follow-up only runs for external/direct storage edits that are not yet applied.
    if (pendingStorageSync) clearTimeout(pendingStorageSync);
    pendingStorageSync = setTimeout(() => {
      pendingStorageSync = null;
      if (settingsCache && rulesKeyOf(settingsCache) !== syncedRulesKey) {
        syncRules().catch(logSyncError);
      }
    }, 60);
  }

  if (changes[S.STORAGE_KEY_STATS]) {
    statsCache = normalizeStats(changes[S.STORAGE_KEY_STATS].newValue);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message).then(sendResponse).catch(err => {
    console.error('[Simple Ad Blocker] Message error:', err);
    sendResponse({ ok: false, error: err.message || String(err) });
  });
  return true;
});
