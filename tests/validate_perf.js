/* Performance-invariant checks (static). Run with cwd = extension dir. */
const fs = require('fs');
const assert = require('assert');
const vm = require('vm');

const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));

// 1. Content scripts: scoped to http/https, top frame only, cosmetic at document_idle.
for (const cs of manifest.content_scripts) {
  assert.deepStrictEqual(cs.matches, ['http://*/*', 'https://*/*'], 'content script matches must be http/https only: ' + JSON.stringify(cs.js));
  assert.ok(!cs.all_frames, 'content script must not run in all frames: ' + JSON.stringify(cs.js));
}
const byFile = Object.fromEntries(manifest.content_scripts.map(cs => [cs.js[0], cs]));
assert.strictEqual(byFile['main-guard.js'].world, 'MAIN');
assert.strictEqual(byFile['main-guard.js'].run_at, 'document_start');
assert.strictEqual(byFile['navigation-guard.js'].run_at, 'document_start');
assert.strictEqual(byFile['content.js'].run_at, 'document_idle');
assert.strictEqual(manifest.content_scripts.length, 3, 'no extra content scripts');
console.log('Content scripts scoped: http/https top-frame only; 3 scripts total (cosmetic at document_idle)');

// 2. Cosmetic/overlay content script: childList-only observer, debounced, capped, no attribute observation.
const contentSrc = fs.readFileSync('content.js', 'utf8');
assert.ok(/childList:\s*true/.test(contentSrc), 'overlay observer must watch childList');
assert.ok(!/attributes:\s*true/.test(contentSrc), 'overlay observer must not watch attributes');
assert.ok(/SCAN_DEBOUNCE_MS\s*=\s*\d+/.test(contentSrc) && /setTimeout\(processPending/.test(contentSrc), 'overlay scan must be debounced');
assert.ok(/MAX_PENDING_CANDIDATES\s*=\s*\d+/.test(contentSrc) && /MAX_HIDDEN_OVERLAYS\s*=\s*\d+/.test(contentSrc), 'overlay scan caps missing');
assert.ok(/disconnectOverlayObserver/.test(contentSrc), 'overlay observer must be disconnectable');
console.log('content.js: CSS-only cosmetics, childList-only debounced capped overlay observer');

// 3. Guards: meta observer is bounded (disconnects after load + grace) and config fetch is lazy.
const navSrc = fs.readFileSync('navigation-guard.js', 'utf8');
assert.ok(/META_OBSERVER_GRACE_MS/.test(navSrc) && /metaObserver\.disconnect\(\)/.test(navSrc), 'meta observer must be bounded');
assert.ok(/metaObserver\.observe\(document,\s*\{\s*childList:\s*true,\s*subtree:\s*true\s*\}\)/.test(navSrc), 'meta observer must be childList-only');
assert.ok(/isTopFrame|window\.top/.test(fs.readFileSync('navigation-guard.js', 'utf8')) === false);
assert.ok(/if \(guardActive\(\) && !configLoaded\) ensureConfig\(\)/.test(navSrc), 'config fetch must be conditional');
assert.ok(!/isTopFrame|SAB_FORWARD/.test(navSrc), 'dead multi-frame forwarding code should be gone');
console.log('navigation-guard.js: lazy config fetch, bounded childList-only meta observer');

// 4. No regex DNR rules anywhere in rule builders / static rules.
const sharedSrc = fs.readFileSync('lib/shared.js', 'utf8');
const rulesSrc = fs.readFileSync('rules.json', 'utf8');
assert.ok(!/regexFilter|regexSubstitution/.test(sharedSrc), 'shared.js must not build regex DNR rules');
assert.ok(!/regexFilter|regexSubstitution/.test(rulesSrc), 'static rules must not use regex');
console.log('DNR: no regexFilter/regexSubstitution in static or dynamic rule builders');

// 5. Rule minimality: 2 allow rules per whitelisted domain + 1 block rule per custom rule.
const sandbox = { URL, globalThis: {}, chrome: { declarativeNetRequest: { MAX_NUMBER_OF_DYNAMIC_RULES: 30000, DYNAMIC_RULESET_ID: '_dynamic' } } };
sandbox.globalThis = sandbox;
vm.runInNewContext(sharedSrc.replace('globalThis', 'globalThis'), sandbox);
const S = sandbox.AdBlockShared;
const built = S.buildDynamicRules({ enabled: true, whitelist: ['example.com', 'foo.org'], customRules: ['ads.example.net', '||tracker.example^x'], cosmeticEnabled: true });
assert.strictEqual(built.length, 2 * 2 + 2, 'dynamic rule count must be 2*whitelist + customRules');
assert.ok(built.every(r => !r.condition.regexFilter && !/regex/.test(r.condition.urlFilter || '')), 'no regex conditions');
assert.ok(built.filter(r => r.condition.requestDomains).length === 3, 'domains use requestDomains (fast path)');
console.log('Dynamic rules minimal: ' + built.length + ' rules for 2 whitelist domains + 2 custom rules; requestDomains fast path');

// 6. Manifest pages: deferred scripts, lazy shared in options, no shared in popup.
const popupHtml = fs.readFileSync('popup.html', 'utf8');
const optionsHtml = fs.readFileSync('options.html', 'utf8');
assert.ok(/<script src="popup\.js" defer><\/script>/.test(popupHtml), 'popup.js must be deferred');
assert.ok(!/lib\/shared\.js/.test(popupHtml), 'popup should not load shared.js up front');
assert.ok(/<script src="options\.js" defer><\/script>/.test(optionsHtml), 'options.js must be deferred');
assert.ok(!/lib\/shared\.js/.test(optionsHtml), 'options should lazy-load shared.js');
const optionsSrc = fs.readFileSync('options.js', 'utf8');
assert.ok(/import\('\.\/lib\/shared\.js'\)/.test(optionsSrc), 'options.js must dynamically import shared.js');
const popupSrc = fs.readFileSync('popup.js', 'utf8');
assert.ok(/requestIdleCallback/.test(popupSrc), 'popup stats must be deferred to idle time');
console.log('popup/options: deferred scripts; popup stats idle-deferred; options lazy-loads shared helpers via import()');

// 7. Background: in-memory caches + coalesced sync.
const bgSrc = fs.readFileSync('background.js', 'utf8');
assert.ok(/let settingsCache = null/.test(bgSrc) && /let statsCache = null/.test(bgSrc), 'background caches missing');
assert.ok(/syncedRulesKey/.test(bgSrc) && /pendingStorageSync/.test(bgSrc), 'background sync coalescing missing');
console.log('background.js: in-memory settings/stats caches + coalesced DNR sync');
console.log('All performance invariants OK');
