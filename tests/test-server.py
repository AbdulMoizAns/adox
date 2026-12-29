import http.server
import socketserver
import socket
import sys
from urllib.parse import urlparse, parse_qs

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765

PAGES = {}

PAGES["/"] = """<!doctype html>
<html><head><meta charset="utf-8"><title>Ad Blocker Test Page</title></head>
<body>
  <h1 id="heading">Ad Blocker Test Page</h1>
  <p><a id="external" href="https://example.org/landing">External link</a></p>
  <p><a id="externalBlank" href="https://example.org/blank" target="_blank">External blank</a></p>
  <p><a id="adlink" href="https://pagead2.googlesyndication.com/click">Ad link</a></p>
  <p><a id="deeplink" href="intent://example.com/#Intent;scheme=https;end">Deep link</a></p>
  <p><a id="customlink" href="myapp://open/thing">Custom link</a></p>
  <p><a id="samelink" href="/local">Same site link</a></p>
  <img id="pixel" src="https://www.google-analytics.com/collect?v=1" width="1" height="1">
  <script src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js"></script>
  <div id="ad-overlay" style="position:fixed;inset:0;z-index:2000;background:rgba(0,0,0,.5);color:white">Advertisement</div>
  <div id="push-prompt" class="push-notification-prompt" style="position:fixed;bottom:10px;left:10px;z-index:1500;background:#fff">Push notifications</div>
  <div id="legit-overlay" style="position:fixed;bottom:10px;right:10px;z-index:100;background:#eee">Cookie notice</div>
</body></html>"""

PAGES["/local"] = """<!doctype html><html><head><meta charset="utf-8"><title>Local page</title></head>
<body><h1 id="heading">Local same-site page</h1></body></html>"""

PAGES["/auto-popup"] = """<!doctype html><html><head><meta charset="utf-8"><title>auto-popup</title>
<script>
  window.__result = 'pending';
  try { window.__result = 'ret:' + String(window.open('https://example.org/autopop', '_blank')); }
  catch (e) { window.__result = 'err:' + e.message; }
  document.title = 'autopop ' + window.__result;
</script></head><body><h1 id="heading">auto popup page</h1></body></html>"""

PAGES["/auto-popup-ad"] = """<!doctype html><html><head><meta charset="utf-8"><title>auto-popup-ad</title>
<script>
  window.__result = 'pending';
  try { window.__result = 'ret:' + String(window.open('https://adnxs.com/pop', '_blank')); }
  catch (e) { window.__result = 'err:' + e.message; }
  document.title = 'autopopad ' + window.__result;
</script></head><body><h1 id="heading">auto popup ad page</h1></body></html>"""

PAGES["/popup-user"] = """<!doctype html><html><head><meta charset="utf-8"><title>popup-user</title></head>
<body><h1 id="heading">popup user gesture</h1>
<button id="btn" style="padding:12px 24px;font-size:16px" onclick="window.__r = String(window.open('https://example.org/userpop','_blank'))">Open popup</button>
</body></html>"""

PAGES["/auto-redirect"] = """<!doctype html><html><head><meta charset="utf-8"><title>auto-redirect</title></head>
<body><h1 id="heading">auto redirect page</h1>
<script>
  window.__ran = true;
  location.assign('https://example.org/autoredirect');
</script></body></html>"""

PAGES["/auto-redirect-ad"] = """<!doctype html><html><head><meta charset="utf-8"><title>auto-redirect-ad</title></head>
<body><h1 id="heading">auto redirect ad page</h1>
<script>
  window.__ran = true;
  location.replace('https://taboola.com/');
</script></body></html>"""

PAGES["/meta-ad"] = """<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="refresh" content="0;url=https://taboola.com/">
<title>meta-ad</title></head>
<body><h1 id="heading">meta ad page</h1></body></html>"""

PAGES["/meta-external"] = """<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="refresh" content="0;url=https://example.org/meta">
<title>meta-external</title></head>
<body><h1 id="heading">meta external page</h1></body></html>"""

PAGES["/meta-deeplink"] = """<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="refresh" content="0;url=myapp://open/meta">
<title>meta-deeplink</title></head>
<body><h1 id="heading">meta deeplink page</h1></body></html>"""

PAGES["/meta-slow"] = """<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="refresh" content="30;url=https://example.org/slow">
<title>meta-slow</title></head>
<body><h1 id="heading">meta slow page</h1></body></html>"""

PAGES["/notification"] = """<!doctype html><html><head><meta charset="utf-8"><title>notification</title></head>
<body><h1 id="heading">notification page</h1>
<script>
  window.__notif = 'pending';
  try {
    Notification.requestPermission().then(function (r) {
      window.__notif = r;
      document.title = 'notif:' + r;
      var d = document.createElement('div'); d.id = 'notif-result'; d.textContent = 'notif:' + r; document.body.appendChild(d);
    });
  } catch (e) { window.__notif = 'err:' + e.message; document.title = 'notif:err'; }
</script></body></html>"""

