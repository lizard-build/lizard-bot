"use strict";
// On a computer (lizard-desk), above "New chat": what Claude made in the Lizard Bot workspace.
//   Routines  the schedules of its sandboxes (lizard sandbox create --every/--cron/--daily-at
//             --prompt, in the Lizard Bot project): name or prompt, when it runs, how it last did.
//   Apps      the apps of every project in the workspace (one project per app): a click opens it.
// Read from Lizard (GET /api/sandbox-schedules?projectId=, /api/projects/:id/services) when the
// page starts, every 2 minutes, and when the window comes back. Hidden while both are empty.
(function () {
  if (!document.body.classList.contains("lizard-desk")) return;
  const MAX = 5;
  const CLOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
  const APP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="M3.5 9h17"/><circle cx="6.6" cy="6.8" r=".4" fill="currentColor"/><circle cx="8.8" cy="6.8" r=".4" fill="currentColor"/></svg>';
  let data = { routines: [], apps: [] }, loading = false;

  const api = (...a) => globalThis.StudioCloud?._test?.api(...a);
  const state = () => globalThis.StudioCloud?._test?.state || {};
  const list = (v, k) => (Array.isArray(v) ? v : v?.[k] || []);

  async function load() {
    const st = state();
    if (loading || !st.workspaceId || !globalThis.StudioCloud) return;
    loading = true;
    try {
      const projects = list(await api("GET", "/api/projects"), "projects").filter((p) => (p.workspaceId || p.workspace_id) === st.workspaceId);
      const routines = [], apps = [];
      await Promise.all(projects.map(async (p) => {
        const [sched, svc] = await Promise.all([
          api("GET", `/api/sandbox-schedules?projectId=${encodeURIComponent(p.id)}`).catch(() => null),
          api("GET", `/api/projects/${encodeURIComponent(p.id)}/services`).catch(() => null),
        ]);
        for (const s of list(sched, "schedules")) routines.push({ ...s, project: p });
        for (const a of list(svc, "apps")) apps.push({ ...a, project: p });
      }));
      routines.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      apps.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
      data = { routines, apps, ws: st.workspaceSlug };
      render();
    } catch (e) {
      console.warn("[Lizard Bot] routines and apps", e);
    } finally {
      loading = false;
    }
  }

  // "every 1h"; a daily or weekday cron as "daily 9:00" / "weekdays 9:00"; any other cron as is.
  function when(s) {
    if (s.every) return `every ${s.every}`;
    const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|mon-fri)$/i.exec(String(s.cron || "").trim());
    if (m) return `${m[3] === "*" ? "daily" : "weekdays"} ${m[2]}:${m[1].padStart(2, "0")}`;
    return s.cron === "@daily" ? "daily" : s.cron || "";
  }
  const routineStatus = (s) => !s.enabled ? "off" : s.running ? "running" : s.lastStatus === "failed" || s.consecutiveFailures > 0 ? "failed" : s.lastRunAt ? "ok" : "waiting";
  const appStatus = (a) => (a.status === "running" || a.status === "active" || a.status === "online" ? "ok" : a.status === "paused" || a.status === "sleeping" ? "off" : a.status === "failed" || a.status === "crashed" ? "failed" : "waiting");
  const dash = (p) => `https://lizard.build/${p.workspaceSlug || data.ws || ""}/${p.slug || ""}`;
  const open = (url) => window.open(url, "_blank", "noopener");

  function row(icon, title, sub, status, url, tip) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "desk-nav-item desk-list-item";
    b.title = tip || title;
    b.innerHTML = icon + '<span class="desk-list-title"></span><span class="desk-list-sub"></span><span class="desk-list-dot"></span>';
    b.querySelector(".desk-list-title").textContent = title;
    b.querySelector(".desk-list-sub").textContent = sub;
    b.querySelector(".desk-list-dot").dataset.status = status;
    b.addEventListener("click", () => open(url));
    return b;
  }

  function group(label, items, more) {
    const g = document.createElement("div");
    g.className = "desk-list";
    const h = document.createElement("div");
    h.className = "desk-list-label";
    h.textContent = label;
    g.appendChild(h);
    for (const it of items.slice(0, MAX)) g.appendChild(it);
    if (items.length > MAX) {
      const m = document.createElement("button");
      m.type = "button";
      m.className = "desk-list-more";
      m.textContent = `All ${items.length} in Lizard`;
      m.addEventListener("click", () => open(more));
      g.appendChild(m);
    }
    return g;
  }

  function render() {
    const nav = document.querySelector(".desk-nav");
    if (!nav) return;
    nav.querySelector(".desk-lists")?.remove();
    if (!data.routines.length && !data.apps.length) return;
    const box = document.createElement("div");
    box.className = "desk-lists";
    const home = `https://lizard.build/${data.ws || ""}`;
    if (data.routines.length) {
      box.appendChild(group("Routines", data.routines.map((s) => row(CLOCK,
        s.name || String(s.prompt || s.command || "Routine").replace(/\s+/g, " ").slice(0, 60), when(s), routineStatus(s), dash(s.project),
        [s.prompt || s.command, when(s) + (s.timezone && s.cron ? ` (${s.timezone})` : ""), s.lastRunAt ? `last run ${new Date(s.lastRunAt).toLocaleString()}: ${s.lastStatus || ""}` : "not run yet"].filter(Boolean).join("\n"))), home));
    }
    if (data.apps.length) {
      box.appendChild(group("Apps", data.apps.map((a) => row(APP, a.name, a.project?.name && a.project.name !== a.name ? a.project.name : "", appStatus(a),
        a.domain ? `https://${a.domain}` : dash(a.project), [a.domain, a.status].filter(Boolean).join(" · "))), home));
    }
    nav.prepend(box);
  }

  // The nav comes once chat.js built the list (phone.js's deskNav): draw into it then.
  new MutationObserver(() => { const nav = document.querySelector(".desk-nav"); if (nav && !nav.querySelector(".desk-lists") && (data.routines.length || data.apps.length)) render(); })
    .observe(document.body, { childList: true, subtree: true });
  // After cloud.js has its state (the workspace), then on a timer and when the window is back.
  const start = () => { load(); setInterval(load, 120000); };
  let tries = 0;
  const wait = setInterval(() => { if (state().workspaceId || ++tries > 60) { clearInterval(wait); start(); } }, 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  window.__botDeskLists = { load, get data() { return data; } };
})();
