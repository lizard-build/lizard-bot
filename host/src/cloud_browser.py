#!/usr/bin/env python3
# The cloud browser: Camoufox (an anti-detect Firefox, the desktop-camoufox template) on the
# sandbox's desktop, for Claude as the MCP server "camoufox" (Streamable HTTP, JSON answers) on
# 127.0.0.1. lizard-bot-host writes this file to its state folder and runs it (camoufox.rs).
#
# One browser for every chat: its profile is the template's (/root/camoufox-profile), so sign-ins
# and cookies stay through restarts and pauses, and the template's own window service
# (lizard-camoufox) is stopped while this runs, as two browsers can't share a profile. The window
# is on the desktop (DISPLAY :1), so the user can watch it. geoip: time zone, language and place
# follow the IP the sandbox goes out from, the sandbox's proxy when it has one.
#
# Playwright's sync API stays in one thread (worker); HTTP threads hand it jobs.
#
#   python3 cloud_browser.py --port 8793      (token in LIZARD_CAMOUFOX_TOKEN)
import base64
import json
import os
import queue
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PROFILE = os.environ.get("LIZARD_CAMOUFOX_PROFILE", "/root/camoufox-profile")
FP_FILE = os.path.join(PROFILE, "lizard-fingerprint.json")
TOKEN = os.environ.get("LIZARD_CAMOUFOX_TOKEN", "")
PORT = int(sys.argv[sys.argv.index("--port") + 1]) if "--port" in sys.argv else 8793
SNAPSHOT_MAX = 40000
os.environ.setdefault("DISPLAY", ":1")


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, file=sys.stderr, flush=True)


def sh(*cmd, timeout=60):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except Exception as e:  # noqa: BLE001
        log("command", cmd[0], e)
        return None


# ---- the desktop and the profile ---------------------------------------------------------------

def take_over_desktop():
    # The template's window service holds the profile: stopped and kept stopped while this runs.
    sh("systemctl", "mask", "--runtime", "lizard-camoufox.service")
    sh("systemctl", "stop", "lizard-camoufox.service")
    if not os.path.exists("/tmp/.X11-unix/X1"):
        sh("lizard-desktop", "start", timeout=120)
        sh("systemctl", "stop", "lizard-camoufox.service")
    for _ in range(60):
        if os.path.exists("/tmp/.X11-unix/X1"):
            return
        time.sleep(1)


def fingerprint():
    try:
        with open(FP_FILE) as f:
            return json.load(f)
    except (OSError, ValueError):
        pass
    from camoufox.fingerprints import Screen, generate_fingerprint
    fp = generate_fingerprint(screen=Screen(min_width=1920, max_width=1920, min_height=1080, max_height=1080), os="windows")
    os.makedirs(PROFILE, mode=0o700, exist_ok=True)
    tmp = FP_FILE + ".tmp"
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        json.dump(fp, f)
    os.replace(tmp, FP_FILE)
    return fp


# ---- the browser (worker thread only) ----------------------------------------------------------

