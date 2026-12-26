"use strict";
// The sandbox another Lizard Crew app made (the Mac app or the web app): Lizard Studio's cloud.js
// finds the workspace and project by name but not their sandbox, and a second sandbox can't take
// the volume the first one holds. Before cloud.js makes one, this looks for the sandbox that has
// that volume in a "Lizard Crew" project of the account and starts the page again with it. Loaded
// after cloud.js; app.js (the web app) and the Mac app's panel.html use it.
(function () {
  // Not "crashed": cloud.js gives up on a sandbox that will not resume, and must not get it back.
  const ALIVE = ["running", "resuming", "pausing", "paused"];
  const list = (v, k) => (Array.isArray(v) ? v : v?.[k] || []);
  const VOLUME = globalThis.__STUDIO_CLOUD__?.volume || "bot-data";
  // Our workspace, or the project in it. The app was called Lizard Bot until 2026-12-27, and the
  // accounts from before keep that name: missing it here would make them a new, empty computer.
  const ours = (x) => x.name === "Lizard Crew" || x.name === "Lizard Bot";
  // The account's one "Lizard Crew" workspace. Every app (the Mac app, each browser, each phone)
  // must land in the same one, or each gets its own volume and its own chats. The API gives no
  // ownerId, so cloud.js's "named Lizard Crew and mine" never matched and it made a new workspace
  // whenever an app started without one saved (build.sh points it at home() instead).
  // home(): the one pick() chose on this page, else the oldest owned (cloud.js, synchronous).
  const owned = (workspaces) => workspaces.filter((w) => ours(w) && (!w.role || w.role === "owner"))
    .sort((a, b) => Number(a.createdAt) - Number(b.createdAt) || String(a.id).localeCompare(String(b.id)));
  function home(workspaces) {
    const all = owned(workspaces);
    return all.find((w) => w.id === globalThis.__botHomeId) || all[0] || null;
  }
  // pick(): the one whose "Lizard Crew" project holds the chats' volume (the biggest in use when
  // there are more), else the oldest. Returns { w, p } and remembers it for home().
  async function pick(call, workspaces, projectsRequest) {
    const all = owned(workspaces || list(await call("GET", "/api/workspaces"), "workspaces"));
    if (!all.length) return null;
    const projects = list(await (projectsRequest || call("GET", "/api/projects")), "projects").filter(ours);
    // Compare all candidates only after every volume request succeeded.
    // Promise.all preserves the workspace order for equal scores.
    const ranked = await Promise.all(all.map(async (w) => {
      const p = projects.find((p) => (p.workspaceId || p.workspace_id) === w.id);
      // A failed lookup is not an empty volume. A partial ranking could
      // switch the active account to a workspace without its chats.
      const vols = p && all.length > 1 ? list(await call("GET", `/api/projects/${p.id}/volumes`), "volumes") : undefined;
      const v = vols?.find((v) => v.name === VOLUME);
      const score = v ? 1 + Number(v.lastUsedBytes || v.usedBytes || 0) : 0;
      return { w, p, vols, score };
    }));
    const best = ranked.reduce((a, b) => b.score > a.score ? b : a);
    if (best) {
      globalThis.__botHomeId = best.w.id;
      best.projects = projects.filter((p) => (p.workspaceId || p.workspace_id) === best.w.id);
    }
    return best;
  }
  // find(): the sandbox that has the chats' volume. Never another one of the project: routines and
  // agents make theirs there too, and those have no chats, no host and work of their own.
  async function find(call, chosen) {
    const { w, p: first, vols, projects = [] } = chosen || await pick(call) || {};
    const found = [];
    for (const p of projects) {
      const [boxes, volumes] = await Promise.all([call("GET", `/api/projects/${p.id}/sandboxes`),
        p.id === first?.id && vols || call("GET", `/api/projects/${p.id}/volumes`)]);
      const holds = list(volumes, "volumes").filter((v) => v.name === VOLUME).map((v) => v.attachedTo || v.attachedSandboxId);
      for (const sb of list(boxes, "sandboxes")) if (ALIVE.includes(sb.status) && holds.includes(sb.id)) found.push({ sb, p, w });
    }
    found.sort((a, b) => (b.sb.status === "running") - (a.sb.status === "running") || String(b.sb.createdAt).localeCompare(String(a.sb.createdAt)));
    return found[0] || null;
  }
  // An app that saved another workspace (made before home() existed) moves to the home one, with
  // its sandbox when it runs, else cloud.js makes one there. Returns the new studioCloud or null.
  async function pin(call, state, onOwned) {
    // Both lists are account-wide. Only a choice between workspaces
    // needs the second result, and must still see any error it returned.
    const workspacesRequest = call("GET", "/api/workspaces");
    const projects = call("GET", "/api/projects");
    projects.catch(() => {});
    const workspaces = list(await workspacesRequest, "workspaces");
    const candidates = owned(workspaces);
    if (candidates.some(w => w.id === state?.workspaceId)) onOwned?.();
    if (!candidates.length || (candidates.length === 1 && candidates[0].id === state?.workspaceId)) return null;
    const h = await pick(call, workspaces, projects);
    if (!h || !state?.workspaceId || h.w.id === state.workspaceId) return null;
    const found = await find(call, h);
    const project = found?.p || h.p;
    return { ...state, workspaceId: h.w.id, workspaceSlug: h.w.slug, workspaceName: h.w.name, projectId: project?.id, projectSlug: project?.slug, projectName: project?.name,
      volumeId: undefined, sandboxId: found?.sb.id, size: found?.sb.size || state.size,
      bridgeKey: undefined, host: undefined, hostVersion: undefined, error: undefined };
  }
  // Saves the pick as cloud.js's sandbox; the caller starts the page again.
  async function adopt(pick) {
    const state = (await new Promise((r) => chrome.storage.local.get("studioCloud", r)))?.studioCloud || {};
    await new Promise((r) => chrome.storage.local.set({ studioCloud: { ...state, mode: "cloud",
      workspaceId: pick.w?.id, workspaceSlug: pick.w?.slug, workspaceName: pick.w?.name, projectId: pick.p.id, projectSlug: pick.p.slug, projectName: pick.p.name,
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
  globalThis.__botSandbox = { ours, home, pick, find, pin, adopt, guard };
})();