PAGES["/notification-user"] = """<!doctype html><html><head><meta charset="utf-8"><title>notification-user</title></head>
<body><h1 id="heading">notification user page</h1>
<button id="notifBtn" style="padding:12px 24px;font-size:16px" onclick="window.__notif = 'pending'; Notification.requestPermission().then(function (r) { window.__notif = r; document.title = 'notif:' + r; });">Enable notifications</button>
</body></html>"""

PAGES["/overlay-existing"] = """<!doctype html><html><head><meta charset="utf-8"><title>overlay-existing</title></head>
<body><h1 id="heading">existing overlay page</h1>
<div id="sponsored-layer" class="sponsored-layer" style="display:flex;position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:3000;background:#000;color:#fff">Sponsored</div>
</body></html>"""

PAGES["/overlay-dynamic"] = """<!doctype html><html><head><meta charset="utf-8"><title>overlay-dynamic</title></head>
<body><h1 id="heading">dynamic overlay page</h1>
<div id="legit-overlay" style="position:fixed;bottom:10px;right:10px;z-index:100;background:#eee">Cookie notice</div>
<script>
  setTimeout(function () {
    var d = document.createElement('div');
    d.id = 'ad-overlay-2';
    d.className = 'ad-overlay sponsored';
    d.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:3000;background:#000;color:#fff';
    d.textContent = 'Advertisement';
    document.body.appendChild(d);
  }, 250);
</script></body></html>"""

PAGES["/pixel-external"] = """<!doctype html><html><head><meta charset="utf-8"><title>pixel-external</title></head>
<body><h1 id="heading">external pixel page</h1>
<img id="ext-pixel" src="https://example.org/test-pixel.png" width="1" height="1">
</body></html>"""

PAGES["/noop"] = """<!doctype html><html><head><meta charset="utf-8"><title>noop</title></head>
<body><h1 id="heading">noop page</h1></body></html>"""

PAGES["/perf-frame"] = """<!doctype html><html><head><meta charset="utf-8"><title>perf frame</title></head>
<body><p>frame content</p></body></html>"""

# Synthetic perf stress page: 4 local iframes + 2.5s of batched DOM insertion and
# style/attribute churn + occasional sponsored/ad-overlay nodes.
PAGES["/perf"] = """<!doctype html><html><head><meta charset="utf-8"><title>Performance stress page</title></head>
<body>
<h1 id="heading">Performance stress page</h1>
<iframe src="/perf-frame"></iframe>
<iframe src="/perf-frame"></iframe>
<iframe src="/perf-frame"></iframe>
<iframe src="/perf-frame"></iframe>
<div id="stage"></div>
<script>
(function () {
  var stage = document.getElementById('stage');
  var tiles = [];
  for (var i = 0; i < 60; i++) {
    var d = document.createElement('div');
    d.className = 'tile t' + i;
    d.textContent = 'tile ' + i;
    stage.appendChild(d);
    tiles.push(d);
  }
  var made = 0;
  var start = performance.now();
  var timer = setInterval(function () {
    var frag = document.createDocumentFragment();
    for (var j = 0; j < 25; j++) {
      var el = document.createElement('div');
      el.className = 'row' + (made % 17 === 0 ? ' sponsored' : '');
      el.textContent = 'row ' + made;
      frag.appendChild(el);
      made++;
    }
    stage.appendChild(frag);
    for (var k = 0; k < tiles.length; k++) {
      tiles[k].style.opacity = (made % 2) ? '0.99' : '1';
    }
    if (made % 200 === 0) {
      var ad = document.createElement('div');
      ad.className = 'sponsored-layer';
      ad.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:3000;background:#000;color:#fff';
      ad.textContent = 'Advertisement';
      stage.appendChild(ad);
    }
    if (performance.now() - start > 2500) {
      clearInterval(timer);
      window.__perfDone = true;
    }
  }, 40);
})();
</script>
</body></html>"""


PAGES["/frames"] = ('<!doctype html><html><head><meta charset="utf-8"><title>frames page</title></head>'
                    '<body><h1 id="heading">frames page</h1>'
                    + ''.join('<iframe src="/perf-frame"></iframe>' for _ in range(10))
                    + '</body></html>')

OBSERVER_HEAD = (
    '<!doctype html><html><head><meta charset="utf-8">'
    '<script>'
    'window.__stopped = false; window.__removed = false;'
    'window.__obs = new MutationObserver(function (muts) {'
    '  if (window.__stopped) return;'
    '  for (var i = 0; i < muts.length; i++) {'
    '    var added = muts[i].addedNodes;'
    '    for (var j = 0; j < added.length; j++) {'
    '      var n = added[j]; if (!n || n.nodeType !== 1) continue;'
    '      var meta = (n.tagName === "META" && /^refresh$/i.test(n.getAttribute("http-equiv") || "")) ? n : (n.querySelector ? n.querySelector(\'meta[http-equiv="refresh"]\') : null);'
    '      if (meta) { window.__stopped = true; window.__obs.disconnect(); try { meta.remove(); window.__removed = true; window.stop(); window.__stopOk = true; } catch (e) { window.__stopErr = String(e); } return; }'
    '    }'
    '  }'
    '});'
    'window.__obs.observe(document, { childList: true, subtree: true });'
    '</script>'
    '<meta http-equiv="refresh" content="%s;url=%s">'
    '<title>observer-test</title></head>'
)
OBSERVER_BODY = (
    '<body><h1 id="heading">streamed body</h1>'
    '<script>window.__bodyRan = true;</script>'
    '<p>BODY_CONTENT_MARKER</p></body></html>'
)

