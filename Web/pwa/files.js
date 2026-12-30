// Loaded only when the viewer opens a file or folder. build.sh puts the
// sandbox program from files.py in fileProgram at the start of this module.
const ROOT = "/workspace";
const svg = (paths) => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
const icons = {
  more: svg('<g fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></g>'),
  download: svg('<path d="M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>'),
  delete: svg('<path d="M3 6h18M9 6V3h6v3M5 6l1 13a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-13M10 10v7m4-7v7"/>'),
  list: svg('<path d="M8 5h13M8 12h13M8 19h13M3 5h.5M3 12h.5M3 19h.5"/>'),
  grid: svg('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'),
  search: svg('<circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>'),
  folder: svg('<g stroke="none"><path fill="#2088d9" d="M1 5a2 2 0 0 1 2-2h5q1 0 2 1l1.4 1.5H21a2 2 0 0 1 2 2V18H1z"/><rect x="2" y="7" width="20" height="11" fill="#caf2ff" rx="1"/><rect x="1" y="8" width="22" height="13" rx="2.5" fill="#5fc3ff"/><path d="M1 11h22v7.5a2.5 2.5 0 0 1-2.5 2.5h-17A2.5 2.5 0 0 1 1 18.5z" fill="#42adf7"/></g>'),
  image: svg('<rect x="2" y="3" width="20" height="18" rx="3" stroke="#d6e2eb" fill="#65b8ed"/><circle cx="8" cy="9" r="2.2" fill="#ffdf7c" stroke="none"/><path d="m3 17 4-4 3 3 6-7 5 6v4H3z" stroke="none" fill="#3b937d"/>'),
  video: svg('<rect x="1.5" y="4" width="21" height="16" rx="3" fill="#6567cb" stroke="#b7bcff"/><path fill="white" stroke="none" d="m9 8 7 4-7 4z"/>'),
  audio: svg('<circle cx="12" cy="12" r="10" stroke="none" fill="#ef5a81"/><path d="M10 15V8l6-1v7" stroke="white"/><path d="M9 15H8m7-1h-1" stroke="white" stroke-width="3"/>'),
};
// The Files page has one plain folder and one plain sheet.
const plain = {
  folder: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  file: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>'),
};
const paper = (detail) => svg('<path fill="#e4e8ec" stroke="none" d="M5 1h9l6 6v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2Z"/><path d="M14 1v6h6" fill="#9ea8b6" stroke="none"/>' + detail);
icons.file = paper('<path stroke="#929ead" stroke-width="1.4" d="M7 11h9m-9 3h9m-9 3h6"/>');
icons.code = paper('<path stroke="#4886d0" d="m9 10-4 4 4 4m5-8 4 4-4 4"/>');
icons.pdf = paper('<rect x="1" y="10" width="21" height="10" rx="2" fill="#ec4850" stroke="none"/><text x="11.5" y="17.6" font-family="sans-serif" font-size="8" font-weight="700" fill="white" stroke="none" text-anchor="middle">PDF</text>');
icons.archive = paper('<path stroke="#947448" stroke-width="4" stroke-dasharray="1 3" d="M10 2v11"/><rect x="8" y="13" width="4" height="5" rx="1" stroke="#ad8857"/>');
const types = new Map();
for (const [ext, kind, icon] of [
  ["jpg jpeg", "JPEG image", "image"], ["png", "PNG image", "image"], ["webp", "WebP image", "image"],
  ["svg gif bmp heic tiff avif ico", "Image", "image"], ["pdf", "PDF document", "pdf"], ["zip", "ZIP archive", "archive"],
  ["tar gz tgz rar bz2 7z xz", "Archive", "archive"], ["mp4 m4v mov webm mkv", "Movie", "video"],
  ["mp3 m4a aac wav flac ogg", "Audio", "audio"], ["md markdown", "Markdown", "file"], ["txt log", "Text", "file"],
  ["js jsx ts tsx html css py rs go sh swift json yaml yml", "Source code", "code"], ["csv xlsx xls", "Spreadsheet", "file"],
]) for (const key of ext.split(" ")) types.set(key, [kind, icon]);
const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const dayYear = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
// Today, 13:20 · Yesterday, 18:41 · Dec 26, 16:05 · Mar 4, 2025
function when(at) {
  const date = new Date(at), midnight = new Date().setHours(0, 0, 0, 0);
  if (date.getFullYear() !== new Date().getFullYear()) return dayYear.format(date);
  const name = at >= midnight + 86400000 ? day.format(date) : at >= midnight ? "Today" : at >= new Date(midnight - 1).setHours(0, 0, 0, 0) ? "Yesterday" : day.format(date);
  return name + ", " + clock.format(date);
}
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
function sizeLabel(n) {
  if (n < 1000) return n + (n === 1 ? " byte" : " bytes");
  const i = Math.min(4, Math.floor(Math.log10(n) / 3));
  return sizeFormat.format(n / 1000 ** i) + " " + ["", "KB", "MB", "GB", "TB"][i];
}
function el(tag, cls, text) {
  const node = document.createElement(tag);
  node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function button(cls, label, icon, click) {
  const b = el("button", cls);
  b.type = "button";
  b.setAttribute("aria-label", label);
  if (icon) b.innerHTML = icons[icon];
  else b.textContent = label;
  b.onclick = click;
  return b;
}

let grid = false;
const recentFolders = new Map();
let generation = 0;
function forgetFolders() {
  generation++;
  recentFolders.clear();
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  const st = changes.studioCloud;
  if (changes.studioCloudAuth || (st && ["workspaceId", "projectId", "sandboxId", "user"].some(k =>
    k === "user" ? st.oldValue?.user?.id !== st.newValue?.user?.id : st.oldValue?.[k] !== st.newValue?.[k]))) forgetFolders();
});
export function fileTools({ viewer, body, actions, entry, go, run, signal, mark }) {
  const { path } = entry, page = viewer.classList.contains("files-page");
  const back = viewer.querySelector(".phone-viewer-back");
  const scope = () => {
    const local = globalThis.__botNative.storage.local, st = local.studioCloud;
    return local.studioCloudAuth?.accessToken && st?.user?.id && st.workspaceId && st.sandboxId
      ? JSON.stringify([st.user.id, st.workspaceId, st.projectId, st.sandboxId]) : null;
  };
  const owner = scope();
  const { toast } = globalThis.__botPhone;
  let menu, trigger, menuScroll, busy = false;
  const items = [];
  const workspace = path === ROOT || path.startsWith(ROOT + "/");
  async function request(op, value, extra = "") {
    if (!owner || scope() !== owner || (signal.aborted && op !== "release")) throw Error("Reopen Files to continue.");
    // File names are separate command arguments, even if they contain quotes or line breaks.
    const output = await run('exec python3 -I -c "$@"', [fileProgram, op, value, String(extra)], op === "archive" ? 90 : 30);
    if (!output) throw Error("The workspace did not respond. Try again.");
    const result = JSON.parse(output);
    if (result.error) throw Error(result.error);
    return result;
  }

  function dismiss(focus = false) {
    if (!menu) return;
    menu.remove();
    trigger.setAttribute("aria-expanded", "false");
    if (focus) trigger.focus({ preventScroll: true });
    menu = trigger = null;
  }
  const checkScope = (changes, area) => {
    if (area !== "local" || (!changes.studioCloud && !changes.studioCloudAuth) || scope() === owner) return;
    viewer._stack = [];
    back.click();
  };
  chrome.storage.onChanged.addListener(checkScope);
  signal.addEventListener("abort", () => {
    chrome.storage.onChanged.removeListener(checkScope);
    dismiss();
    viewer.removeAttribute("aria-busy");
    viewer.querySelector(".phone-viewer-title")?.removeAttribute("title");
    viewer.classList.remove("files-window");
    viewer.querySelector(".files-footer")?.remove();
    viewer.querySelector(".files-confirm")?.remove();
  }, { once: true });
  const watch = { capture: true, signal };
  document.addEventListener("pointerdown", e => {
    if (menu && !menu.contains(e.target) && !trigger.contains(e.target)) dismiss();
  }, watch);
  document.addEventListener("keydown", e => {
    if (!menu) return;
    if (e.key === "Tab") return dismiss(true);
    if (!["Escape", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") return dismiss(true);
    const choices = [...menu.children], index = choices.indexOf(document.activeElement);
    choices[(index + (e.key === "ArrowUp" ? -1 : 1) + choices.length) % choices.length].focus();
  }, watch);
  window.addEventListener("resize", () => dismiss(), { signal });
  body.addEventListener("scroll", () => {
    if (menu && rows && rows.scrollTop !== menuScroll) dismiss();
  }, watch);

  function confirmDelete(item) {
    const dialog = el("dialog", "files-confirm");
    dialog.setAttribute("aria-labelledby", "files-question");
    dialog.setAttribute("aria-describedby", "files-warning");
    const title = el("h3", "", "Permanently delete “" + item.name + "”?");
    title.id = "files-question";
    const hint = el("p", "", item.dir ? "This deletes everything in the folder. You can’t undo this." : "You can’t undo this.");
    hint.id = "files-warning";
    const controls = el("div", "files-confirm-actions");
    const cancel = button("", "Cancel", null, () => dialog.close());
    cancel.autofocus = true;
    controls.append(cancel, button("danger", "Delete", null, () => {
      dialog.close();
      perform(item, "delete");
    }));
    dialog.append(title, hint, controls);
    dialog.onclose = () => dialog.remove();
    viewer.appendChild(dialog);
    dialog.showModal();
  }

  async function perform(item, op) {
    if (busy || signal.aborted || !owner || scope() !== owner) return;
    busy = true;
    viewer.setAttribute("aria-busy", "true");
    const finish = op === "archive" ? toast("Preparing ZIP…", "loading") : null;
    try {
      const { key } = await request(op, item.path, item.id);
      if (op === "archive") {
        try {
          if (scope() === owner) await globalThis.__botDownloadArchive("/tmp/lizard-files-" + key + ".zip", item.name + ".zip");
        } finally {
          await request("release", key);
        }
        return;
      }
      forgetFolders();
      if (signal.aborted || scope() !== owner) return;
      toast(item.dir ? "Folder deleted" : "File deleted", "success");
      if (!entry.dir) { back.click(); return; }
      const index = items.findIndex(row => row.id === item.id && row.path === item.path);
      if (index < 0) return;
      items.splice(index, 1);
      total--;
      render();
    } catch (error) {
      if (scope() === owner) toast(error.message, "error");
    } finally {
      finish?.();
      busy = false;
      if (!signal.aborted) viewer.removeAttribute("aria-busy");
    }
  }

  function more(item) {
    const b = button("files-more", "More actions for " + item.name, "more", () => {
      if (trigger === b) return dismiss(true);
      dismiss();
      if (busy || signal.aborted || !owner || scope() !== owner) return;
      trigger = b;
      menuScroll = rows?.scrollTop;
      b.setAttribute("aria-expanded", "true");
      menu = el("div", "files-menu");
      menu.setAttribute("role", "menu");
      menu.setAttribute("aria-label", item.name);
      const action = (label, icon, fn) => {
        const choice = button("files-" + icon, label, icon, () => { dismiss(true); fn(); });
        choice.setAttribute("role", "menuitem");
        choice.append(label);
        menu.appendChild(choice);
      };
      if (!item.dir) action("Download", "download", () => globalThis.__botDownload(item.path));
      else if (item.writable) action("Download ZIP", "download", () => perform(item, "archive"));
      if (item.writable) action("Delete", "delete", () => confirmDelete(item));
      viewer.appendChild(menu);
      const bounds = viewer.getBoundingClientRect(), at = b.getBoundingClientRect();
      const scale = bounds.width / viewer.offsetWidth;
      const x = (at.right - bounds.left) / scale - menu.offsetWidth;
      const below = (at.bottom - bounds.top) / scale + 3;
      const above = (at.top - bounds.top) / scale - menu.offsetHeight - 3;
      menu.style.left = Math.max(8, Math.min(x, viewer.clientWidth - menu.offsetWidth - 8)) + "px";
      menu.style.top = Math.max(8, below + menu.offsetHeight < viewer.clientHeight - 8 ? below : above) + "px";
      menu.firstElementChild.focus({ preventScroll: true });
    });
    b.setAttribute("aria-haspopup", "menu");
    b.setAttribute("aria-expanded", "false");
    return b;
  }
  function preview(id) {
    const writable = !!id && workspace && path !== ROOT && !path.split("/").some(p => p === ".." || p === ".lizard-bot");
    actions.appendChild(more({ path, id, name: path.split("/").pop(), writable }));
  }

  let rows, header, counter, filter, total = 0;
  let sort = "name", direction = 1;
  const keepPlace = () => { entry.position = { scroll: rows.scrollTop, count: items.length, query: filter.value, sort, direction }; };
  function navigate(child, folder) {
    keepPlace();
    go(child, folder);
  }
  function render() {
    dismiss();
    const query = filter.value.trim().toLocaleLowerCase();
    const shown = items.filter(item => item.name.toLocaleLowerCase().includes(query));
    shown.sort((a, b) => {
      if (sort === "size" && !!a.dir !== !!b.dir) return a.dir ? 1 : -1;
      if (page && sort === "name" && !!a.dir !== !!b.dir) return a.dir ? -1 : 1;
      const order = sort === "size" || sort === "modified" ? a[sort] - b[sort] : names.compare(a[sort], b[sort]);
      return order * direction || names.compare(a.name, b.name);
    });
    const fragment = document.createDocumentFragment();
    for (const item of shown) {
      const line = el("div", "phone-viewer-entry files-entry");
      const open = button("phone-search-row files-open", item.name, item.icon, () => navigate(item.path, item.dir));
      if (page) open.innerHTML = item.dir ? plain.folder : plain.file;
      open.title = item.name;
      const name = el("span", "files-name");
      name.innerHTML = mark(item.name, query || entry.q);
      const date = el("span", "files-date", page ? when(item.modified) : dateFormat.format(item.modified));
      const size = el("span", "files-size", item.dir ? "—" : sizeLabel(item.size));
      const kind = el("span", "files-kind", item.kind);
      open.append(name, date, size, kind);
      line.appendChild(open);
      if (!item.dir || item.writable) line.appendChild(more(item));
      fragment.appendChild(line);
    }
    if (!shown.length && items.length >= total) fragment.appendChild(el("div", "files-empty", query ? "No matches" : "Empty folder"));
    if (items.length < total) fragment.appendChild(button("files-next", "Load more", null, loadPage));
    rows.replaceChildren(fragment);
    if (counter) counter.textContent = query || items.length < total ? shown.length + " of " + total : total + (total === 1 ? " item" : " items");
    for (const column of header.children) {
      if (column.dataset.key === sort) column.setAttribute("aria-sort", direction > 0 ? "ascending" : "descending");
      else column.removeAttribute("aria-sort");
    }
  }

  let loading = false;
  async function loadPage(refresh = false) {
    if (loading) return;
    loading = true;
    const next = rows.querySelector(".files-next");
    if (next) next.textContent = "Loading…";
    try {
      const version = generation;
      const data = await request("list", path, refresh === true ? 0 : items.length);
      if (signal.aborted || scope() !== owner || version !== generation) return;
      if (refresh === true) {
        if (busy || menu || viewer.querySelector(".files-confirm")) return;
        items.length = 0;
      }
      total = data.total;
      for (const item of data.items) {
        item.path = path.replace(/\/$/, "") + "/" + item.name;
        item.writable = workspace && data.writable && !item.link;
        const ext = item.name.split(".").pop().toLowerCase();
        [item.kind, item.icon] = item.dir ? ["Folder", "folder"] : item.link ? ["Alias", "file"] : types.get(ext) || ["Document", "file"];
        items.push(item);
      }
      if (!data.items.length) total = items.length;
      if (items.length <= 400) {
        recentFolders.delete(path);
        recentFolders.set(path, { owner, total, items: items.slice(), at: Date.now() });
        if (recentFolders.size > 12) recentFolders.delete(recentFolders.keys().next().value);
      }
      render();
    } catch (error) {
      if (signal.aborted) return;
      if (items.length) {
        if (next) next.textContent = "Retry";
        toast(error.message, "error");
      } else {
        const message = el("div", "files-empty", error.message);
        message.appendChild(button("", "Retry", null, loadPage));
        rows.replaceChildren(message);
      }
    } finally {
      loading = false;
    }
  }

  async function folder() {
    const title = viewer.querySelector(".phone-viewer-title");
    if (!page) viewer.classList.add("files-window");
    viewer._leave = keepPlace;
    body.className = "phone-viewer-body files-body";
    const modes = el("div", "files-modes");
    const setGrid = value => {
      dismiss();
      grid = value;
      body.classList.toggle("files-grid", grid);
      modes.firstChild.setAttribute("aria-pressed", String(!grid));
      modes.lastChild.setAttribute("aria-pressed", String(grid));
    };
    modes.append(button("", "List view", "list", () => setGrid(false)), button("", "Icon view", "grid", () => setGrid(true)));
    if (!page) setGrid(grid);
    const search = el("label", "files-filter");
    search.innerHTML = icons.search;
    filter = el("input", "");
    filter.type = "search";
    filter.placeholder = page ? "Filter" : "Search";
    filter.setAttribute("aria-label", page ? "Filter this folder" : "Search this folder");
    filter.oninput = render;
    search.appendChild(filter);
    if (!page) actions.append(modes);
    actions.append(search);

    header = el("div", "files-columns");
    header.setAttribute("role", "row");
    for (const [key, label] of [["name", "Name"], ["modified", page ? "Date modified" : "Date Modified"], ["size", "Size"], ["kind", "Kind"]]) {
      const col = el("div", "files-" + (key === "modified" ? "date" : key));
      col.dataset.key = key;
      col.setAttribute("role", "columnheader");
      col.appendChild(button("", label, null, () => {
        direction = sort === key ? -direction : key === "modified" || key === "size" ? -1 : 1;
        sort = key;
        render();
        rows.scrollTop = 0;
      }));
      header.appendChild(col);
    }
    rows = el("div", "files-rows");
    body.append(header, rows);
    if (!page) footer();
    if (!page) title.title = path;
    const position = entry.position;
    if (position) {
      ({ sort, direction } = position);
      filter.value = position.query;
    }
    const previousPage = recentFolders.get(path);
    let refresh = !!(owner && previousPage?.owner === owner && Date.now() - previousPage.at < 60000);
    if (refresh) {
      items.push(...previousPage.items);
      total = previousPage.total;
      render();
      if (position) rows.scrollTop = position.scroll;
    } else rows.appendChild(el("div", "files-empty", "Loading…"));
    // Restore already visited pages on Back without reading an entire large directory up front.
    let previous;
    do {
      previous = refresh ? 0 : items.length;
      await loadPage(refresh);
      refresh = false;
    } while (!signal.aborted && items.length > previous && items.length < total && items.length < position?.count);
    if (position && !signal.aborted) rows.scrollTop = position.scroll;
  }
  // The window's foot: the way to this folder and how much is in it.
  function footer() {
    const foot = el("div", "files-footer");
    const crumbs = el("nav", "files-path");
    crumbs.setAttribute("aria-label", "Location");
    if (workspace) {
      const parts = path.split("/").filter(Boolean);
      for (const [i, part] of parts.entries()) {
        const ancestor = "/" + parts.slice(0, i + 1).join("/");
        const crumb = button("", part, null, () => navigate(ancestor, true));
        crumb.title = ancestor;
        if (ancestor === path) crumb.disabled = true;
        crumbs.appendChild(crumb);
      }
    } else crumbs.textContent = path;
    counter = el("span", "files-count");
    counter.setAttribute("role", "status");
    foot.append(crumbs, counter);
    viewer.appendChild(foot);
    crumbs.scrollLeft = crumbs.scrollWidth;
  }

  return { folder, preview };
}
