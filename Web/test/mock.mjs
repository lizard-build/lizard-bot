// What the panel tests put in the page before Lizard Bot's scripts: Lizard's API answered in the
// page, and the sandbox's address pointed at a local lizard-bot-host. The panel then believes it
// is signed in and its sandbox runs. Used by run.mjs (Chrome) and in-app.mjs (the real app).

export function seed(key) {
  return {
    studioCloudAuth: { accessToken: "test-token" },
    studioCloud: { mode: "cloud", size: "medium", user: { id: "u1", username: "yura-build" }, workspaceId: "w1", workspaceSlug: "lizard-bot",
      projectId: "p1", projectSlug: "lizard-bot", sandboxId: "test-box", bridgeKey: key, host: { hostname: "test-box-8790.local", token: "t" },
      hostVersion: "dev", idleMinutes: 30, plan: { tier: "enterprise", account: "enterprise", label: "Enterprise", blocked: {}, at: Date.now() + 864e5 } },
  };
}

export function lizardMock(hostPort) {
  return `
(() => {
  const realFetch = window.fetch.bind(window);
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
  // Every call to Lizard, for the tests to check (method and path).
  const calls = window.__lizardCalls = [];
  let proxy = null;
  window.fetch = async (url, opts) => {
    const u = new URL(String(url), location.href);
    if (u.host !== "lizard.build") return realFetch(url, opts);
    const p = u.pathname, method = (opts?.method || "GET").toUpperCase();
    calls.push(method + " " + p);
    if (p === "/api/sandboxes/test-box/proxy") {
      if (method === "PUT") {
        const v = JSON.parse(opts.body).proxy;
        if (!v.includes("://") || !/:[0-9]+$/.test(v)) return json({ code: "INVALID_PROXY", error: "proxy URL needs a port" }, 400);
        proxy = v.replace(/:[^:@/]*@/, "@");
      } else proxy = null;
      return json({ id: "test-box", proxy });
    }
    // The Lizard Bot workspace: one project with a routine, and an app's project.
    if (p === "/api/projects") return json([
      { id: "p1", slug: "lizard-bot", name: "Lizard Bot", workspaceId: "w1", workspaceSlug: "lizard-bot" },
      { id: "p2", slug: "todo-app", name: "todo-app", workspaceId: "w1", workspaceSlug: "lizard-bot" },
      { id: "p9", slug: "other", name: "other", workspaceId: "w9", workspaceSlug: "elsewhere" }]);
    if (p === "/api/sandbox-schedules") return json({ schedules: u.searchParams.get("projectId") === "p1" ? [
      { id: "s1", name: "Morning digest", every: null, cron: "0 9 * * *", timezone: "Europe/Istanbul", prompt: "Summarize my inbox", enabled: true, lastRunAt: "2026-12-11T06:00:00Z", lastStatus: "succeeded", createdAt: "2026-12-10T00:00:00Z" }] : [] });
    if (p.startsWith("/api/projects/p") && p.endsWith("/services")) return json({ addons: [], apps: p.includes("p2") ? [{ id: "a1", name: "todo-app", domain: "todo-app-x1.onlizard.com", status: "running" }] : p.includes("p9") ? [{ id: "a9", name: "not-mine", domain: "x.onlizard.com", status: "running" }] : [] });
    // run.mjs move: a sandbox from an older image (window.__mockTemplate), which moves once.
    if (p === "/api/sandbox-templates") return json(["base", "claude", "desktop-camoufox"]);
    if (p === "/api/sandboxes/test-box" && method === "DELETE") { sessionStorage.setItem("__moved", "1"); return json({ ok: true }); }
    if (p === "/api/sandboxes/test-box") return json({ id: "test-box", status: "running", exposedPorts: [{ port: 8790 }], accessToken: "t",
      template: sessionStorage.getItem("__moved") ? "desktop-camoufox" : window.__mockTemplate || "desktop-camoufox", proxy });
    if (p === "/api/sandboxes/limits") return json({ tier: "enterprise", limits: null });
    if (p === "/api/billing/subscription") return json({ plan: "enterprise", status: "active" });
    if (p === "/api/auth/me") return json({ id: "u1", username: "yura-build" });
    return json({});
  };
  const RealWS = window.WebSocket;
  window.WebSocket = class extends RealWS {
    constructor(url, protocols) {
      const u = new URL(url);
      if (u.hostname === "test-box-8790.local") url = "ws://127.0.0.1:${hostPort}" + u.pathname + u.search;
      super(url, protocols);
    }
  };
})();`;
}

// A stand-in for the Mac app's bridge, window.__botMac (Chrome only; the real app has its own,
// Sources/LizardBot/Web/WebPanel.swift). calls lists every op the page sent.
export function nativeMock(key, { signedOut = false } = {}) {
  return `
(() => {
  const calls = [];
  // Kept across reloads in the page's own storage, as the app keeps it in a file.
  const saved = (area) => { try { return JSON.parse(sessionStorage.getItem("__bot_" + area)); } catch (_) { return null; } };
  const store = { local: saved("local") || ${JSON.stringify(signedOut ? {} : seed(key))}, session: saved("session") || {} };
  window.__botMac = {
    version: "dev",
    oauthPort: 47789,
    storage: JSON.parse(JSON.stringify(store)),
    calls,
    async call(op, payload) {
      calls.push([op, payload]);
      if (op === "storageSet") {
        const data = store[payload.area] || (store[payload.area] = {});
        for (const k of payload.removed || []) delete data[k];
        for (const [k, v] of Object.entries(payload.values || {})) if (v !== null && !(payload.removed || []).includes(k)) data[k] = v;
        sessionStorage.setItem("__bot_" + payload.area, JSON.stringify(data));
        return true;
      }
      if (op === "browserOp") return { ok: true, data: { echo: payload.op } };
      if (op === "chromeTabs") return [];
      return {};
    },
  };
})();`;
}
