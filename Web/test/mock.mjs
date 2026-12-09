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

// The owner's Lizard Studio cloud (Settings → "Use my Lizard Studio cloud"): signed in, with no
// sandbox on record yet. Lizard's API lists the Studio project and its host sandbox, whose setup
// reports the local Studio bridge's key; nothing may create a sandbox.
export function studioSeed() {
  return {
    studioCloudAuth: { accessToken: "test-token" },
    studioCloud: { mode: "cloud", size: "medium", user: { id: "u1", username: "yura-build" }, idleMinutes: 30,
      plan: { tier: "enterprise", account: "enterprise", label: "Enterprise", blocked: {}, at: Date.now() + 864e5 } },
  };
}

export function studioMock(hostPort, key) {
  return `
(() => {
  window.__botStudioCloud = true;
  const realFetch = window.fetch.bind(window);
  const calls = window.__lizardCalls = [];
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
  window.fetch = async (url, opts) => {
    const u = new URL(String(url), location.href);
    if (u.host !== "lizard.build") return realFetch(url, opts);
    const p = u.pathname, method = (opts && opts.method) || "GET";
    calls.push(method + " " + p);
    if (p === "/api/projects") return json([{ id: "p-other", name: "Lizard Bot", workspaceId: "w-bot" }, { id: "p-studio", name: "Lizard Studio", workspaceId: "w-studio", slug: "lizard-studio" }]);
    if (p === "/api/projects/p-studio/sandboxes") return json([{ id: "spare-box", status: "running" }, { id: "studio-box", status: "running" }]);
    if (p === "/api/sandboxes/spare-box") return json({ id: "spare-box", status: "running", size: "nano", metadata: {} });
    if (p === "/api/sandboxes/studio-box") return json({ id: "studio-box", status: "running", size: "medium", metadata: { lizardStudio: "host" }, exposedPorts: [{ port: 8789 }] });
    if (p === "/api/workspaces") return json([{ id: "w-studio", slug: "lizard-studio" }]);
    if (p === "/api/sandboxes/studio-box/exec") return json({ exitCode: 0, stdout: "@@HOST@@1.0.85\\n@@KEY@@${key}\\n" });
    if (p === "/api/sandboxes/studio-box/expose/8789") return json({ hostname: "studio-box-8789.local", accessToken: "t" });
    if (p === "/api/sandboxes/limits") return json({ tier: "enterprise", limits: null });
    if (p === "/api/billing/subscription") return json({ plan: "enterprise", status: "active" });
    if (p === "/api/auth/me") return json({ id: "u1", username: "yura-build" });
    if (method === "POST" && p === "/api/sandboxes") return json({ error: "this test must not create a sandbox" }, 500);
    return json({});
  };
  const RealWS = window.WebSocket;
  window.WebSocket = class extends RealWS {
    constructor(url, protocols) {
      const u = new URL(url);
      if (u.hostname === "studio-box-8789.local") url = "ws://127.0.0.1:${hostPort}" + u.pathname + u.search;
      super(url, protocols);
    }
  };
})();`;
}

export function lizardMock(hostPort) {
  return `
(() => {
  const realFetch = window.fetch.bind(window);
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
  window.fetch = async (url, opts) => {
    const u = new URL(String(url), location.href);
    if (u.host !== "lizard.build") return realFetch(url, opts);
    const p = u.pathname;
    if (p === "/api/sandboxes/test-box") return json({ id: "test-box", status: "running", exposedPorts: [{ port: 8790 }], accessToken: "t" });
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

// A stand-in for the app's bridge (Chrome only; the real app has its own).
export function nativeMock(key, { signedOut = false, local = null } = {}) {
  return `
(() => {
  const calls = [];
  window.__botOAuthPort = 47789;
  window.__botVersion = "dev";
  // Kept across reloads in the page's own storage, as the app keeps it in a file.
  const saved = (area) => { try { return JSON.parse(sessionStorage.getItem("__bot_" + area)); } catch (_) { return null; } };
  const store = { local: saved("local") || ${JSON.stringify(local || (signedOut ? {} : seed(key)))}, session: saved("session") || {} };
  window.__botNative = {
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
