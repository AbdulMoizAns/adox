/* E2E test for Simple Ad Blocker in real Edge/Chrome (headless) via CDP.
 * Usage: node tests/e2e.js (see tests/README.md for server/browser setup). */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// Unpacked extension IDs are derived from the absolute extension path (SHA-256
// of the path bytes, first 16 bytes mapped 0-f -> a-p; UTF-16LE on Windows).
// Computing it from the repo location avoids hardcoding a machine-specific ID.
function unpackedExtensionId(dir) {
  const resolved = path.resolve(dir);
  const bytes = Buffer.from(resolved, process.platform === 'win32' ? 'utf16le' : 'utf8');
  const hex = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32);
  return Array.from(hex, ch => String.fromCharCode(97 + parseInt(ch, 16))).join('');
}

const EXT_ID = process.env.E2E_EXT_ID || unpackedExtensionId(path.join(__dirname, '..'));
const BASE = process.env.E2E_BASE || 'http://localhost:8765';
const EXT = 'chrome-extension://' + EXT_ID;
const RESULT_FILE = process.env.E2E_RESULT_FILE || path.join(os.tmpdir(), 'adox-e2e-results.json');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function getJson(path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 9222, path }, res => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.handlers = {};
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method && this.handlers[msg.method]) {
        this.handlers[msg.method].forEach(fn => { try { fn(msg.params); } catch (e) { console.error('handler error', e); } });
      }
    });
  }
  on(method, fn) { (this.handlers[method] = this.handlers[method] || []).push(fn); }
  async send(method, params = {}) {
    await this.ready;
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, userGesture = false) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture
    });
    if (r.exceptionDetails) {
      return { exception: (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text };
    }
    return { value: r.result && r.result.value };
  }
}

async function val(cdp, expr, userGesture = false) {
  const r = await cdp.evaluate(expr, userGesture);
  if (r.exception !== undefined) throw new Error('evaluate exception for [' + expr.slice(0, 80) + ']: ' + r.exception);
  return r.value;
}

// ---------- result tracking ----------
const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail: detail === undefined ? '' : String(detail).slice(0, 400) });
  console.log((pass ? 'PASS' : 'FAIL') + ' | ' + name + (detail !== undefined && detail !== '' ? ' | ' + String(detail).slice(0, 300) : ''));
}
async function step(name, fn) {
  try { await fn(); } catch (e) {
    check(name + ' (step threw)', false, e && e.message ? e.message : String(e));
  }
}

// ---------- page helpers ----------
let browser;

async function targetList() { return getJson('/json/list'); }

async function openPage(url, { captureNet = false, waitMs = 1200 } = {}) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  let t = null;
  for (let i = 0; i < 60 && !t; i++) {
    t = (await targetList()).find(x => x.id === targetId);
    if (!t) await sleep(50);
  }
  if (!t) throw new Error('Target not found after create: ' + targetId);
  const cdp = new CDP(t.webSocketDebuggerUrl);
  const errors = [];
  cdp.on('Runtime.exceptionThrown', p => errors.push((p.exceptionDetails.exception && p.exceptionDetails.exception.description) || p.exceptionDetails.text));
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  const net = { reqs: new Map(), failures: [], responses: [] };
  if (captureNet) {
    await cdp.send('Network.enable');
    cdp.on('Network.requestWillBeSent', p => net.reqs.set(p.requestId, p.request.url));
    cdp.on('Network.loadingFailed', p => net.failures.push({ url: net.reqs.get(p.requestId) || '?', error: p.errorText, blocked: p.blockedReason || '', type: p.type }));
    cdp.on('Network.responseReceived', p => net.responses.push({ url: p.response.url, status: p.response.status }));
  }
  if (url) await cdp.send('Page.navigate', { url });
  if (waitMs > 0) await sleep(waitMs);
  return { targetId, cdp, net, errors, close: () => browser.send('Target.closeTarget', { targetId }) };
}

async function clickAt(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(30);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}

