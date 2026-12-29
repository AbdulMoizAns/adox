# Simple Ad Blocker (Manifest V3)

A lightweight, privacy-friendly Chrome ad and tracker blocker built with `declarativeNetRequest` plus layered, local-only DOM guards. All configuration stays in `chrome.storage.local`; there is no telemetry, no remote code, no `eval`, and no build step.

---

## 1. File tree

```text
adox/
├── manifest.json              # MV3 manifest (minimal permissions)
├── background.js              # Service worker: settings, DNR sync, best-effort stats
├── rules.json                 # 62 packaged static DNR block rules (44 ad/tracker domain rules + 18 main-frame redirect rules)
├── protection-config.json     # Shared domain list + heuristic thresholds for content scripts
├── cosmetic-selectors.json    # Conservative CSS selectors for ad containers
├── overlay-selectors.json     # Conservative CSS selectors for overlays/interstitials/push prompts
├── main-guard.js              # MAIN world (top frame, http/https): window.open, Notification guards
├── navigation-guard.js        # Isolated world (top frame, http/https): click capture, meta refresh cancel, Shadow DOM warnings
├── content.js                 # document_idle: CSS-only cosmetics + debounced childList-only overlay observer
├── popup.html / popup.css / popup.js
├── options.html / options.css / options.js
├── lib/shared.js              # Shared validation and DNR rule-building helpers
├── icons/icon16.png, icon48.png, icon128.png
├── tests/                     # Static validators + real-browser E2E harness (see tests/README.md)
├── LICENSE                    # MIT license
└── README.md
```

No bundler is used: plain HTML, CSS, and classic JavaScript load as-is (`importScripts` in the service worker, `<script src>` in pages, and manifest-declared `world: "MAIN"` for the page-world guard).

---

## 2. Installation (unpacked)

1. Open Chrome and go to `chrome://extensions`.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select the `adox` folder (the folder containing `manifest.json`).
4. Pin **Simple Ad Blocker** to the toolbar and click its icon to open the popup.

Reload after editing files: click the refresh icon on the extension card, then reload open tabs (content-script changes apply to newly loaded tabs).

**Troubleshooting (important):**

- **Symptom:** popup shows *"Could not establish connection. Receiving end does not exist."*, no blocking, no warnings. **Cause:** the extension was not reloaded after updating files, or `background.js` isn't registered. This repo's `manifest.json` declares `"background": { "service_worker": "background.js" }`; that line is required for settings seeding, messaging, whitelist/custom dynamic rules, and guard config.
  **Fix:** open `chrome://extensions` → click the reload icon on **Simple Ad Blocker** (if it still fails, Remove and Load unpacked again), then reload the test tab. Confirm the service worker shows **active** on the extension card.
- If the popup opens but a tab keeps the old behavior, reload that tab so the updated content scripts inject.
- The guard defaults are duplicated synchronously inside `main-guard.js` (`SYNC_CONFIG`) and `navigation-guard.js` (`SYNC_DEFAULTS`) so they work at `document_start` before the service worker responds; `tests/validate_sync.js` / `tests/validate_all.js` check they match `protection-config.json` and `rules.json`.

---

## 3. Protection layers

