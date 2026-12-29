/* Verifies that the synchronous guard defaults stay in sync with protection-config.json
 * and that packaging-critical manifest fields are present. Run with cwd = extension dir. */
const fs = require('fs');
const assert = require('assert');

const cfg = JSON.parse(fs.readFileSync('protection-config.json', 'utf8'));
const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));

// Manifest must declare the service worker (missing it disables settings, messaging & guards).
assert.strictEqual(manifest.background && manifest.background.service_worker, 'background.js', 'background.service_worker missing');
assert.ok(fs.existsSync(manifest.background.service_worker), 'background.js missing');
assert.ok(manifest.declarative_net_request.rule_resources.some(r => r.id === 'ruleset_core' && r.enabled === true));
console.log('Manifest background + ruleset declared');

function extractConst(file, name) {
  const src = fs.readFileSync(file, 'utf8');
  const re = new RegExp('const ' + name + ' = (\\{[\\s\\S]*?\\n  \\});');
  const m = re.exec(src);
  assert.ok(m, name + ' not found in ' + file);
  return (0, eval)('(' + m[1] + ')');
}

const mainSync = extractConst('main-guard.js', 'SYNC_CONFIG');
const navSync = extractConst('navigation-guard.js', 'SYNC_DEFAULTS');

assert.deepStrictEqual(mainSync.knownAdDomains, cfg.knownAdDomains, 'main-guard SYNC_CONFIG: knownAdDomains drift');
assert.strictEqual(navSync.knownAdDomains.length, cfg.knownAdDomains.length);
assert.deepStrictEqual(navSync.knownAdDomains.slice().sort(), cfg.knownAdDomains.slice().sort(), 'navigation-guard SYNC_DEFAULTS: knownAdDomains drift');
assert.deepStrictEqual(navSync.safeSchemes, cfg.safeSchemes, 'navigation-guard SYNC_DEFAULTS: safeSchemes drift');
assert.strictEqual(navSync.metaRefreshMaxDelaySec, cfg.metaRefreshMaxDelaySec, 'metaRefreshMaxDelaySec drift');
assert.strictEqual(mainSync.enabled, true);
assert.strictEqual(mainSync.navigationGuardEnabled, true);
assert.strictEqual(mainSync.notificationGuardEnabled, true);
assert.deepStrictEqual(mainSync.whitelist, []);
assert.strictEqual(new Set(cfg.knownAdDomains).size, cfg.knownAdDomains.length, 'duplicate domains in config');
console.log('Sync guard defaults match protection-config.json (' + cfg.knownAdDomains.length + ' ad domains)');

// main-guard must not contain the (non-functional) Location.prototype override.
const mainSrc = fs.readFileSync('main-guard.js', 'utf8');
assert.ok(!/LocationProto|guardedNavigation/.test(mainSrc), 'dead Location override code still present in main-guard.js');
assert.ok(/Object\.defineProperty\(window, 'open'/.test(mainSrc), 'window.open override missing');

// Content script local fallback should default to protection ON.
const content = fs.readFileSync('content.js', 'utf8');
assert.ok(/enabled:\s*true[\s\S]*?cosmeticEnabled:\s*true[\s\S]*?overlayGuardEnabled:\s*true/.test(content), 'content.js fallback defaults');
console.log('content.js fallback defaults OK');

// Regression checks for startup races, notification prompt warnings, overlay scan,
// background sync rollback, and UI transport-error handling.
assert.ok(/data\.reason === 'prompt'/.test(fs.readFileSync('navigation-guard.js', 'utf8')), 'navigation-guard must handle user-gesture notification prompt events');
assert.ok(/onConfigReady\(/.test(mainSrc), 'main-guard notification/popup decisions must wait for config handshake');

const navSrc = fs.readFileSync('navigation-guard.js', 'utf8');
assert.ok(/let settingsLoaded = false/.test(navSrc) && /if \(!settingsLoaded\)/.test(navSrc), 'navigation-guard must queue meta tags until settings load');
assert.ok(/armPreSettingsMetaPreempt/.test(navSrc) && /preemptedMetaTarget/.test(navSrc), 'navigation-guard must preempt fast meta refresh before settings load and replay it for whitelisted sites');
assert.ok(/Object\.assign\(\{\}, DEFAULT_SETTINGS, changes\.settings\.newValue \|\| \{\}\)/.test(navSrc), 'navigation-guard storage reset must restore defaults');

assert.ok(/scanExistingOverlays/.test(content), 'content.js must scan existing DOM overlays on start');
assert.ok(/getPropertyValue\('display'\)/.test(content) && /setProperty\('display', original\.value/.test(content), 'content.js must preserve/restore original inline display');
assert.ok(/pruneHiddenNodes/.test(content), 'content.js must prune removed hidden overlays');

const bgSrc = fs.readFileSync('background.js', 'utf8');
assert.ok(/async function commitSettings/.test(bgSrc) && /await writeSettings\(previous\)/.test(bgSrc), 'background must roll back settings when DNR sync fails');
assert.ok(/collectMatchesInner/.test(bgSrc) && /statsChain/.test(bgSrc), 'background stats collection must be serialized');
assert.ok(/newlyBlocked > 0 \|\| maxTimestamp !==/.test(bgSrc), 'background must skip unchanged stats writes');

const popupSrc = fs.readFileSync('popup.js', 'utf8');
const optionsSrc = fs.readFileSync('options.js', 'utf8');
assert.ok(/try \{\s*state = await sendMessage|try \{\s*updated = await sendMessage/.test(popupSrc), 'popup action handlers must catch transport errors');
assert.ok(/async function sendSafe/.test(optionsSrc), 'options actions must catch transport errors via sendSafe');
console.log('Regression invariants OK (notification prompt, startup settings gate, overlay scan, DNR rollback, UI error handling)');