PAGES["/stream-meta"] = OBSERVER_HEAD % ("2", "https://example.org/stream-meta") + OBSERVER_BODY
PAGES["/meta-inline-observer"] = OBSERVER_HEAD % ("2", "https://example.org/meta-inline-observer") + OBSERVER_BODY
PAGES["/stream-meta-fast"] = OBSERVER_HEAD % ("0", "https://example.org/stream-meta-fast") + OBSERVER_BODY


class Handler(http.server.BaseHTTPRequestHandler):
    def _send(self, code, body):
        data = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except Exception:
            pass

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path in ("/stream-meta2", "/stream-meta-fast2"):
            import time
            delay = "2" if path == "/stream-meta2" else "0"
            head = ('<!doctype html><html><head><meta charset="utf-8">'
                    '<meta http-equiv="refresh" content="' + delay + ';url=https://example.org' + path + '">'
                    '<title>stream2</title></head>')
            body2 = ('<body><h1 id="heading">streamed2 body</h1><script>window.__bodyRan = true;</script>'
                     '<p>BODY_CONTENT_MARKER</p></body></html>')
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                self.wfile.write(head.encode("utf-8"))
                self.wfile.flush()
                time.sleep(0.9)
                self.wfile.write(body2.encode("utf-8"))
                self.wfile.flush()
            except Exception:
                pass
            return
        if path in ("/stream-meta", "/stream-meta-fast"):
            import time
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            head = OBSERVER_HEAD % (("2" if path == "/stream-meta" else "0"), "https://example.org" + path)
            body = OBSERVER_BODY.replace("streamed body", "streamed body " + path)
            try:
                self.wfile.write(head.encode("utf-8"))
                self.wfile.flush()
                time.sleep(0.9)
                self.wfile.write(body.encode("utf-8"))
                self.wfile.flush()
            except Exception:
                pass
            return
        body = PAGES.get(path)
        if path in ("/bu-meta", "/bu-location", "/bu-click"):
            qs = parse_qs(parsed.query)
            mode = qs.get("mode", ["stop"])[0]
            handler_js = {
                "stop": "window.stop();",
                "prevent": "e.preventDefault(); e.returnValue = '';",
                "both": "e.preventDefault(); e.returnValue = ''; window.stop();",
                "stop-return": "window.stop(); e.returnValue = '';",
                "none": ""
            }.get(mode, "window.stop();")
            bu_script = ("<script>window.__buCount = 0; window.addEventListener('beforeunload', function (e) { window.__buCount++; " + handler_js + " });</script>")
            if path == "/bu-meta":
                body = ('<!doctype html><html><head><meta charset="utf-8">' + bu_script +
                        '<meta http-equiv="refresh" content="2;url=https://example.org/bu-target">'
                        '<title>bu-meta</title></head><body><h1 id="heading">bu meta</h1><p>BU_BODY_MARKER</p></body></html>')
            elif path == "/bu-location":
                body = ('<!doctype html><html><head><meta charset="utf-8">' + bu_script +
                        '<title>bu-location</title></head><body><h1 id="heading">bu location</h1>'
                        '<script>window.__ran = true; location.assign("https://example.org/bu-loc");</script></body></html>')
            else:
                body = ('<!doctype html><html><head><meta charset="utf-8">' + bu_script +
                        '<title>bu-click</title></head><body><h1 id="heading">bu click</h1>'
                        '<a id="lnk" href="https://example.org/bu-click-target">target</a></body></html>')
        elif path == "/meta-test":
            qs = parse_qs(parsed.query)
            delay = qs.get("delay", ["0"])[0]
            target = qs.get("url", ["https://example.org/meta"])[0]
            body = ('<!doctype html><html><head><meta charset="utf-8">'
                    '<meta http-equiv="refresh" content="' + delay + ';url=' + target + '">'
                    '<title>meta-test</title></head><body><h1 id="heading">meta test page</h1></body></html>')
        if body is None:
            body = "<!doctype html><html><head><title>404</title></head><body>not found</body></html>"
            code = 404
        else:
            code = 200
        data = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except Exception:
            pass

    def log_message(self, *args):
        pass


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    address_family = socket.AF_INET6
    daemon_threads = True
    allow_reuse_address = True
    def server_bind(self):
        try:
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        except Exception:
            pass
        super().server_bind()


with Server(("::", PORT), Handler) as httpd:
    print("serving on", PORT, flush=True)
    httpd.serve_forever()