class Browser:
    def __init__(self):
        self.pw = None
        self.ctx = None
        self.page = None

    def ensure(self):
        if self.ctx is not None:
            try:
                self.ctx.pages  # noqa: B018 -- raises once the browser is gone
                if self.page is None or self.page.is_closed():
                    self.page = self.ctx.pages[-1] if self.ctx.pages else self.ctx.new_page()
                return
            except Exception:  # noqa: BLE001
                self.ctx = None
        take_over_desktop()
        from camoufox.utils import launch_options
        from playwright.sync_api import sync_playwright
        if self.pw is None:
            self.pw = sync_playwright().start()
        try:
            from camoufox import geolocation
            # Camoufox fetches its GeoIP data again when it is a week old: use what is on disk.
            if hasattr(geolocation, "needs_update"):
                geolocation.needs_update = lambda config=None: not geolocation.get_mmdb_path("ipv4", config or geolocation.load_geoip_config()).exists()
        except Exception:  # noqa: BLE001
            pass
        prefs = {"browser.startup.page": 3, "browser.sessionstore.resume_from_crash": True, "browser.sessionstore.interval": 5000}
        opts = launch_options(headless=False, geoip=True, fingerprint=fingerprint(), window=(1600, 900),
                              firefox_user_prefs=prefs, i_know_what_im_doing=True)
        self.ctx = self.pw.firefox.launch_persistent_context(PROFILE, **opts)
        self.ctx.set_default_timeout(15000)
        self.page = self.ctx.pages[-1] if self.ctx.pages else self.ctx.new_page()
        log("browser started")

    def target(self, args):
        if args.get("ref"):
            return self.page.locator(f"aria-ref={args['ref']}")
        if args.get("selector"):
            return self.page.locator(args["selector"]).first
        raise ValueError("give ref (from the last snapshot) or selector")

    def state(self, snapshot=True):
        p = self.page
        try:
            p.wait_for_load_state("domcontentloaded", timeout=5000)
        except Exception:  # noqa: BLE001
            pass
        tabs = [f"{'*' if t == p else ' '} [{i}] {safe(t.title)} — {t.url}" for i, t in enumerate(self.ctx.pages)]
        out = f"URL: {p.url}\nTitle: {safe(p.title)}\nTabs:\n" + "\n".join(tabs)
        if snapshot:
            try:
                snap = p.locator("body").aria_snapshot(mode="ai")
            except Exception as e:  # noqa: BLE001
                snap = f"(no snapshot: {e})"
            if len(snap) > SNAPSHOT_MAX:
                snap = snap[:SNAPSHOT_MAX] + f"\n… cut at {SNAPSHOT_MAX} characters"
            out += "\n\nSnapshot (use ref=eN with the other tools):\n" + snap
        return text(out)

    # The tools. Each returns MCP content.
    def navigate(self, a):
        self.page.goto(a["url"], wait_until="domcontentloaded", timeout=45000)
        return self.state()

    def snapshot(self, a):
        return self.state()

    def click(self, a):
        t = self.target(a)
        if a.get("double"):
            t.dblclick(button=a.get("button", "left"))
        else:
            t.click(button=a.get("button", "left"))
        time.sleep(0.5)
        return self.state()

    def type(self, a):
        t = self.target(a)
        if a.get("slowly"):
            t.click()
            t.press_sequentially(a["text"], delay=60)
        else:
            t.fill(a["text"])
        if a.get("submit"):
            t.press("Enter")
            time.sleep(0.8)
        return self.state()

    def press(self, a):
        self.page.keyboard.press(a["key"])
        time.sleep(0.4)
        return self.state()

    def hover(self, a):
        self.target(a).hover()
        return self.state()

    def select(self, a):
        self.target(a).select_option(a["values"])
        return self.state()

    def scroll(self, a):
        self.page.mouse.wheel(0, int(a.get("dy", 800)))
        time.sleep(0.4)
        return self.state()

    def back(self, a):
        self.page.go_back(wait_until="domcontentloaded")
        return self.state()

    def forward(self, a):
        self.page.go_forward(wait_until="domcontentloaded")
        return self.state()

    def wait(self, a):
        if a.get("text"):
            self.page.get_by_text(a["text"]).first.wait_for(timeout=int(float(a.get("seconds", 15)) * 1000))
        else:
            time.sleep(min(float(a.get("seconds", 2)), 30))
        return self.state()

    def screenshot(self, a):
        png = self.page.screenshot(full_page=bool(a.get("full_page")), type="png")
        return [{"type": "image", "data": base64.b64encode(png).decode(), "mimeType": "image/png"}] + self.state(snapshot=False)

    def evaluate(self, a):
        v = self.page.evaluate(a["script"])
        s = json.dumps(v, ensure_ascii=False, default=str)
        return text(s if len(s) <= SNAPSHOT_MAX else s[:SNAPSHOT_MAX] + "…")

    def tabs(self, a):
        action = a.get("action", "list")
        pages = self.ctx.pages
        if action == "new":
            self.page = self.ctx.new_page()
            if a.get("url"):
                self.page.goto(a["url"], wait_until="domcontentloaded", timeout=45000)
        elif action == "select":
            self.page = pages[int(a["index"])]
            self.page.bring_to_front()
        elif action == "close":
            i = int(a.get("index", pages.index(self.page)))
            pages[i].close()
            rest = self.ctx.pages
            self.page = rest[-1] if rest else self.ctx.new_page()
        return self.state(snapshot=action != "list")


def safe(fn):
    try:
        return fn()
    except Exception:  # noqa: BLE001
        return ""


def text(s):
    return [{"type": "text", "text": s}]


TARGET = {"ref": {"type": "string", "description": "Element ref from the last snapshot, e.g. e12"},
          "selector": {"type": "string", "description": "Playwright selector, when there is no ref: css, text=..., role=button[name=\"...\"]"}}


def tool(name, desc, props=None, required=None, read=False):
    return {"name": name, "description": desc,
            "inputSchema": {"type": "object", "properties": props or {}, **({"required": required} if required else {})},
            "annotations": {"readOnlyHint": read}}


