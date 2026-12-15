"use strict";
// Desktop workspace shortcuts. Only an open viewer asks Lizard for
// its data. The chat list and the initial connection need no extra requests.
(function () {
  if (!document.body.classList.contains("lizard-desk")) return;
  const local = globalThis.__botNative.storage.local;
  const scope = () => {
    const st = local.studioCloud;
    return local.studioCloudAuth?.accessToken && st?.user?.id && st.workspaceId
      ? JSON.stringify([st.user.id, st.workspaceId, st.projectId, st.sandboxId]) : null;
  };
  const list = (v, key) => Array.isArray(v) ? v : Array.isArray(v?.[key]) ? v[key] : [];
  const api = (path) => globalThis.StudioCloud._test.api("GET", path, undefined, { timeoutMs: 15000 });
  let active = null;
  // A view may include a routine's prompt. Keep just the last two lists
  // in this window, and drop both on a sign-out or workspace change.
  const cached = new Map();

  // "every 1h"; a daily or weekday cron as "daily 9:00" / "weekdays 9:00"; any other cron as is.
  function when(s) {
    if (s.every) return `every ${s.every}`;
    const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|mon-fri)$/i.exec(String(s.cron || "").trim());
    if (m) return `${m[3] === "*" ? "daily" : "weekdays"} ${m[2]}:${m[1].padStart(2, "0")}`;
    return s.cron === "@daily" ? "daily" : s.cron || "";
  }
  const routineStatus = (s) => !s.enabled ? "off" : s.running ? "running" : s.lastStatus === "failed" || s.consecutiveFailures > 0 ? "failed" : s.lastRunAt ? "ok" : "waiting";
  const appStatus = (a) => (a.status === "running" || a.status === "active" || a.status === "online" ? "ok" : a.status === "paused" || a.status === "sleeping" ? "off" : a.status === "failed" || a.status === "crashed" ? "failed" : "waiting");
  const home = (slug) => slug ? "https://lizard.build/" + encodeURIComponent(slug) : "https://lizard.build";
  function link(title, url, cls) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = title;
    b.onclick = () => window.open(url, "_blank", "noopener");
    return b;
  }

  function row(item, button, workspace) {
    const routine = button.dataset.deskTool === "routines";
    const project = item.project;
    const dashboard = home(project.workspaceSlug || workspace) + "/" + encodeURIComponent(project.slug || "");
    const title = routine
      ? item.name || String(item.prompt || item.command || "Routine").replace(/\s+/g, " ").slice(0, 60)
      : item.name || project.name || "App";
    const sub = routine ? when(item) : item.domain || project.name;
    const url = !routine && item.domain ? `https://${item.domain}` : dashboard;
    const b = link("", url, "phone-search-row desk-list-item");
    const tile = document.createElement("span");
    tile.className = "phone-search-tile";
    tile.appendChild(button.querySelector("svg").cloneNode(true));
    const text = document.createElement("span");
    text.className = "phone-search-text";
    for (const [label, value] of [["title", title], ["sub", sub]]) {
      const el = document.createElement("span");
      el.className = "phone-search-" + label;
      el.textContent = value || "";
      text.appendChild(el);
    }
    b.title = routine
      ? [item.prompt || item.command || title, sub, item.timezone, item.lastStatus].filter(Boolean).join("\n")
      : [item.domain || title, item.status].filter(Boolean).join(" · ");
    const status = routine ? routineStatus(item) : appStatus(item);
    const dot = document.createElement("span");
    dot.className = "desk-list-dot";
    dot.dataset.status = status;
    dot.title = status;
    b.append(tile, text, dot);
    const entry = document.createElement("div");
    entry.className = "phone-viewer-entry";
    entry.appendChild(b);
    return entry;
  }

  function note(body, text, retry = false) {
    const message = document.createElement("div");
    message.className = "desk-list-note";
    message.setAttribute("role", "status");
    message.textContent = text;
    if (retry) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Retry";
      button.onclick = () => load();
      message.appendChild(button);
    }
    body.appendChild(message);
  }

  async function load(quiet = false) {
    const page = active;
    if (!page || page.loading) return;
    const { body, actions, button, owner, signal } = page;
    const section = button.dataset.deskTool;
    const routine = section === "routines";
    const current = () => !signal.aborted && owner === scope();
    page.loading = true;
    if (!quiet) { body.replaceChildren(); note(body, "Loading…"); }
    try {
      await globalThis.StudioCloud.ready;
      if (!current()) return;
      const st = local.studioCloud;
      if (!owner) throw new Error("No workspace");
      const projects = list(await globalThis.__botProjects?.() || await api("/api/projects"), "projects")
        .filter((p) => (p.workspaceId || p.workspace_id) === st.workspaceId);
      if (!current()) return;
      const results = await Promise.allSettled(projects.map(async (project) => {
        const encoded = encodeURIComponent(project.id);
        const path = routine ? `/api/sandbox-schedules?projectId=${encoded}` : `/api/projects/${encoded}/services`;
        return list(await api(path), routine ? "schedules" : "apps").map((item) => ({ ...item, project }));
      }));
      if (!current()) return;
      const entries = results.flatMap((result) => result.value || []);
      entries.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
      if (results.every(r => r.status === "fulfilled")) cached.set(section, { owner, entries, at: Date.now() });
      if (quiet && !entries.length && results.some(r => r.status === "rejected")) {
        body.querySelector(".desk-list-note")?.remove();
        note(body, `Couldn’t load all ${section}.`, true);
        return;
      }
      const previous = body.scrollTop;
      body.replaceChildren(...entries.map((item) => row(item, button, st.workspaceSlug)));
      if (results.some((r) => r.status === "rejected")) {
        note(body, `Couldn’t load ${entries.length ? "all " : ""}${section}.`, true);
      } else if (!entries.length) note(body, `No ${section} yet.`);
      if (st.workspaceSlug) actions.replaceChildren(link("Open workspace", home(st.workspaceSlug), "desk-list-more"));
      body.scrollTop = previous;
    } catch (_) {
      if (current()) { body.querySelector(".desk-list-note")?.remove(); note(body, `Couldn’t load ${section}.`, true); }
    } finally {
      page.loading = false;
    }
  }

  function open(button) {
    if (button.dataset.deskTool === "files") {
      globalThis.__botSearch.view("/workspace", true, "");
      return;
    }
    const page = globalThis.__botSearch.viewList(button.textContent.trim());
    active = { ...page, button, owner: scope() };
    page.signal.addEventListener("abort", () => { active = null; }, { once: true });
    const section = button.dataset.deskTool, previous = cached.get(section);
    if (active.owner && previous?.owner === active.owner && Date.now() - previous.at < 120000) {
      page.body.replaceChildren(...previous.entries.map(item => row(item, button, local.studioCloud.workspaceSlug)));
      if (!previous.entries.length) note(page.body, `No ${section} yet.`);
      load(true);
    } else load();
  }

  function mount(pending) {
    const nav = document.querySelector(".desk-nav");
    if (!nav) return;
    for (const button of document.querySelectorAll("#first-side [data-desk-tool], #first-side #first-new")) {
      button.removeAttribute("aria-busy");
      button.disabled = false;
      button.className = "desk-nav-item";
      button.removeAttribute("aria-current");
      button.onclick = button.id === "first-new"
        ? () => document.getElementById("new-chat-btn")?.click()
        : () => open(button);
      nav.appendChild(button);
    }
    if (pending && nav.contains(pending)) open(pending);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || (!changes.studioCloud && !changes.studioCloudAuth)) return;
    for (const [section, value] of cached) if (value.owner !== scope()) cached.delete(section);
    if (active && scope() !== active.owner) active.close();
  });
  setInterval(() => { if (!document.hidden) load(true); }, 120000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(true); });
  window.__botDeskLists = { mount };
})();