| # | Category | Mechanism | Default behavior |
|---|---|---|---|
| 1 | External anchor clicks | Capture-phase `click` listener in `navigation-guard.js` | Known ad domain → auto-block + toast; third-party domain → warning modal with **Allow once** / **Allow this site** / **Block**; deep links → warning |
| 2 | Popups / popunders | MAIN-world `window.open` override (`main-guard.js`) + isolated warning UI | Known ad domain or no user activation → blocked; user-initiated third-party popup → warning with bypass |
| 3 | Meta refresh & JS location redirects | DNR `main_frame` rules + top-frame MutationObserver on `<meta http-equiv="refresh">` that cancels the scheduled refresh with `window.stop()` | Meta refresh to a known ad domain → cancelled + toast; fast (≤ 2 s) meta refresh to a third-party domain or custom scheme → cancelled + warning modal with bypass; script `location.*` redirects to known ad domains → blocked at network layer (ad page never loads; arbitrary third-party `location.*` targets are not interceptable in MV3, see §7) |
| 4 | Third-party iframes, embeds, scripts, pixels, beacons, fetch/XHR/WebSocket/EventSource | Static DNR rules (`rules.json`) across `sub_frame`, `object`, `script`, `image`, `ping`, `xmlhttprequest`, `websocket`, `media`, `font`, `stylesheet`, `other` | Automatic blocking; DNR works at the network stack regardless of which JS API issued the request |
| 5 | Overlay / interstitial / clickjacking ads | `overlay-selectors.json` CSS + debounced, `childList`-only, capped MutationObserver heuristic in `content.js` | Hide matching overlays with `display: none !important` (element not removed, so page JS references stay intact) |
| 6 | Push notification prompts & notification clicks | MAIN-world `Notification.requestPermission` and `ServiceWorkerRegistration.prototype.showNotification` overrides | Unsolicited prompt → auto-deny + toast; user-triggered prompt → warning modal; unsolicited site notifications suppressed; notification-click destinations to known ad domains still blocked by DNR `main_frame` rules |
| 7 | Deep links / intent URLs | Anchor click and meta-refresh heuristics | Non-HTTP(S) schemes other than `mailto:`, `tel:`, `sms:` → warning with explicit bypass |

