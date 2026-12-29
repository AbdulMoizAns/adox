const fs = require('fs');
const assert = require('assert');

// Static DNR rule validation
const rules = JSON.parse(fs.readFileSync('rules.json', 'utf8'));
const validTypes = new Set(['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font',
  'object', 'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'other']);
const ids = new Set();
for (const r of rules) {
  assert.ok(Number.isInteger(r.id) && r.id >= 1 && !ids.has(r.id), 'bad id ' + r.id);
  ids.add(r.id);
  assert.ok(r.priority >= 1, 'bad priority');
  assert.strictEqual(r.action.type, 'block');
  assert.ok(r.condition.urlFilter && /^[\x21-\x7e]+$/.test(r.condition.urlFilter));
  assert.ok(Array.isArray(r.condition.resourceTypes) && r.condition.resourceTypes.length);
  assert.ok(r.condition.resourceTypes.every(t => validTypes.has(t)));
}
// IDs must be contiguous starting at 1 (no holes left after rule removals).
assert.deepStrictEqual(Array.from(ids).sort((a, b) => a - b), Array.from({ length: rules.length }, (_, i) => i + 1), 'static rule IDs must be 1..N contiguous');
console.log('Validated', rules.length, 'static DNR rules');

// Manifest checks
const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));
assert.strictEqual(manifest.manifest_version, 3);
assert.deepStrictEqual(manifest.permissions.sort(), ['activeTab', 'declarativeNetRequest', 'storage']);
assert.ok(!manifest.host_permissions, 'host_permissions should be omitted');
assert.ok(manifest.content_scripts.some(cs => cs.world === 'MAIN' && cs.js.includes('main-guard.js')));
for (const cs of manifest.content_scripts) {
  for (const js of cs.js) assert.ok(fs.existsSync(js), 'missing ' + js);
}
for (const res of manifest.web_accessible_resources[0].resources) {
  assert.ok(fs.existsSync(res), 'missing ' + res);
}
assert.deepStrictEqual(manifest.web_accessible_resources[0].matches, ['http://*/*', 'https://*/*'], 'web-accessible resources should be scoped to http/https');
console.log('Manifest OK');

// HTML checks
for (const h of ['popup.html', 'options.html']) {
  const s = fs.readFileSync(h, 'utf8');
  if (/<script(?![^>]*\bsrc=)/i.test(s)) throw Error('inline script in ' + h);
  if (/\son[a-z]+\s*=/i.test(s)) throw Error('inline handler in ' + h);
  for (const m of s.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const p = m[1];
    if (/^(https?:|\/\/)/.test(p)) throw Error('remote resource ' + p);
    if (!fs.existsSync(p)) throw Error('missing ' + p);
  }
}
// JS dynamic-code checks
for (const f of ['background.js', 'popup.js', 'options.js', 'content.js', 'main-guard.js', 'navigation-guard.js', 'lib/shared.js']) {
  const s = fs.readFileSync(f, 'utf8');
  if (/\beval\s*\(|new\s+Function\s*\(/.test(s)) throw Error('dynamic code in ' + f);
}
console.log('No remote resources, inline scripts, or dynamic code');

// Config alignment
const cfg = JSON.parse(fs.readFileSync('protection-config.json', 'utf8'));
const cfgSet = new Set(cfg.knownAdDomains);
const ruleDomains = new Set(rules.map(r => r.condition.urlFilter.replace(/^\|\||\^.*$/g, '')));
for (const d of cfgSet) assert.ok(ruleDomains.has(d), 'config domain missing from rules.json: ' + d);
for (const d of cfg.mainFrameAdDomains || []) assert.ok(cfgSet.has(d), 'mainFrameAdDomains entry missing from knownAdDomains: ' + d);
console.log('Config domains aligned with rules.json:', cfgSet.size);

// Shared helper edge cases: degenerate filters and backslash hostnames must be rejected.
const vm = require('vm');
const sandbox = { URL, globalThis: {}, chrome: { declarativeNetRequest: { MAX_NUMBER_OF_DYNAMIC_RULES: 30000, DYNAMIC_RULESET_ID: '_dynamic' } } };
sandbox.globalThis = sandbox;
vm.runInNewContext(fs.readFileSync('lib/shared.js', 'utf8'), sandbox);
const S = sandbox.AdBlockShared;
for (const bad of ['|', '||', '|*', '*', '^', '|*^']) {
  const parsed = S.parseCustomRules([bad]);
  assert.strictEqual(parsed.rules.length, 0, 'degenerate filter should be rejected: ' + bad);
  assert.ok(parsed.errors.length > 0, 'degenerate filter should report an error: ' + bad);
}
for (const good of ['||ads.example.com^', 'https://example.com/ads/*', '/banner/creative.js']) {
  const parsed = S.parseCustomRules([good]);
  assert.strictEqual(parsed.rules.length, 1, 'valid filter should be accepted: ' + good);
}
assert.throws(() => S.parseHostname('example.com\\foo'), /domain only/i, 'backslash hostname must be rejected');
assert.strictEqual(S.parseHostname('Example.COM.'), 'example.com');
console.log('Shared helper edge cases OK');
