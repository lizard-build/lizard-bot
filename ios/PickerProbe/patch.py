import sys,re
root=sys.argv[1]
s=open(root+'/Web/test/pwa.mjs').read()
def rep(a,b):
    global s
    assert s.count(a)==1,(a,s.count(a)); s=s.replace(a,b)
def first(a,b):
    global s
    assert a in s,a; s=s.replace(a,b,1)
# the site: with the page's script in the page, and two queues (page code, touches)
rep('''  const u = new URL(req.url, "http://x");
''','''  const u = new URL(req.url, "http://x");
  if (u.pathname.startsWith("/__")) return simServe(u, req, res);
  await simReady;
''')
rep('''    ...(extname(file) === ".html" ? { "Content-Security-Policy": CSP } : {}) });
  res.end(readFileSync(file));''','''  });
  if (u.pathname.endsWith("/panel.html")) { res.end(readFileSync(file, "utf8").replace(/<head[^>]*>/, (h) => h + "<script>" + (pageScript + bridgeScript).replace(/<\\/script/g, "<\\\\/script") + "</script>")); return; }
  res.end(readFileSync(file));''')
first('const server = createServer(async (req, res) => {','''const queues = { eval: [], act: [] }, takers = { eval: null, act: null }, asked = new Map();
let simSeq = 0, simStart; const simReady = new Promise((r) => { simStart = r; });
function simPush(kind, msg) { const id = ++simSeq; return new Promise((res, rej) => { asked.set(id, { res, rej, kind, msg: { ...msg, id } }); queues[kind].push(id); simGo(kind); }); }
function simGo(kind) { const t = takers[kind]; if (!t || !queues[kind].length) return; takers[kind] = null; clearTimeout(t.timer); const id = queues[kind].shift(); t.res.end(JSON.stringify(asked.get(id).msg)); }
async function simServe(u, req, res) {
  const [, kind, what] = u.pathname.slice(3).match(/^((?:eval|act))\\/(\\w+)$/) || [];
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  if (what === "next") { takers[kind]?.res.end("{}"); clearTimeout(takers[kind]?.timer); takers[kind] = { res, timer: setTimeout(() => { if (takers[kind]?.res === res) { takers[kind] = null; res.end("{}"); } }, 20000) }; simGo(kind); return; }
  let body = ""; for await (const c of req) body += c;
  if (!body) { console.log("empty", req.method, req.url, JSON.stringify(req.headers).slice(0, 300)); res.end("{}"); return; }
  const m = JSON.parse(body), w = asked.get(m.id); asked.delete(m.id); res.end("{}");
  if (w) m.error ? w.rej(new Error(m.error)) : w.res(m.value ?? m);
}
const bridgeScript = `
;(() => { const realFetch = window.__realFetch;
  if (window.__botIOS && !Object.keys(window.__botIOS.storage.local).length) Object.assign(window.__botIOS.storage.local, JSON.parse(JSON.stringify(window.__botTestSeed))); if (window.__botIOS && window.__botTestSeed) window.webkit.messageHandlers.bot.postMessage({ op: "storageSet", payload: { area: "local", values: window.__botTestSeed, removed: [] } });
  window.__errors = []; addEventListener("error", (e) => window.__errors.push(e.message)); addEventListener("unhandledrejection", (e) => window.__errors.push(String(e.reason)));
  (async () => { for (;;) { try {
    const m = await (await realFetch("/__eval/next")).json(); if (!m.id) continue;
    let out; try { out = { id: m.id, value: await (0, eval)(m.code) }; if (out.value === undefined) out.value = null; } catch (e) { out = { id: m.id, error: String(e && e.message || e) }; }
    realFetch("/__eval/done", { method: "POST", body: JSON.stringify(out) });
  } catch (e) { await new Promise((r) => setTimeout(r, 300)); } } })();
})();`;
const server = createServer(async (req, res) => {''')
rep('const realFetch = window.fetch.bind(window);','const realFetch = window.__realFetch = window.fetch.bind(window);')
# no Chrome: the page is in the app
i=s.index("// ---- Chrome, as an iPhone"); j=s.index("const sleep = (ms) =>",i)
s=s[:i]+'''const log = [], DESK = false, W = 402, H = 874;
simStart();
const UDID = flag("--udid");
const cdp = async () => ({});
const target = { id: "none" };
'''+s[j:]
i=s.index("const evaluate = async (expression)"); j=s.index("let shot = 0;",i)
s=s[:i]+'''const evaluate = (code) => Promise.race([simPush("eval", { code }).then((v) => (v && typeof v === "object" && "id" in v && "value" in v ? v.value : v)), new Promise((_, rej) => setTimeout(() => rej(new Error("no answer from the page: " + code.slice(0, 80))), 15000))]);
const act = (a) => Promise.race([simPush("act", a), new Promise((_, rej) => setTimeout(() => rej(new Error("no answer from the driver: " + a.op)), 150000))]);
'''+s[j:]
i=s.index("const screenshot = async (name)"); j=s.index("const waitFor = async",i)
s=s[:i]+'''const screenshot = async (name) => {
  const file = join(OUT, `${String(++shot).padStart(2, "0")}-${name}.png`);
  spawnSync("xcrun", ["simctl", "io", UDID, "screenshot", file]);
  return file;
};
'''+s[j:]
s=s.replace("m.error ? w.rej(new Error(m.error)) : w.res(m.value ?? m);",'m.error ? w.rej(new Error(m.error)) : w.res("value" in m ? m.value : m);')
rep("const scenarios = {","const scenarios = {\n"+open(sys.argv[2]).read())
i=s.index("  writeFileSync(join(OUT, \"dom.html\")"); 
s=s.replace("  await fetch(`http://127.0.0.1:${CHROME}/json/close/${target.id}`).catch(() => {});\n  host.kill();","  await act({ op: \"quit\" }).catch(() => {});\n  host.kill();")
if "bots" in sys.argv[2:]: s=s.replace('scenario === "bots" ? join','["bots","sim"].includes(scenario) ? join') # patch.py <root> bots: the stand-in agents of the bots
s=s.replace('const signedIn = !["signin"','const signedIn = !["never"')
open(root+'/Web/test/sim.mjs','w').write(s)
# the app: a UI test target that makes the touches; local http allowed
p=root+'/ios/project.yml'; y=open(p).read()
if 'UIDriver' not in y:
    y=y.replace("        LSRequiresIPhoneOS: true\n","        LSRequiresIPhoneOS: true\n        NSAppTransportSecurity: { NSAllowsArbitraryLoads: true }\n",1)
    y=y.replace("schemes:\n","""  UIDriver:
    type: bundle.ui-testing
    platform: iOS
    sources: [UIDriver]
    dependencies:
      - target: LizardBot
    settings:
      base:
        PRODUCT_BUNDLE_IDENTIFIER: build.lizard.bot.uidriver
        TEST_TARGET_NAME: LizardBot
    info:
      path: UIDriver/Info.plist
      properties:
        NSAppTransportSecurity: { NSAllowsArbitraryLoads: true }
schemes:
  UIDriver:
    build:
      targets: { LizardBot: all, UIDriver: [test] }
    test:
      targets: [UIDriver]
""",1)
    open(p,'w').write(y)