TOOLS = [
    tool("navigate", "Open a URL in the cloud browser's current tab; returns the page snapshot.", {"url": {"type": "string"}}, ["url"]),
    tool("snapshot", "The current page: URL, tabs and an accessibility snapshot with element refs.", read=True),
    tool("click", "Click an element (ref or selector).", {**TARGET, "double": {"type": "boolean"}, "button": {"type": "string", "enum": ["left", "right", "middle"]}}),
    tool("type", "Fill a field with text (ref or selector); submit presses Enter; slowly types key by key.",
         {**TARGET, "text": {"type": "string"}, "submit": {"type": "boolean"}, "slowly": {"type": "boolean"}}, ["text"]),
    tool("press", "Press a key or chord, e.g. Enter, Escape, Control+A.", {"key": {"type": "string"}}, ["key"]),
    tool("hover", "Move the mouse over an element.", TARGET),
    tool("select", "Choose options in a <select>.", {**TARGET, "values": {"type": "array", "items": {"type": "string"}}}, ["values"]),
    tool("scroll", "Scroll the page by dy pixels (negative: up).", {"dy": {"type": "number"}}),
    tool("back", "Go back in the tab's history."),
    tool("forward", "Go forward in the tab's history."),
    tool("wait", "Wait for text to appear, or a number of seconds (at most 30).", {"text": {"type": "string"}, "seconds": {"type": "number"}}),
    tool("screenshot", "A PNG of the current tab (full_page for the whole page).", {"full_page": {"type": "boolean"}}, read=True),
    tool("evaluate", "Run JavaScript in the page and return its JSON result, e.g. \"document.title\" or \"() => [...document.links].map(a => a.href)\".",
         {"script": {"type": "string"}}, ["script"]),
    tool("tabs", "List, open (url optional), select or close tabs by index.",
         {"action": {"type": "string", "enum": ["list", "new", "select", "close"]}, "index": {"type": "number"}, "url": {"type": "string"}}),
]

# ---- the worker --------------------------------------------------------------------------------

jobs = queue.Queue()


def worker():
    b = Browser()
    while True:
        name, args, box = jobs.get()
        try:
            b.ensure()
            box["result"] = {"content": getattr(b, name)(args or {})}
        except Exception as e:  # noqa: BLE001
            msg = str(e).split("\nCall log:")[0][:2000]
            box["result"] = {"content": text(f"Error: {msg}"), "isError": True}
            # A browser that closed or crashed starts again on the next call.
            try:
                b.ctx.pages  # noqa: B018
            except Exception:  # noqa: BLE001
                b.ctx = None
        box["done"].set()


def call(name, args):
    box = {"done": threading.Event()}
    jobs.put((name, args, box))
    if not box["done"].wait(180):
        return {"content": text("Error: the browser did not answer in 3 minutes"), "isError": True}
    return box["result"]


NAMES = {t["name"] for t in TOOLS}


def answer(msg):
    method, mid = msg.get("method"), msg.get("id")
    if mid is None:
        return None  # a notification
    if method == "initialize":
        version = (msg.get("params") or {}).get("protocolVersion") or "2025-06-18"
        result = {"protocolVersion": version, "capabilities": {"tools": {}},
                  "serverInfo": {"name": "camoufox", "version": "1"},
                  "instructions": "The cloud browser (Camoufox) in this sandbox; works whether or not the user's Mac is on."}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        p = msg.get("params") or {}
        if p.get("name") not in NAMES:
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": f"no tool {p.get('name')}"}}
        result = call(p["name"], p.get("arguments") or {})
    elif method == "ping":
        result = {}
    else:
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"no method {method}"}}
    return {"jsonrpc": "2.0", "id": mid, "result": result}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def reply(self, code, body=None, headers=None):
        data = json.dumps(body).encode() if body is not None else b""
        self.send_response(code)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        if body is not None:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def allowed(self):
        if self.path.split("?")[0] != "/mcp":
            self.reply(404)
            return False
        if not TOKEN or self.headers.get("Authorization") != f"Bearer {TOKEN}":
            self.reply(401, {"error": "unauthorized"})
            return False
        return True

    def do_GET(self):
        if self.allowed():
            self.reply(405, None, {"Allow": "POST"})

    def do_DELETE(self):
        if self.allowed():
            self.reply(200, None)

    def do_POST(self):
        if not self.allowed():
            return
        try:
            msg = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"null")
        except ValueError:
            self.reply(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}})
            return
        out = [a for a in (answer(m) for m in msg) if a] if isinstance(msg, list) else answer(msg if isinstance(msg, dict) else {})
        if not out:
            self.reply(202)
        else:
            self.reply(200, out, {"Mcp-Session-Id": "camoufox"})


def watch_parent():
    # Ends with the host that started it: a new host starts its own.
    parent = os.getppid()
    while os.getppid() == parent:
        time.sleep(2)
    os._exit(0)


if __name__ == "__main__":
    if not TOKEN:
        sys.exit("LIZARD_CAMOUFOX_TOKEN is not set")
    threading.Thread(target=worker, daemon=True).start()
    threading.Thread(target=watch_parent, daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    log(f"camoufox MCP on 127.0.0.1:{PORT}")
    server.serve_forever()