async function clickSelector(cdp, selector) {
  const pt = await val(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  })()`);
  if (!pt) throw new Error('Element not found for click: ' + selector);
  await sleep(120);
  await clickAt(cdp, pt.x, pt.y);
  return pt;
}

function attr(node, name) {
  const a = node.attributes || [];
  for (let i = 0; i < a.length; i += 2) if (a[i] === name) return a[i + 1];
  return null;
}

async function uiSnapshot(cdp) {
  await cdp.send('DOM.enable');
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const modalParts = [];
  const toastParts = [];
  const buttons = [];
  function walk(node, ctx, btn) {
    if (!node) return;
    let c = ctx;
    let b = btn;
    if (node.nodeType === 1) {
      const cls = attr(node, 'class') || '';
      if (/(^|\s)modal(\s|$)/.test(cls)) c = 'modal';
      else if (/(^|\s)toast(\s|$)/.test(cls)) c = 'toast';
      if (node.nodeName === 'BUTTON') {
        b = { nodeId: node.nodeId, text: '' };
        buttons.push(b);
      }
    }
    if (node.nodeType === 3) {
      const t = (node.nodeValue || '').trim();
      if (t) {
        if (b) b.text += (b.text ? ' ' : '') + t;
        else if (c === 'modal') modalParts.push(t);
        else if (c === 'toast') toastParts.push(t);
      }
    }
    (node.children || []).forEach(ch => walk(ch, c, b));
    (node.shadowRoots || []).forEach(ch => walk(ch, c, b));
  }
  walk(root, 'other', null);
  return {
    modalParts,
    modalText: modalParts.join(' | '),
    toasts: toastParts,
    toastText: toastParts.join(' | '),
    buttons: buttons.map(b => ({ text: b.text.trim(), nodeId: b.nodeId }))
  };
}

async function clickUiButton(cdp, text) {
  const ui = await uiSnapshot(cdp);
  const btn = ui.buttons.find(b => b.text === text);
  if (!btn) throw new Error('UI button "' + text + '" not found. Present: ' + JSON.stringify(ui.buttons.map(b => b.text)) + ' modal=' + ui.modalText);
  const { model } = await cdp.send('DOM.getBoxModel', { nodeId: btn.nodeId });
  const q = model.content;
  const x = (q[0] + q[2] + q[4] + q[6]) / 4;
  const y = (q[1] + q[3] + q[5] + q[7]) / 4;
  await clickAt(cdp, x, y);
  await sleep(350);
}

async function waitForModal(cdp, timeoutMs = 2500) {
  const start = Date.now();
  let ui = await uiSnapshot(cdp);
  while (Date.now() - start < timeoutMs) {
    if (ui.buttons.some(b => b.text === 'Block' || b.text === 'Allow once')) return ui;
    await sleep(150);
    ui = await uiSnapshot(cdp);
  }
  return ui;
}

async function waitForToast(cdp, timeoutMs = 2500) {
  const start = Date.now();
  let ui = await uiSnapshot(cdp);
  while (Date.now() - start < timeoutMs) {
    if (ui.toasts.length) return ui;
    await sleep(150);
    ui = await uiSnapshot(cdp);
  }
  return ui;
}

async function listTargetUrls() {
  return (await browser.send('Target.getTargets')).targetInfos.map(t => t.type + ':' + t.url);
}

// ============================================================================
(async () => {
  const version = await getJson('/json/version');
  browser = new CDP(version.webSocketDebuggerUrl);
  await browser.send('Target.setDiscoverTargets', { discover: true });

  // Control page: extension popup opened as a regular tab (full chrome API access).
  const control = await openPage(EXT + '/popup.html', { waitMs: 1200 });
  const bg = async msg => val(control.cdp, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
  const dnrEval = async expr => val(control.cdp, expr);

  // ---------------------------------------------------------------- Section A
  console.log('\n=== A. Extension pages & worker state ===');
  await step('A', async () => {
    const state = await bg({ type: 'GET_STATE' });
    check('GET_STATE ok after fresh install', state && state.ok === true, JSON.stringify(state && { ok: state.ok, settings: state.settings, staticEnabled: state.staticEnabled, dynamicRuleCount: state.dynamicRuleCount }));
    check('Default settings seeded', state && state.settings && state.settings.enabled === true && state.settings.navigationGuardEnabled === true && state.settings.notificationGuardEnabled === true && Array.isArray(state.settings.whitelist));
    const rulesets = await dnrEval('chrome.declarativeNetRequest.getEnabledRulesets()');
    check('Static ruleset ruleset_core enabled', Array.isArray(rulesets) && rulesets.includes('ruleset_core'), JSON.stringify(rulesets));
    const popupText = await val(control.cdp, 'document.body.innerText');
    check('Popup page renders (no error message)', /Simple Ad Blocker/.test(popupText) && /Restricted page/.test(popupText) && !/Error:/.test(popupText), popupText.replace(/\s+/g, ' ').slice(0, 160));
    check('Popup control page had no JS exceptions', control.errors.length === 0, control.errors.join(' ;; '));
  });

  // ---------------------------------------------------------------- Section B
  console.log('\n=== B. Static ad blocking + cosmetic/overlay CSS on main page ===');
  let main = null;
  await step('B', async () => {
    main = await openPage(BASE + '/', { captureNet: true, waitMs: 2600 });
    const href = await val(main.cdp, 'location.href');
    check('Main page loaded', href === BASE + '/', href);
    const blocked = main.net.failures.filter(f => /ERR_BLOCKED_BY_CLIENT/i.test(f.error));
    const blockedUrls = blocked.map(b => b.url);
    check('Ad script blocked by DNR (ERR_BLOCKED_BY_CLIENT)', blockedUrls.some(u => u.includes('pagead2.googlesyndication.com')), JSON.stringify(blockedUrls));
    check('Tracking pixel blocked by DNR (ERR_BLOCKED_BY_CLIENT)', blockedUrls.some(u => u.includes('google-analytics.com')), JSON.stringify(blockedUrls));
    const styles = await val(main.cdp, `JSON.stringify(Array.from(document.querySelectorAll('style[id^="simple-ad-blocker"]')).map(s => ({ id: s.id, rules: s.sheet ? s.sheet.cssRules.length : -1 })))`);
    check('Cosmetic + overlay style elements injected', /simple-ad-blocker-cosmetic-style/.test(styles) && /simple-ad-blocker-overlay-style/.test(styles), styles);
    const displays = await val(main.cdp, `JSON.stringify({ ad: getComputedStyle(document.getElementById('ad-overlay')).display, push: getComputedStyle(document.getElementById('push-prompt')).display, legit: getComputedStyle(document.getElementById('legit-overlay')).display })`);
    const d = JSON.parse(displays);
    check('Ad overlay hidden by CSS selectors', d.ad === 'none', displays);
    check('In-page push prompt hidden', d.push === 'none', displays);
    check('Legit overlay left alone', d.legit !== 'none', displays);
    const channel = await val(main.cdp, `document.documentElement.getAttribute('data-sab-channel')`);
    check('MAIN-world channel attribute published', typeof channel === 'string' && channel.startsWith('sab_'), channel);
    check('Main page had no JS exceptions from extension', main.errors.filter(e => /Simple Ad Blocker/i.test(e)).length === 0, main.errors.join(' ;; '));
  });

  // ---------------------------------------------------------------- Section C
  console.log('\n=== C. External anchor warning + Allow once / Block ===');
  await step('C1', async () => {
    const before = await val(main.cdp, 'location.href');
    await clickSelector(main.cdp, '#external');
    const ui = await waitForModal(main.cdp);
    const after = await val(main.cdp, 'location.href');
    check('External click stays on page until decision', after === before, after);
    check('External link warning modal shown', /Leaving this site/.test(ui.modalText) && /example\.org\/landing/.test(ui.modalText), ui.modalText);
    check('Warning modal has Block / Allow site / Allow once', ['Block', 'Allow this site', 'Allow once'].every(t => ui.buttons.some(b => b.text === t)), JSON.stringify(ui.buttons.map(b => b.text)));
    await clickUiButton(main.cdp, 'Allow once');
    await sleep(1300);
    const finalUrl = await val(main.cdp, 'location.href').catch(() => 'context-destroyed');
    check('Allow once navigates to external URL', typeof finalUrl === 'string' && finalUrl.startsWith('https://example.org/landing'), finalUrl);
  });
  await step('C2', async () => {
    const p = await openPage(BASE + '/', { waitMs: 1800 });
    await clickSelector(p.cdp, '#externalBlank');
    let ui = await waitForModal(p.cdp);
    check('target=_blank external link shows warning', /Leaving this site/.test(ui.modalText) && /example\.org\/blank/.test(ui.modalText), ui.modalText);
    const before = await listTargetUrls();
    check('No blank-tab opened before decision', !before.some(u => u.includes('example.org/blank')), '');
    await clickUiButton(p.cdp, 'Block');
    await sleep(700);
    const afterBlock = await listTargetUrls();
    const stillThere = await val(p.cdp, 'location.href');
    check('Block keeps page in place', stillThere === BASE + '/' && !afterBlock.some(u => u.includes('example.org/blank')), stillThere);
    ui = await uiSnapshot(p.cdp);
    check('Modal closed after Block', ui.buttons.length === 0, ui.modalText);
    // Second click -> Allow once opens a new tab
    await clickSelector(p.cdp, '#externalBlank');
    ui = await waitForModal(p.cdp);
    await clickUiButton(p.cdp, 'Allow once');
    await sleep(1200);
    const afterAllow = await listTargetUrls();
    check('Allow once on target=_blank opens new tab', afterAllow.some(u => u.includes('example.org/blank')), JSON.stringify(afterAllow.filter(u => u.includes('example.org'))));
    for (const t of (await browser.send('Target.getTargets')).targetInfos) {
      if (t.url.startsWith('https://example.org/blank')) await browser.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
    }
    await p.close().catch(() => {});
  });
  await step('C3', async () => {
    const p = await openPage(BASE + '/', { waitMs: 1800 });
    const targetsBefore = await listTargetUrls();
    await clickSelector(p.cdp, '#adlink');
    await sleep(700);
    const href = await val(p.cdp, 'location.href');
    const ui = await uiSnapshot(p.cdp);
    check('Known-ad link click blocked without navigation', href === BASE + '/', href);
    check('Ad link click shows silent toast (no warning modal)', /Blocked ad link: pagead2\.googlesyndication\.com/.test(ui.toastText) && !/Leaving this site/.test(ui.modalText), 'toasts=' + ui.toastText + ' modal=' + ui.modalText);
    const targetsAfter = await listTargetUrls();
    check('No new tab/window from ad link', targetsAfter.length === targetsBefore.length, targetsAfter.length + ' vs ' + targetsBefore.length);
    // Same-site link should navigate without any warning
    await clickSelector(p.cdp, '#samelink');
    await sleep(900);
    const href2 = await val(p.cdp, 'location.href');
    check('Same-site link navigates without warning', href2 === BASE + '/local', href2);
    await p.close().catch(() => {});
  });
  await step('C4', async () => {
    const p = await openPage(BASE + '/', { waitMs: 1800 });
    await clickSelector(p.cdp, '#deeplink');
    const ui = await waitForModal(p.cdp);
    check('Deep link click shows warning modal', /Deep link \/ custom scheme/.test(ui.modalText) && /intent:\/\/example\.com/.test(ui.modalText), ui.modalText);
    const href = await val(p.cdp, 'location.href');
    check('Deep link click does not navigate', href === BASE + '/', href);
    await clickUiButton(p.cdp, 'Block');
    await sleep(400);
    check('Deep link Block closes modal', (await uiSnapshot(p.cdp)).buttons.length === 0, '');
    await clickSelector(p.cdp, '#customlink');
    const ui2 = await waitForModal(p.cdp);
    check('Custom scheme link (myapp://) shows warning modal', /myapp:\/\/open\/thing/.test(ui2.modalText), ui2.modalText);
    await clickUiButton(p.cdp, 'Block');
    await p.close().catch(() => {});
  });
  if (main) await main.close().catch(() => {});

  // ---------------------------------------------------------------- Section D
  console.log('\n=== D. Automatic popups ===');
  await step('D1', async () => {
    const p = await openPage(BASE + '/auto-popup', { waitMs: 1800 });
    const res = await val(p.cdp, 'window.__result');
    const href = await val(p.cdp, 'location.href');
    const ui = await waitForModal(p.cdp);
    check('Automatic window.open returns null (blocked)', res === 'ret:null', res + ' title=' + (await val(p.cdp, 'document.title')));
    check('No popup tab opened automatically', !(await listTargetUrls()).some(u => u.includes('example.org/autopop')), '');
    check('Automatic popup warning modal shown', /Automatic popup blocked/.test(ui.modalText) && /example\.org\/autopop/.test(ui.modalText), ui.modalText);
    check('Page did not navigate', href === BASE + '/auto-popup', href);
    // Allow once -> popup should open
    await clickUiButton(p.cdp, 'Allow once');
    await sleep(1400);
    const urls = await listTargetUrls();
    check('Allow once for popup opens the popup', urls.some(u => u.includes('example.org/autopop')), JSON.stringify(urls.filter(u => u.includes('example.org'))));
    for (const t of (await browser.send('Target.getTargets')).targetInfos) {
      if (t.url.startsWith('https://example.org/autopop')) await browser.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
    }
    await p.close().catch(() => {});
  });
  await step('D2', async () => {
    const p = await openPage(BASE + '/auto-popup-ad', { waitMs: 1800 });
    const res = await val(p.cdp, 'window.__result');
    const ui = await waitForToast(p.cdp);
    check('Known-ad popup returns null', res === 'ret:null', res);
    check('Known-ad popup shows toast (silent block, no modal)', /Blocked ad popup: adnxs\.com/.test(ui.toastText) && ui.buttons.length === 0, 'toasts=' + ui.toastText + ' modal=' + ui.modalText);
    check('No ad popup tab opened', !(await listTargetUrls()).some(u => /adnxs\.com/.test(u)), '');
    await p.close().catch(() => {});
  });
  await step('D3', async () => {
    const p = await openPage(BASE + '/popup-user', { waitMs: 1800 });
    await clickSelector(p.cdp, '#btn');
    const ui = await waitForModal(p.cdp);
    check('User-clicked third-party window.open asks for approval', /example\.org\/userpop/.test(ui.modalText) && ui.buttons.some(b => b.text === 'Allow once'), ui.modalText);
    check('No popup opened before approval', !(await listTargetUrls()).some(u => u.includes('example.org/userpop')), '');
    await clickUiButton(p.cdp, 'Allow once');
    await sleep(1500);
    const urls = await listTargetUrls();
    check('Allow once opens user-requested popup', urls.some(u => u.includes('example.org/userpop')), JSON.stringify(urls.filter(u => u.includes('example.org'))));
    for (const t of (await browser.send('Target.getTargets')).targetInfos) {
      if (t.url.startsWith('https://example.org/userpop')) await browser.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
    }
    await p.close().catch(() => {});
  });

  // ---------------------------------------------------------------- Section E
  console.log('\n=== E. DNR main_frame blocking for known ad redirect destinations ===');
  await step('E', async () => {
    // Script-driven location.* / meta redirects to arbitrary domains cannot be intercepted
    // in MV3 without webRequest blocking, but known ad destinations are blocked at the
    // network layer for main_frame requests (the ad page never loads).
    const p = await openPage('https://taboola.com/', { captureNet: true, waitMs: 2800 });
    const mainFailures = p.net.failures.filter(f => /taboola\.com/.test(f.url));
    const mainBlocked = mainFailures.some(f => /ERR_BLOCKED_BY_CLIENT/i.test(f.error));
    const href = await val(p.cdp, 'location.href').catch(() => 'ctx');
    check('Known ad redirect domain blocked at network level (main_frame)', mainBlocked, JSON.stringify(mainFailures));
    check('Ad destination never renders (blocked error page instead)', href.startsWith('chrome-error://') || !/taboola\.com/.test(href), href);
    await p.close().catch(() => {});
  });

  // ---------------------------------------------------------------- Section F
  console.log('\n=== F. Meta refresh redirects (top frame) ===');
  await step('F1', async () => {
    const p = await openPage(BASE + '/meta-ad', { waitMs: 2200 });
    const href = await val(p.cdp, 'location.href');
    const ui = await waitForToast(p.cdp);
    check('Instant meta refresh to ad domain canceled (page stays)', href === BASE + '/meta-ad', href);
    check('Meta refresh ad shows toast', /Blocked meta refresh to ad domain: taboola\.com/.test(ui.toastText), 'toasts=' + ui.toastText);
    await p.close().catch(() => {});
  });
  await step('F2', async () => {
    const p = await openPage(BASE + '/meta-external', { waitMs: 2200 });
    const href = await val(p.cdp, 'location.href');
    const ui = await waitForModal(p.cdp);
    check('Instant meta refresh to external site canceled (page stays)', href === BASE + '/meta-external', href);
    check('Meta refresh external warning modal shown', /Automatic redirect blocked/.test(ui.modalText) && /example\.org\/meta/.test(ui.modalText), ui.modalText);
    if (ui.buttons.some(b => b.text === 'Block')) { await clickUiButton(p.cdp, 'Block'); await sleep(600); }
    check('Meta external page stays after Block', (await val(p.cdp, 'location.href')) === BASE + '/meta-external', '');
    await p.close().catch(() => {});
  });
  await step('F3', async () => {
    const p = await openPage(BASE + '/meta-deeplink', { waitMs: 2200 });
    const href = await val(p.cdp, 'location.href');
    const ui = await waitForModal(p.cdp);
    check('Meta refresh to custom scheme canceled + held', href === BASE + '/meta-deeplink', href);
    check('Meta refresh deeplink warning modal', /Meta refresh deep link/.test(ui.modalText) && /myapp:\/\/open\/meta/.test(ui.modalText), ui.modalText);
    if (ui.buttons.some(b => b.text === 'Block')) { await clickUiButton(p.cdp, 'Block'); await sleep(400); }
    await p.close().catch(() => {});
  });
  await step('F4', async () => {
    const p = await openPage(BASE + '/meta-test?delay=1&url=' + encodeURIComponent('https://example.org/meta-1s'), { waitMs: 3000 });
    const href = await val(p.cdp, 'location.href');
    const bodyOk = await val(p.cdp, `!!document.getElementById('heading')`);
    const ui = await waitForModal(p.cdp);
    check('1s meta refresh to external site canceled after page loads', href.startsWith(BASE + '/meta-test') && bodyOk === true, href + ' body=' + bodyOk);
    check('1s meta refresh warning modal shown', /Automatic redirect blocked/.test(ui.modalText) && /example\.org\/meta-1s/.test(ui.modalText), ui.modalText);
    if (ui.buttons.some(b => b.text === 'Allow once')) {
      await clickUiButton(p.cdp, 'Allow once');
      await sleep(1500);
      const finalUrl = await val(p.cdp, 'location.href').catch(() => 'ctx');
      check('Allow once on meta refresh navigates to target', typeof finalUrl === 'string' && finalUrl.startsWith('https://example.org/meta-1s'), finalUrl);
    }
    await p.close().catch(() => {});
  });
  await step('F5', async () => {
    const p = await openPage(BASE + '/meta-test?delay=2&url=' + encodeURIComponent('https://taboola.com/'), { waitMs: 3400 });
    const href = await val(p.cdp, 'location.href');
    const ui = await waitForToast(p.cdp);
    check('2s meta refresh to ad domain canceled', href.startsWith(BASE + '/meta-test') && /Blocked meta refresh to ad domain: taboola\.com/.test(ui.toastText), href + ' toasts=' + ui.toastText);
    await p.close().catch(() => {});
  });
  await step('F6', async () => {
    const p = await openPage(BASE + '/meta-slow', { waitMs: 1700 });
    const href = await val(p.cdp, 'location.href');
    const metas = await val(p.cdp, `document.querySelectorAll('meta[http-equiv="refresh"]').length`);
    const ui = await uiSnapshot(p.cdp);
    check('Slow meta refresh (30s) left alone', href === BASE + '/meta-slow' && metas === 1 && ui.buttons.length === 0 && !ui.toasts.length, href + ' metas=' + metas + ' modal=' + ui.modalText + ' toasts=' + ui.toastText);
    await p.close().catch(() => {});
  });
  await step('F7', async () => {
    const p = await openPage(BASE + '/stream-meta2', { waitMs: 3900 });
    const info = await val(p.cdp, `JSON.stringify({ href: location.href, bodyRan: !!window.__bodyRan, heading: document.getElementById('heading') ? document.getElementById('heading').textContent : null, marker: !!document.body && document.body.innerText.includes('BODY_CONTENT_MARKER') })`);
    const d = JSON.parse(info);
    const ui = await waitForModal(p.cdp);
    check('Streaming page + 2s meta refresh: body fully loads and redirect canceled', d.href === BASE + '/stream-meta2' && d.bodyRan === true && d.marker === true, info);
    check('Streaming 2s meta refresh warning modal shown', /Automatic redirect blocked/.test(ui.modalText) && /example\.org\/stream-meta2/.test(ui.modalText), ui.modalText);
    await p.close().catch(() => {});
  });
  await step('F8', async () => {
    const p = await openPage(BASE + '/stream-meta-fast2', { waitMs: 2600 });
    const href = await val(p.cdp, 'location.href');
    const ui = await waitForModal(p.cdp);
    check('Streaming page + instant meta refresh: redirect canceled + modal shown', href === BASE + '/stream-meta-fast2' && /Automatic redirect blocked/.test(ui.modalText) && ui.buttons.some(b => b.text === 'Block'), href + ' | ' + ui.modalText);
    await p.close().catch(() => {});
  });

  // ---------------------------------------------------------------- Section G
  console.log('\n=== G. Notification prompt guard ===');
  await step('G', async () => {
    const p = await openPage(BASE + '/notification', { waitMs: 2200 });
    const notif = await val(p.cdp, 'window.__notif');
    const title = await val(p.cdp, 'document.title');
    const ui = await waitForToast(p.cdp);
    check('Unsolicited Notification.requestPermission resolves denied', notif === 'denied' && title === 'notif:denied', notif + ' / ' + title);
    check('Notification guard toast shown', /Blocked automatic notification permission prompt/.test(ui.toastText), 'toasts=' + ui.toastText);
    await p.close().catch(() => {});
  });

  await step('G2', async () => {
    const p = await openPage(BASE + '/notification-user', { waitMs: 1600 });
    await clickSelector(p.cdp, '#notifBtn');
    const ui = await waitForModal(p.cdp);
    check('User-gesture Notification.requestPermission shows warning modal', /Notification permission requested/.test(ui.modalText) && ui.buttons.some(b => b.text === 'Allow once') && ui.buttons.some(b => b.text === 'Block'), ui.modalText);
    await clickUiButton(p.cdp, 'Block');
    await sleep(500);
    const notif = await val(p.cdp, 'window.__notif');
    check('Block on notification prompt resolves denied', notif === 'denied', notif);
    await p.close().catch(() => {});
  });

  // ---------------------------------------------------------------- Section H
  console.log('\n=== H. Dynamic overlay heuristics ===');
  await step('H', async () => {
    const p = await openPage(BASE + '/overlay-dynamic', { waitMs: 1800 });
    const info = await val(p.cdp, `JSON.stringify({ ad: !!document.getElementById('ad-overlay-2'), adDisplay: document.getElementById('ad-overlay-2') ? getComputedStyle(document.getElementById('ad-overlay-2')).display : 'missing', legitDisplay: getComputedStyle(document.getElementById('legit-overlay')).display, stylePresent: !!document.getElementById('simple-ad-blocker-overlay-style') })`);
    const d = JSON.parse(info);
    check('Dynamically injected ad overlay hidden', d.ad && d.adDisplay === 'none', info);
    check('Legit fixed element untouched', d.legitDisplay !== 'none', info);
    check('Overlay style active before injection', d.stylePresent === true, info);
    await p.close().catch(() => {});
  });
  await step('H2', async () => {
    const p = await openPage(BASE + '/overlay-existing', { waitMs: 1800 });
    const before = await val(p.cdp, `(() => { const el = document.getElementById('sponsored-layer'); return JSON.stringify({ display: getComputedStyle(el).display, inline: el.style.display, marker: el.dataset.sabOverlayHidden || '' }); })()`);
    const b = JSON.parse(before);
    check('Existing-DOM overlay hidden by initial JS scan', b.display === 'none' && b.inline === 'none' && b.marker === '1', before);
    const off = await bg({ type: 'SET_SETTING', key: 'overlayGuardEnabled', value: false });
    check('SET_SETTING overlayGuardEnabled false accepted', off && off.ok && off.settings.overlayGuardEnabled === false, '');
    await sleep(900);
    const restored = await val(p.cdp, `(() => { const el = document.getElementById('sponsored-layer'); return JSON.stringify({ display: getComputedStyle(el).display, inline: el.style.display, marker: el.dataset.sabOverlayHidden || '' }); })()`);
    const r = JSON.parse(restored);
    check('Disabling overlay guard restores original inline display', r.display === 'flex' && r.inline === 'flex' && r.marker === '', restored);
    const on = await bg({ type: 'SET_SETTING', key: 'overlayGuardEnabled', value: true });
    check('SET_SETTING overlayGuardEnabled true accepted', on && on.ok && on.settings.overlayGuardEnabled === true, '');
    await sleep(1000);
    const rehidden = await val(p.cdp, `(() => { const el = document.getElementById('sponsored-layer'); return JSON.stringify({ display: getComputedStyle(el).display, inline: el.style.display, marker: el.dataset.sabOverlayHidden || '' }); })()`);
    const rh = JSON.parse(rehidden);
    check('Re-enabling overlay guard rescans and hides existing overlay', rh.display === 'none' && rh.inline === 'none' && rh.marker === '1', rehidden);
    await p.close().catch(() => {});
  });

  // ---------------------------------------------------------------- Section I
  console.log('\n=== I. Global / cosmetic toggles ===');
  await step('I1', async () => {
    const off = await bg({ type: 'SET_ENABLED', value: false });
    check('SET_ENABLED false updates state', off && off.ok && off.settings.enabled === false && off.staticEnabled === false && off.dynamicRuleCount === 0, JSON.stringify(off && { enabled: off.settings.enabled, staticEnabled: off.staticEnabled, dyn: off.dynamicRuleCount }));
    const rulesets = await dnrEval('chrome.declarativeNetRequest.getEnabledRulesets()');
    check('Static ruleset disabled when blocker OFF', Array.isArray(rulesets) && !rulesets.includes('ruleset_core'), JSON.stringify(rulesets));
    const p = await openPage(BASE + '/', { captureNet: true, waitMs: 2600 });
    const blocked = p.net.failures.filter(f => /ERR_BLOCKED_BY_CLIENT/i.test(f.error)).map(f => f.url);
    const adReq = p.net.reqs.size && [...p.net.reqs.values()].filter(u => /pagead2|google-analytics/.test(u));
    const styles = await val(p.cdp, `document.querySelectorAll('style[id^="simple-ad-blocker"]').length`);
    check('Blocker OFF: ad requests no longer blocked by extension', adReq.length > 0 && !blocked.some(u => /pagead2|google-analytics/.test(u)), 'adReqs=' + adReq.length + ' blocked=' + JSON.stringify(blocked));
    check('Blocker OFF: no cosmetic/overlay styles injected', styles === 0, 'styles=' + styles);
    await p.close().catch(() => {});
    const on = await bg({ type: 'SET_ENABLED', value: true });
    check('SET_ENABLED true restores state', on && on.ok && on.settings.enabled === true && on.staticEnabled === true, JSON.stringify(on && { enabled: on.settings.enabled, staticEnabled: on.staticEnabled }));
    const p2 = await openPage(BASE + '/', { captureNet: true, waitMs: 2600 });
    const blocked2 = p2.net.failures.filter(f => /ERR_BLOCKED_BY_CLIENT/i.test(f.error)).map(f => f.url);
    const styles2 = await val(p2.cdp, `document.querySelectorAll('style[id^="simple-ad-blocker"]').length`);
    check('Blocker back ON: ads blocked again + styles injected', blocked2.some(u => /pagead2/.test(u)) && styles2 === 2, 'blocked=' + JSON.stringify(blocked2) + ' styles=' + styles2);
    await p2.close().catch(() => {});
  });
  await step('I2', async () => {
    const st = await bg({ type: 'SET_COSMETIC', value: false });
    check('SET_COSMETIC false accepted', st && st.ok && st.settings.cosmeticEnabled === false, '');
    const p = await openPage(BASE + '/', { captureNet: true, waitMs: 2600 });
    const hasCosmetic = await val(p.cdp, `!!document.getElementById('simple-ad-blocker-cosmetic-style')`);
    const hasOverlay = await val(p.cdp, `!!document.getElementById('simple-ad-blocker-overlay-style')`);
    const adBlocked = p.net.failures.some(f => /ERR_BLOCKED_BY_CLIENT/i.test(f.error) && /pagead2/.test(f.url));
    check('Cosmetic OFF removes only cosmetic style; overlay + network blocking remain', hasCosmetic === false && hasOverlay === true && adBlocked === true, 'cosmeticStyle=' + hasCosmetic + ' overlayStyle=' + hasOverlay + ' adBlocked=' + adBlocked);
    await p.close().catch(() => {});
    await bg({ type: 'SET_COSMETIC', value: true });
  });

  // ---------------------------------------------------------------- Section J
  console.log('\n=== J. Whitelist behavior ===');
  await step('J', async () => {
    const wl = await bg({ type: 'SET_WHITELIST', value: ['localhost'] });
    check('SET_WHITELIST creates 2 dynamic allow rules', wl && wl.ok && wl.settings.whitelist[0] === 'localhost' && wl.dynamicRuleCount === 2, JSON.stringify(wl && { wl: wl.settings && wl.settings.whitelist, dyn: wl.dynamicRuleCount }));
    const dyn = await dnrEval('chrome.declarativeNetRequest.getDynamicRules()');
    check('Dynamic allow rules use high priority + disjoint IDs', Array.isArray(dyn) && dyn.length === 2 && dyn.every(r => r.action.type === 'allow' && r.priority === 1000) && dyn[0].id === 1000000 && dyn[1].id === 1000001, JSON.stringify(dyn && dyn.map(r => ({ id: r.id, p: r.priority, a: r.action.type, c: r.condition }))).slice(0, 300));
    const p = await openPage(BASE + '/', { captureNet: true, waitMs: 2800 });
    const blocked = p.net.failures.filter(f => /ERR_BLOCKED_BY_CLIENT/i.test(f.error) && /pagead2|google-analytics/.test(f.url)).map(f => f.url);
    const adReqs = [...p.net.reqs.values()].filter(u => /pagead2|google-analytics/.test(u));
    const styles = await val(p.cdp, `document.querySelectorAll('style[id^="simple-ad-blocker"]').length`);
    check('Whitelisted site: ad requests allowed through', adReqs.length > 0 && blocked.length === 0, 'adReqs=' + adReqs.length + ' blocked=' + JSON.stringify(blocked));
    check('Whitelisted site: no cosmetic/overlay styles', styles === 0, 'styles=' + styles);
    // External link on whitelisted site navigates without warning. (Use a synthetic
    // click here because the deliberately un-hidden full-screen test overlay would
    // swallow a coordinate-based mouse click on this whitelisted page.)
    await val(p.cdp, `document.getElementById('external').click()`);
    await sleep(1300);
    const href = await val(p.cdp, 'location.href').catch(() => 'context-destroyed');
    check('Whitelisted site: external link allowed without warning', typeof href === 'string' && href.startsWith('https://example.org/landing'), href);
    await p.close().catch(() => {});
    const cleared = await bg({ type: 'SET_WHITELIST', value: [] });
    check('Whitelist cleared removes dynamic rules', cleared && cleared.ok && cleared.dynamicRuleCount === 0, JSON.stringify(cleared && { wl: cleared.settings.whitelist, dyn: cleared.dynamicRuleCount }));
  });
  await step('J2', async () => {
    await bg({ type: 'SET_WHITELIST', value: ['localhost'] });
    const p = await openPage(BASE + '/meta-external', { waitMs: 3400 });
    const href = await val(p.cdp, 'location.href').catch(() => 'context-destroyed');
    const ui = await uiSnapshot(p.cdp).catch(() => ({ buttons: [], toastText: '', modalText: '' }));
    check('Whitelisted site: instant meta refresh not canceled during startup', typeof href === 'string' && href.startsWith('https://example.org/meta') && ui.buttons.length === 0, href + ' | modal=' + ui.modalText + ' toasts=' + ui.toastText);
    await p.close().catch(() => {});
    await bg({ type: 'SET_WHITELIST', value: [] });
  });

  // ---------------------------------------------------------------- Section K
  console.log('\n=== K. Custom rules ===');
  await step('K', async () => {
    const p0 = await openPage(BASE + '/pixel-external', { captureNet: true, waitMs: 2600 });
    const failed0 = p0.net.failures.filter(f => /example\.org\/test-pixel\.png/.test(f.url));
    const blocked0 = failed0.filter(f => /ERR_BLOCKED_BY_CLIENT/i.test(f.error));
    check('Baseline: example.org pixel is not blocked by extension', blocked0.length === 0, 'failures=' + JSON.stringify(failed0));
    await p0.close().catch(() => {});

    const bad = await bg({ type: 'SET_CUSTOM_RULES', value: ['this is not a valid filter'] });
    check('Invalid custom rule rejected with error', bad && bad.ok === false && bad.error, JSON.stringify(bad).slice(0, 200));

    const set = await bg({ type: 'SET_CUSTOM_RULES', value: ['example.org'] });
    check('Valid custom rule stored + 1 dynamic rule', set && set.ok && set.settings.customRules.length === 1 && set.dynamicRuleCount === 1, JSON.stringify(set && { rules: set.settings.customRules, dyn: set.dynamicRuleCount }));
    const dyn = await dnrEval('chrome.declarativeNetRequest.getDynamicRules()');
    check('Custom dynamic rule id=2000000 priority=10 block', Array.isArray(dyn) && dyn.length === 1 && dyn[0].id === 2000000 && dyn[0].priority === 10 && dyn[0].action.type === 'block' && JSON.stringify(dyn[0].condition.requestDomains) === JSON.stringify(['example.org']), JSON.stringify(dyn).slice(0, 300));

    const p1 = await openPage(BASE + '/pixel-external', { captureNet: true, waitMs: 2600 });
    const failed1 = p1.net.failures.filter(f => /example\.org\/test-pixel\.png/.test(f.url));
    check('Custom rule blocks subresource (ERR_BLOCKED_BY_CLIENT)', failed1.some(f => /ERR_BLOCKED_BY_CLIENT/i.test(f.error)), JSON.stringify(failed1));
    await p1.close().catch(() => {});

    // Custom block rules must not block top-level navigation to the domain
    const pNav = await openPage('https://example.org/', { captureNet: true, waitMs: 2500 });
    const navHref = await val(pNav.cdp, 'location.href').catch(() => 'ctx');
    check('Custom block rule does not block main_frame navigation', typeof navHref === 'string' && navHref.startsWith('https://example.org'), navHref);
    await pNav.close().catch(() => {});

    const cleared = await bg({ type: 'SET_CUSTOM_RULES', value: [] });
    check('Custom rules cleared', cleared && cleared.ok && cleared.dynamicRuleCount === 0, '');
  });

  // ---------------------------------------------------------------- Section L
  console.log('\n=== L. Options page UI ===');
  await step('L', async () => {
    const opt = await openPage(EXT + '/options.html', { waitMs: 1200 });
    const text = await val(opt.cdp, 'document.body.innerText');
    check('Options page renders all panels', ['General', 'Whitelist', 'Custom blocking rules', 'Import / Export', 'Reset'].every(t => text.includes(t)), text.replace(/\s+/g, ' ').slice(0, 140));
    check('Options page had no JS exceptions', opt.errors.length === 0, opt.errors.join(' ;; '));

    // Whitelist add via form
    await val(opt.cdp, `(() => { const i = document.getElementById('domainInput'); i.value = 'example.org, tracker.example'; document.getElementById('whitelistForm').requestSubmit(); return true; })()`);
    await sleep(900);
    let state = await bg({ type: 'GET_STATE' });
    check('Options form adds whitelist domains', state && state.ok && state.settings.whitelist.includes('example.org') && state.settings.whitelist.includes('tracker.example') && state.dynamicRuleCount === 4, JSON.stringify(state && { wl: state.settings.whitelist, dyn: state.dynamicRuleCount }));
    const chips = await val(opt.cdp, `Array.from(document.querySelectorAll('#whitelistList .domain-chip span')).map(e => e.textContent)`);
    check('Whitelist chips rendered', Array.isArray(chips) && chips.length === 2, JSON.stringify(chips));
    // Remove first via chip button
    await val(opt.cdp, `document.querySelector('#whitelistList .chip-remove').click(); true`);
    await sleep(800);
    state = await bg({ type: 'GET_STATE' });
    check('Whitelist chip remove works', state.settings.whitelist.length === 1 && state.dynamicRuleCount === 2, JSON.stringify(state.settings.whitelist));
    // Remove remaining through message to reset
    await bg({ type: 'SET_WHITELIST', value: [] });

    // Custom rules via textarea
    await val(opt.cdp, `(() => { document.getElementById('customRulesInput').value = 'tracker.example.net\\n||ads.example.org^'; document.getElementById('saveRulesBtn').click(); return true; })()`);
    await sleep(900);
    state = await bg({ type: 'GET_STATE' });
    check('Options textarea saves custom rules', state && state.ok && state.settings.customRules.length === 2 && state.dynamicRuleCount === 2, JSON.stringify(state && { rules: state.settings.customRules, dyn: state.dynamicRuleCount }));
    const status = await val(opt.cdp, `document.getElementById('customRulesStatus').textContent`);
    const ruleMeta = await val(opt.cdp, `document.getElementById('ruleCount').textContent`);
    check('Options shows save status + rule count', /Saved 2 custom rule/.test(status) && /2 of \d+ dynamic rules/.test(ruleMeta), status + ' / ' + ruleMeta);

    // Invalid rules show error
    await val(opt.cdp, `(() => { document.getElementById('customRulesInput').value = 'bad rule with spaces'; document.getElementById('saveRulesBtn').click(); return true; })()`);
    await sleep(400);
    const errText = await val(opt.cdp, `document.getElementById('customRulesError').textContent`);
    state = await bg({ type: 'GET_STATE' });
    check('Options invalid custom rules show error and keep old rules', /Line 1/.test(errText) && state.settings.customRules.length === 2, errText);

    // Toggle checkbox -> notification guard off then on
    await val(opt.cdp, `(() => { const c = document.getElementById('notificationToggle'); c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await sleep(700);
    state = await bg({ type: 'GET_STATE' });
    check('Options toggle updates notification guard', state.settings.notificationGuardEnabled === false, 'notificationGuardEnabled=' + state.settings.notificationGuardEnabled);
    await val(opt.cdp, `(() => { const c = document.getElementById('notificationToggle'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await sleep(700);

    // Export button
    await val(opt.cdp, `document.getElementById('exportBtn').click(); true`);
    await sleep(500);
    const exp = await val(opt.cdp, `document.getElementById('dataStatus').textContent`);
    check('Export button reports success', /exported/i.test(exp), exp);

    // Reset via button with confirm stubbed
    await val(opt.cdp, `(() => { window.confirm = () => true; document.getElementById('resetBtn').click(); return true; })()`);
    await sleep(1000);
    state = await bg({ type: 'GET_STATE' });
    check('Reset restores defaults', state && state.ok && state.settings.whitelist.length === 0 && state.settings.customRules.length === 0 && state.settings.enabled === true && state.settings.navigationGuardEnabled === true && state.settings.cosmeticEnabled === true && state.dynamicRuleCount === 0 && state.staticEnabled === true, JSON.stringify(state && { settings: state.settings, dyn: state.dynamicRuleCount, stat: state.staticEnabled }));
    check('Options page still had no JS exceptions', opt.errors.length === 0, opt.errors.join(' ;; '));
    await opt.close().catch(() => {});
  });

  // ---------------------------------------------------------------- Section M
  console.log('\n=== M. Stats / worker reachability ===');
  await step('M', async () => {
    const p = await openPage(BASE + '/', { captureNet: true, waitMs: 2400 });
    const res = await bg({ type: 'COLLECT_MATCHES', tabId: p.targetId });
    check('COLLECT_MATCHES on non-activeTab tab fails gracefully (no crash)', res && typeof res === 'object' && (res.ok === false || res.ok === true), JSON.stringify(res).slice(0, 200));
    const mainState = await bg({ type: 'GET_STATE' });
    check('Worker responds after all tests', mainState && mainState.ok === true, '');
    const errs = p.errors.filter(e => /Simple Ad Blocker|adox/i.test(e));
    check('No extension JS exceptions on main page', errs.length === 0, errs.join(' ;; '));
    await p.close().catch(() => {});
  });

  await control.close().catch(() => {});

  // ---------------- Summary ----------------
  const failed = results.filter(r => !r.pass);
  console.log('\n================ SUMMARY ================');
  console.log('Total: ' + results.length + '  Passed: ' + (results.length - failed.length) + '  Failed: ' + failed.length);
  failed.forEach(f => console.log('FAILED: ' + f.name + ' | ' + f.detail));
  fs.writeFileSync(RESULT_FILE, JSON.stringify(results, null, 2));
  process.exit(0);
})().catch(err => {
  console.error('HARNESS ERROR:', err);
  const failed = results.filter(r => !r.pass);
  console.log('Partial: total ' + results.length + ' failed ' + failed.length);
  process.exit(2);
});
