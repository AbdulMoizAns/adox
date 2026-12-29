# Tests

All tests are plain Node/Python scripts with no npm dependencies. Run the Node
commands from the extension root (`adox/`). CI (`.github/workflows/ci.yml`)
runs the syntax checks and static validators; the real-browser E2E suite is run
locally.

## Static validation

```powershell
node tests/validate_all.js    # static DNR rules, manifest, no remote/inline/eval code, config alignment, shared helper edge cases
node tests/validate_sync.js   # guard defaults vs protection-config.json + regression invariants
node tests/validate_perf.js   # performance invariants (scoping, observers, lazy loading, DNR minimality, caches)
```

## Real-browser E2E

The E2E suite drives a real Chromium-based browser (Microsoft Edge 159 was used
for the recorded run) over the Chrome DevTools Protocol against the local test
server in `tests/test-server.py`.

1. Start the test server:

   ```powershell
   python tests/test-server.py 8765
   ```

2. Launch a fresh headless browser profile with the extension loaded and CDP on
   port `9222` (adjust the browser path/extension path):

   ```powershell
   & "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" `
     --headless=new --disable-gpu --remote-debugging-port=9222 `
     --user-data-dir="$env:TEMP\adox-e2e-profile" `
     --disable-extensions-except="M:\vibe coding\adox" `
     --load-extension="M:\vibe coding\adox" `
     --no-first-run --no-default-browser-check about:blank
   ```

3. Run the suite:

   ```powershell
   node tests/e2e.js
   ```

Optional environment variables:

- `E2E_EXT_ID`: override the unpacked extension ID. By default the script
  derives it from the repo directory using Chrome's unpacked-extension ID
  algorithm; set this if the browser loads the extension from a different path
  or path casing.
- `E2E_BASE`: test site base URL (default `http://localhost:8765`).
- `E2E_RESULT_FILE`: where to write the JSON results (default in the OS temp dir).

The suite resets extension settings at the end and checks ~108 behaviors across
popup/options UI, DNR blocking, whitelist rules, custom rules, cosmetics,
overlay heuristics (dynamic + existing DOM), anchor/popup/meta-refresh/
notification guards, toggles, and worker reachability. Some checks navigate to
`https://example.org`, so an internet connection is required.