**Whitelist semantics**: adding a hostname to the whitelist (from the popup, Options, or the warning dialog's **Allow this site**) exempts that site and its subdomains from **all** protections, including network blocking, cosmetic/overlay filtering, link warnings, popup guarding, and notification guarding.

**Warning dialog**: rendered in a closed Shadow DOM with isolated styles; buttons are **Block**, **Allow this site** (adds the current hostname to the whitelist), and **Allow once** (bypasses only that action). All untrusted text is inserted with `textContent`, never `innerHTML`.

---

## 4. Usage

### Popup
- **Current site** shows the active tab's hostname (or a friendly notice on `chrome://`, `about:`, and extension pages).
- **Blocker enabled** toggles all blocking globally (static + dynamic rules + DOM guards).
- **Disable on this site** whitelists the current hostname.
- **Blocked requests (approx.)** shows recent matches on this tab and a recorded lower-bound total (see [Statistics](#8-statistics-and-their-limitations)).
- **Open Options** opens the settings page.

### Options
- Global toggles: **Enable blocker**, **Cosmetic filtering**, **Navigation & link protection**, **Overlay & interstitial protection**, **Notification prompt protection**.
- **Whitelist**: add comma/newline-separated domains, remove via chips.
- **Custom blocking rules**: one per line, validated before saving (`#`/`!` comments allowed).
- **Import / Export** JSON, and **Reset to defaults** with confirmation.

### Supported custom rule syntax

| Input | Generated DNR condition |
|---|---|
| `ads.example.com` | `requestDomains: ["ads.example.com"]` (domain + subdomains) |
| `\|\|tracker.example.net^` | `urlFilter: "\|\|tracker.example.net^"` |
| `https://example.com/ads/*` | `urlFilter: "\|https://example.com/ads/*"` |
| `/banner/creative.js` | `urlFilter: "/banner/creative.js"` |

Static rules in `rules.json` can be extended with objects containing unique `id`, `priority`, `action`, and `condition` fields. Keep `protection-config.json`'s `knownAdDomains` aligned if you add domains you also want the navigation heuristics to recognize.

---

## 5. Permissions and privacy

| Permission / key | Why it is needed |
|---|---|
| `declarativeNetRequest` | Grants implicit `block` and `allow` rule evaluation **without** host permissions. No `host_permissions: ["<all_urls>"]` is required (only needed for `declarativeNetRequestWithHostAccess` or header/redirect rules on arbitrary hosts). |
| `storage` | Persists settings and the approximate counter in `chrome.storage.local`. |
| `activeTab` | Granted only when you click the popup; lets the popup read the active tab URL and query recent rule matches for that tab. |
| `content_scripts` on `http://*/*`, `https://*/*` (top frame only) | Required for cosmetic/overlay CSS and navigation guards on arbitrary web pages. Never injected into `chrome://`, `file://`, `ftp://`, extension pages, or into child iframes (`all_frames: false`). The two guards are passive, synchronous `document_start` scripts (needed to catch early inline scripts and parser-inserted meta refresh); `content.js` runs at `document_idle` with in-memory settings and no network reporting. |
| `web_accessible_resources` (JSON config/selectors only) | Lets content scripts fetch packaged static data. No executable code or user data is exposed. |

- **No remote code**: all scripts and data are packaged locally; no `eval`, `new Function`, external fetches, analytics, or telemetry.
- **No `webRequest` blocking**, no `tabs` permission, no `declarativeNetRequestFeedback`.

---

## 6. MV3 limitations (important)

1. **Rule limits**: Chrome guarantees at least 30,000 static rules across up to 50 enabled static rulesets, and exposes `MAX_NUMBER_OF_DYNAMIC_RULES` (30,000 on Chrome 121+, 5,000 fallback here) for safe `block`/`allow` dynamic rules. Regex rules are capped at 1,000 per ruleset and ~2 KB compiled complexity. Options shows current dynamic rule usage and rejects writes that would exceed the quota. Dynamic IDs use disjoint ranges (`1000000+` allow, `2000000+` block) vs. static (`1..62`), and `background.js` replaces the whole dynamic ruleset atomically. Settings are rolled back if applying the new rule set fails.
2. **Advanced filter syntax is unsupported**: MV3 `declarativeNetRequest` cannot run arbitrary JS-based rules (`elemhide`, `:has-text()`, `@@` exceptions, `$third-party`/`$domain` modifiers, scriptlets). This extension supports a curated domain list, DNR `urlFilter` patterns, and a small CSS selector list — a lightweight starter blocker, not a full EasyList replacement.
3. **Static rulesets and updates**: enabled static rulesets persist across browser sessions but reset to manifest defaults on extension update; `onInstalled`/`onStartup` reconcile them with saved settings.
4. **Service-worker lifecycle**: `background.js` can be suspended at any time; persistent state lives in `chrome.storage.local` and DNR rules are persisted by Chrome.

---

## 7. Protection limitations (read carefully)

No extension can guarantee 100% ad/navigation blocking on the open web. Specifically:

- **JS navigations (`location.*`)**: In Chromium, `location.assign`, `location.replace`, `location.href`, etc. are `[LegacyUnforgeable]` own properties of the `location` object (non-writable and non-configurable — `Object.getOwnPropertyDescriptor(location, 'assign')` shows `writable: false, configurable: false`), so a page-world script cannot override them. `location.href = ...`, `location = ...`, and aliased `location.assign` calls to arbitrary third-party domains are therefore **not** intercepted. Redirects to known ad domains are still blocked at the network layer by DNR `main_frame` rules (the target page never loads). An `href` assignment on an anchor element is still caught by our capture-phase `click` listener when the user clicks it.
- **Meta refresh**: Chrome schedules a refresh the moment the `<meta http-equiv="refresh">` tag is parsed and **ignores later edits or removal** of the element. The guard therefore cancels a pending refresh by calling `window.stop()` just before it would fire (immediately for 0 s, otherwise at `delay − 350 ms`). Because `window.stop()` also stops loading a document that is still streaming, this is only applied to top-frame refreshes with delay ≤ 2 s targeting a known ad domain (removed + toast), a third-party domain, or a custom scheme (removed + warning modal). If such a page is still streaming when the refresh would have fired, the remainder won't load; slow refreshes (e.g. 30 s) are deliberately left untouched, and refreshes to same-site URLs are ignored. Known ad destinations are additionally covered by DNR `main_frame` rules.
- **Server-side / HTTP redirects**: 301/302 chains and server-side open redirects never touch page JS; only the final destination can be evaluated by DNR. A redirect to a non-listed domain cannot be warned about by DOM guards.
- **First-party cloaked ads**: ads served from the same hostname as the content (or from a whitelisted domain) share origin with legitimate content and cannot be distinguished by domain rules. Cosmetic/overlay heuristics are conservative to avoid breaking sites, so some overlays will remain.
- **Native deep links & OS/browser UI**: `intent://`, `market://`, and custom protocol handlers are handed to the OS/browser; we can only warn before the handoff, not control the target app.
- **Push notifications**: the browser's native permission bubble and clicks in the browser/OS notification center cannot be intercepted by a content script. We prevent unsolicited prompts at the API level and rely on DNR for known ad destinations opened after a notification click. If permission was already granted before installation, existing subscriptions may still deliver notifications.
- **Modified clicks**: Ctrl/Cmd/Shift-clicks and middle-clicks are not intercepted (to preserve normal browsing).
- **Startup timing & message channel**: `main-guard.js` overrides and the meta-refresh observer install synchronously at `document_start`. Early popup/notification decisions are queued until the config handshake and stored settings finish loading, so whitelisted/disabled sites are respected. Because the MAIN world and isolated world share `window.postMessage` and the DOM, a hostile page can read the `data-sab-channel` token and forge `SAB_CONFIG` / `SAB_TOAST` / `SAB_EVENT` / `SAB_RESOLVE` messages (fake warnings, or suppressing its own MAIN-world guards). MAIN-world patches and this handshake are best-effort against adversarial scripts, not a security boundary. All warning UI is rendered in a closed Shadow DOM with `textContent` only, so forged text cannot become script/HTML.
- **Same-site heuristic**: third-party detection uses a small public-suffix heuristic (~15 common multi-label TLDs), not the full PSL.
- **Iframe UI**: content scripts are declared `all_frames: false` for performance, so link-click, popup, notification, and meta-refresh warnings are only produced for the top frame. Popups/links triggered inside child iframes are not intercepted by DOM guards; their network requests (including `sub_frame` navigations and resources) are still blocked by DNR at the network layer.
- **Meta-refresh observer window**: the meta-refresh `MutationObserver` disconnects ~3 s after `load`. Parser-inserted and early script-inserted refresh tags are caught (the common case), but a refresh tag injected much later by a long-running page timer is not inspected; known ad destinations are still blocked by DNR `main_frame` rules.
- **Cosmetic heuristics**: dynamic overlay detection is debounced by 200 ms, ignores attribute-only changes, and stops after 25 JS-detected hidden overlays per page (pending candidates are capped at 80). Static CSS selectors in `cosmetic-selectors.json` / `overlay-selectors.json` are unaffected and apply immediately.

---

## 8. Statistics and their limitations

**Exact global blocking counts are not possible with minimal MV3 permissions.** `onRuleMatchedDebug` + `declarativeNetRequestFeedback` only work for **unpacked** extensions and are debugging-only. With `activeTab` granted on popup open, `getMatchedRules({ tabId })` returns recent matches (~5 minutes) for that tab (quota 20 calls/10 min; user-gesture calls exempt). Therefore:

- **This tab (recent)**: block-rule matches returned for the active tab (approximate).
- **Recorded total**: lower-bound cumulative sum of newly seen matches collected on popup open, deduplicated by timestamp + rule ID.
- The toolbar badge shows the recent count for the active tab. Treat all numbers as indicators, not exact lifetime counts.

---

## 9. Performance

The extension follows a **DNR-first** design: network blocking and whitelisting are evaluated declaratively by Chrome, and JavaScript content scripts exist only for things DNR cannot do (DOM overlays, click/popup/notification/meta-refresh heuristics). The rules below are enforced by a static test (`tests/validate_perf.js`) in addition to the runtime E2E suite.

### What was optimized

| Area | Implementation | Tradeoff |
|---|---|---|
| Network filtering | 62 static DNR rules + dynamic rules with no regex; at most **2 allow rules per whitelisted domain** (`initiatorDomains` + `requestDomains` main-frame) and **1 block rule per custom rule**; domain-based rules use the fast `requestDomains` / `initiatorDomains` paths | Custom `urlFilter` patterns are less expressive than full EasyList syntax (see §6) |
| Injection scope | All content scripts match only `http://*/*`, `https://*/*` and run **top frame only** (`all_frames: false`); no injection into iframes, `chrome://`, `file://`, `ftp://`, or extension pages | DOM guards do not warn on actions inside child iframes; DNR still blocks their network requests |
| Timing | `content.js` runs at `document_idle`. `main-guard.js` and `navigation-guard.js` remain at `document_start` as a deliberate early-boot exception so inline head scripts and parser-inserted meta refreshes can be guarded | Guards execute earlier than `document_idle`; they are kept passive (no DOM scans, no config fetch unless active, no polling) |
| Cosmetic filtering | Pure CSS via one small injected stylesheet; nothing is removed and no JS runs per selector | Selectors are a curated conservative list |
| Dynamic overlay heuristic | `content.js` recomputes a CSS candidate selector from markers, pre-filters added nodes natively (`matches`/`querySelectorAll`), watches **`childList` only** (never `style`/`class`/`id` attributes), debounces processing by 200 ms, caps pending candidates at 80 and JS-hidden overlays at 25 (then disconnects the observer), and stops completely when disabled/whitelisted | Dynamic overlays can appear for up to ~200 ms; attribute-only class changes are not re-inspected; after 25 JS-detected overlays the heuristic stops |
| Content-script state | Settings are read once from `chrome.storage.local`, then cached in memory and refreshed via `chrome.storage.onChanged`; `protection-config.json` is fetched lazily only when a guard/cosmetic path is active; overlay style/observer is reconciled only when a relevance signature changes | Non-relevant settings edits do not touch the page; external storage edits still arrive via `onChanged` |
| Guards (navigation / MAIN world) | Known-ad matching uses a `Set` of domains with suffix lookups; `protection-config.json` is not fetched on disabled/whitelisted pages; the meta-refresh observer is `childList`-only and disconnects ~3 s after `load`; Shadow DOM UI is created on first toast/modal only | Meta refresh tags injected long after load are not watched (known ad destinations still blocked by DNR; see §7) |
| Background worker | In-memory `settingsCache` / `statsCache`; message handlers no longer read storage on every event; DNR rule updates are serialized and coalesced — a storage change caused by the worker's own write does not trigger a second `updateDynamicRules` | External/direct storage writes are reconciled within ~60 ms |
| Popup & Options | Scripts are loaded with `defer`; Options lazy-loads `lib/shared.js` via dynamic `import()` only when adding a domain or saving custom rules; popup renders from one `GET_STATE`, reuses cached state for the site toggle, and defers `COLLECT_MATCHES` to `requestIdleCallback` | Popup stats can appear up to ~500 ms after first paint; a popup left open does not re-read external option changes (reopen to refresh) |

### Measured results

Benchmark setup: Microsoft Edge 159 headless (Manifest V3), local test server, fresh browser profile per run, **median of 5 runs**, single machine. Three variants: **baseline** (no extension), **old** (commit `2c10a69`, before this pass), **new** (this version). Metrics were read through the Chrome DevTools Protocol `Performance.getMetrics` domain (the same tracing/metrics engine that backs the DevTools Performance panel): deltas from an idle `/noop` page through navigating to the workload page and letting its workload finish plus settle.

- **`/perf` workload** — 60 tiles, then 2.5 s of DOM insertion batches (25 nodes every 40 ms), style churn on the 60 tiles, and periodic full-screen ad-marker overlays (`sponsored-layer`).
- **`/frames` workload** — a page containing 10 same-origin iframes.

**`/perf` (median of 5):**

| Variant | TaskDuration | ScriptDuration | RecalcStyleDuration | JSHeapUsedSize |
|---|---|---|---|---|
| Baseline (no extension) | 1,657 ms | 72 ms | 173 ms | 1.37 MB |
| Old (`2c10a69`) | 2,094 ms (+437) | 323 ms (+251) | 221 ms (+47) | 3.73 MB |
| **New** | **1,963 ms (+306)** | **172 ms (+100)** | **187 ms (+13)** | **2.51 MB** |

- Script overhead over baseline: **251 ms → 100 ms (~60% less)**.
- Total task overhead over baseline: **437 ms → 306 ms (~30% less)**.
- JS heap after the workload: **3.73 MB → 2.51 MB (~33% less)**; overlays were still hidden (old median 5, new median 6 JS-detected overlays).

**`/frames` (median of 5):**

| Variant | TaskDuration | ScriptDuration | RecalcStyleDuration | JSHeapUsedSize |
|---|---|---|---|---|
| Baseline (no extension) | 463 ms | 0 ms | 10 ms | 2.73 MB |
| Old (`2c10a69`) | 904 ms (+441) | 121 ms (+121) | 14 ms (+3) | 5.97 MB |
| **New** | **727 ms (+264)** | **25 ms (+25)** | **11 ms (+1)** | **3.15 MB** |

- Script overhead: **121 ms → 25 ms (~79% less)** because content scripts no longer boot in child frames.
- Total task overhead: **441 ms → 264 ms (~40% less)**.
- JS heap: **5.97 MB → 3.15 MB (~47% less)**.

Notes: these are synthetic stress workloads, not a universal score; absolute milliseconds vary by machine, page and browser build, so treat the relative overhead reduction as the signal. Network blocking itself has no JS cost in either version — it is declarative DNR. The remaining new overhead is the intentional JS overlay heuristic plus one-time config/style setup. The static validators and E2E harness live in `tests/` (not loaded at runtime); see `tests/README.md`.

### Measuring yourself in Chrome DevTools (Performance tab)

1. Load the extension unpacked, open the **Performance** tab in DevTools (F12 → Performance), and click **Record** (Ctrl+E) while reloading the page (or while injecting the overlay stress script). Stop after the page settles.
2. In the **Main** track, check the `content.js`, `navigation-guard.js`, and `main-guard.js` entries and the **Recalculate Style** / **Layout** bars. Content scripts are tagged with the extension name/ID when "Show extension" is enabled.
3. Open **Bottom-Up** and sort by **Activity**; check total **Scripting**, **Rendering**, and **Painting** time with the extension enabled vs. disabled (`chrome://extensions` toggle) on the same page and cache state.
4. Leave a page idle for ~5 s: there should be **no recurring script tasks, style recalcs, or layout** from the extension (the meta-refresh observer disconnects after load + ~3 s; the overlay observer only wakes on DOM child additions and debounces by 200 ms).
5. Use **More tools → Performance monitor** (JS heap size, DOM nodes, layout count) while running DOM churn: JS heap growth should stay small and the overlay observer should disconnect after the 25-overlay cap.
6. For popup/options, open their own DevTools (right-click popup → Inspect) and compare **Network** + **Sources** startup: `popup.js`/`options.js` are deferred, and `lib/shared.js` is only requested after adding a domain or saving custom rules.

---

## 10. Manual testing

1. **Load unpacked**: `chrome://extensions` → Developer mode → Load unpacked → select this folder. Confirm no errors.

### Category 1 — External anchor clicks
2. Visit a site with an outbound third-party link (e.g., a blog linking to another domain). Click it → a warning modal should appear with the target domain and **Block / Allow this site / Allow once**. Choose **Block** and confirm no navigation; click again and choose **Allow once** and confirm navigation proceeds. Repeat and choose **Allow this site**, then confirm subsequent external links on that site no longer warn (site whitelisted). Also test a link pointing to `https://pagead2.googlesyndication.com/` and confirm it is auto-blocked with a toast.

### Category 2 — Automatic popups / popunders
3. On a test page (or DevTools Console), run `window.open('https://example.org', '_blank')` after the page has loaded with no user gesture → popup should be blocked and a warning modal shown; **Allow once** should open it. Then run `window.open('https://adnxs.com/pop')` → auto-blocked with a toast (no modal).

### Category 3 — Meta refresh & JS location redirects
4. Add a fast refresh tag in DevTools Elements on a non-whitelisted page, e.g. `<meta http-equiv="refresh" content="0;url=https://example.org/">` (0–2 s) → the tag is removed, the page stays, and a warning modal appears (**Allow once** navigates, **Block** keeps the page). With `<meta http-equiv="refresh" content="0;url=https://taboola.com/">` → removed, page stays, toast "Blocked meta refresh to ad domain"; with `content="0;url=myapp://open"` → "Meta refresh deep link" warning. A 30 s refresh is left alone. In DevTools Console, run `location.assign('https://taboola.com/')` with no recent user gesture → the ad page is blocked by DNR `main_frame` (`ERR_BLOCKED_BY_CLIENT`, browser error page, no ad content). Note: `location.assign('https://example.org')` to an arbitrary third-party domain is **not** intercepted (Location is unforgeable in MV3; see §7) — no false claim otherwise.

### Category 4 — Third-party resources via DNR
5. On an ad-heavy page, open DevTools → **Network**, reload, and check for `net::ERR_BLOCKED_BY_CLIENT` on `sub_frame`, `script`, `image`, `ping`/`sendBeacon`, `xmlhttprequest`/`fetch`/`EventSource`, and `websocket` requests to domains in `protection-config.json`. Optionally run in Console: `fetch('https://google-analytics.com/collect'); new WebSocket('wss://doubleclick.net/ws')` and observe both blocked in Network.

### Category 5 — Overlay / interstitial / clickjacking ads
6. Inject a test overlay in DevTools Console: create a fixed full-screen div with `z-index: 99999`, class `ad-overlay`, containing an ad marker, and append to `document.body` → it should be hidden by the heuristic (JS-detected overlays are hidden within ~200 ms due to debouncing; `ad-overlay` itself is also matched by the static overlay CSS immediately). Toggle **Overlay & interstitial protection** off in Options and confirm new test overlays stay visible; toggle back on and confirm hiding resumes.

### Category 6 — Push notification prompts & clicks
7. In DevTools Console on a non-whitelisted page, run `Notification.requestPermission()` with no user gesture → returns `'denied'` immediately with a toast, and no browser prompt appears. Trigger it from a real button click on the page → warning modal appears; **Allow once** shows the native browser prompt; **Allow this site** whitelists the site. Call `navigator.serviceWorker.ready.then(r => r.showNotification('Test'))` without a gesture → suppressed with a toast. (Browser/OS notification-center clicks cannot be intercepted; a resulting navigation to a known ad domain is still blocked by DNR.)

### Category 7 — Deep links / intent URLs
8. Add `<a href="intent://example.com/#Intent;scheme=https;end">Open app</a>` to a page via DevTools and click it → deep-link warning modal appears with **Allow once** / **Allow this site** / **Block**. Confirm `mailto:` links do not warn. Also test `<a href="market://details?id=com.example">` or a fast meta refresh to `myapp://open` → warning modal.

### General checks
9. **Global toggle**: popup ON/OFF disables/enables both DNR rules and all DOM guards; reload a page to verify blocked requests succeed when OFF.
10. **Custom rules**: Options → add `ads.example.com`, save, verify a request to it is blocked (`ERR_BLOCKED_BY_CLIENT`); add invalid `||*bad` and confirm line-numbered error with no partial save.
11. **Import/export & reset**: export JSON, change settings, import to restore, test malformed JSON error, then reset with confirmation.
12. **Service worker console**: on `chrome://extensions`, open the **service worker** DevTools and check for errors. Inspect active rules with:
    ```js
    chrome.declarativeNetRequest.getDynamicRules().then(console.log);
    chrome.declarativeNetRequest.getEnabledRulesets().then(console.log);
    chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
      type: 'script'
    }).then(console.log);
    ```

---

## 11. Acceptance checklist

- [ ] Extension loads as unpacked in Chrome with no manifest or static-rule errors.
- [ ] Popup displays hostname, toggles global state and site whitelist, handles restricted pages.
- [ ] External third-party anchor clicks show a warning with whitelist/bypass; known ad links auto-block.
- [ ] Automatic `window.open` popups are blocked with a warning; ad-domain popups auto-block.
- [ ] Fast (`≤ 2 s`) meta refresh to a third-party domain/custom scheme is cancelled with a warning; to an ad domain it is cancelled with a toast; slow refreshes are untouched; `location.*` redirects to known ad domains are blocked by DNR `main_frame` rules.
- [ ] DNR blocks iframes, embeds, scripts, pixels, beacons, fetch/XHR/WebSocket/EventSource to known ad/tracker domains.
- [ ] Overlay/interstitial/clickjacking CSS + MutationObserver can be toggled and does not hide normal content.
- [ ] Unsolicited notification prompts/notifications are suppressed; user-triggered prompts warn.
- [ ] Deep links/intent URLs warn with explicit bypass; `mailto:`/`tel:`/`sms:` pass through.
- [ ] Custom rules validate and create dynamic DNR rules within Chrome's quota; import/export/reset work.
- [ ] Stats are clearly labeled approximate; limitations are documented.
- [ ] No remote code, no `eval`, no `webRequest` blocking, minimal permissions.

---

## 12. Verification performed

The extension is loaded unpacked in real Chromium (Microsoft Edge 159, Manifest V3, fresh profile) and driven end-to-end through the Chrome DevTools Protocol against a local multi-page test site; Node checks cover static rules, manifest fields, forbidden APIs, and drift between guard defaults and `protection-config.json`.

| Area | Result |
|---|---|
| Static validation (`tests/validate_all.js`, `tests/validate_sync.js`, `tests/validate_perf.js`) | 62 DNR rules valid with contiguous IDs; manifest OK; WAR scoped to http/https; no remote/inline/dynamic code; 44 config domains aligned + `mainFrameAdDomains` subset; shared helper rejects degenerate filters/backslash hostnames; sync guard defaults match config; regression invariants for notification prompt, startup settings gate, existing-DOM overlay scan, DNR rollback, UI error handling; all performance invariants hold (http/https top-frame-only injection, childList-only debounced capped overlay observer, bounded meta observer with lazy config, no regex DNR rules, minimal dynamic rule counts, deferred UI scripts, lazy `shared.js`, background caches) |
| Real-browser E2E suite (108 checks: popup, options, DNR blocking, cosmetics, overlays, anchor modal, popups, meta refresh, notifications, toggles, whitelist, custom rules, stats, worker reachability) | **108 passed / 0 failed** after the review fixes |
| CDP performance benchmark (`Performance.getMetrics`, median of 5, headless Edge 159) | See §9: script overhead old → new on `/perf` 251 ms → 100 ms; on `/frames` 121 ms → 25 ms; JS heap 3.73 → 2.51 MB and 5.97 → 3.15 MB |

Things specifically verified in-browser: background service worker active & seeding defaults, popup renders without errors, ad script/pixel blocked with `ERR_BLOCKED_BY_CLIENT`, cosmetic + overlay styles injected, external anchor warning modal with **Block / Allow this site / Allow once**, auto-popup modal + ad-popup toast, user-gesture popup flow, instant and 1–2 s meta refresh cancellation (including on a still-streaming document), slow meta refresh left untouched, whitelisted startup not canceling an instant meta refresh, known ad redirect domain blocked at `main_frame`, unsolicited notification suppression + user-gesture notification warning modal, dynamic overlay hiding + existing-DOM overlay scan/restore/re-enable, global OFF/ON, cosmetic toggle, whitelist dynamic allow rules, custom rule block/validation, options UI (chips, textarea, toggles, export, reset), and stats `getMatchedRules` activeTab behavior.

The test harnesses (`tests/`) are developer tools not loaded at runtime; see `tests/README.md` for commands.

---

## 13. License

[MIT](LICENSE) © 2026 Abdul Moiz Ansari

---

## ⚡ More Open-Source Tools by [Abdul Moiz Ansari](https://github.com/AbdulMoizAns)

| Project | What It Does | Stack |
| :--- | :--- | :--- |
| [**Windows Driver Updater**](https://github.com/AbdulMoizAns/win-driver-updater) | WHQL-certified Windows 10/11 driver updater & hardware scanner with rollback | `Python` `Win32` `pnputil` |
| [**Adox Ad Blocker**](https://github.com/AbdulMoizAns/adox) | Privacy-friendly Manifest V3 Chrome/Edge ad & tracker blocker (no telemetry) | `JavaScript` `MV3` `DNR` |
| [**XION VPN Workstation**](https://github.com/AbdulMoizAns/XION-VPN) | Autonomous Windows desktop VPN with Sing-Box Layer-3 TUN & Cloudflare DoH | `Python` `Sing-Box` `Wintun` |
| [**SHOX System Guardian**](https://github.com/AbdulMoizAns/shox) | Zero-dependency Windows monitor, RAM cleaner, hang watchdog & taskbar mini-bar | `Python` `Win32 API` |
| [**Drox Screen Studio**](https://github.com/AbdulMoizAns/drox) | GPU-accelerated screen annotation, whiteboard & synchronized FFmpeg recorder | `Python` `PyQt6` `FFmpeg` |
| [**ALPHA Typing Assistant**](https://github.com/AbdulMoizAns/typing-assistant) | Offline AI system-wide next-word predictor & autocomplete for Windows | `Python` `NLP` `pynput` |

🌐 **Portfolio:** [abdulmoizans.netlify.app](https://abdulmoizans.netlify.app/) · 💼 **LinkedIn:** [abdul-moiz-ansari](https://www.linkedin.com/in/abdul-moiz-ansari-91a132234)
