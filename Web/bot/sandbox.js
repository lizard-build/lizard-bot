"use strict";
// The sandbox another Lizard Bot app made (the Mac app or the web app): Lizard Studio's cloud.js
// finds the workspace and project by name but not their sandbox, and a second sandbox can't take
// the volume the first one holds. Before cloud.js makes one, this looks for a sandbox in any
// "Lizard Bot" project of the account (running first, then the newest) and starts the page again
// with it. Loaded after cloud.js; app.js (the web app) and the Mac app's panel.html use it.
(function () {
  // Not "crashed": cloud.js gives up on a sandbox that will not resume, and must not get it back.
  const ALIVE = ["running", "resuming", "pausing", "paused"];
  async function find(call) {
    const list = (v, k) => (Array.isArray(v) ? v : v?.[k] || []);
    const workspaces = list(await call("GET", "/api/workspaces"), "workspaces").filter((w) => w.name === "Lizard Bot");
    const projects = list(await call("GET", "/api/projects"), "projects")
      .filter((p) => p.name === "Lizard Bot" && workspaces.some((w) => w.id === (p.workspaceId || p.workspace_id)));
    const found = [];
    for (const p of projects) {
      const boxes = list(await call("GET", `/api/projects/${p.id}/sandboxes`).catch(() => []), "sandboxes");
      for (const sb of boxes) if (ALIVE.includes(sb.status)) found.push({ sb, p, w: workspaces.find((w) => w.id === (p.workspaceId || p.workspace_id)) });
    }
    found.sort((a, b) => (b.sb.status === "running") - (a.sb.status === "running") || String(b.sb.createdAt).localeCompare(String(a.sb.createdAt)));
    return found[0] || null;
  }
  // Saves the pick as cloud.js's sandbox; the caller starts the page again.
  async function adopt(pick) {
    const state = (await new Promise((r) => chrome.storage.local.get("studioCloud", r)))?.studioCloud || {};
    await new Promise((r) => chrome.storage.local.set({ studioCloud: { ...state, mode: "cloud",
      workspaceId: pick.w?.id, workspaceSlug: pick.w?.slug, projectId: pick.p.id, projectSlug: pick.p.slug,
      sandboxId: pick.sb.id, size: pick.sb.size || state.size || "medium", bridgeKey: undefined, host: undefined, error: undefined } }, r));
  }
  // cloud.js asks for an image only when it is about to make a sandbox: take one that exists.
  // restart(): how this page starts again once the pick is saved.
  function guard(restart) {
    const cloud = globalThis.__STUDIO_CLOUD__;
    const image = cloud.image;
    cloud.image = async (api) => {
      const pick = await find(api).catch(() => null);
      if (pick) { await adopt(pick); await restart(); return new Promise(() => {}); }
      return image(api);
    };
  }
  globalThis.__botSandbox = { find, adopt, guard };
})();
