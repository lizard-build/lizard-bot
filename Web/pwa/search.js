"use strict";
// Search on a phone, as the ChatGPT app's: a round button in the chat list opens a screen of its
// own with the field in a glass pill over the keyboard. It finds chats (by title, and by what was
// said in them: the session files on the volume) and files on the sandbox's persistent volume (by
// name and by content), and opens what it found: a chat in place, a file or folder in a viewer.
// The sandbox does the searching (Lizard's exec API with the app's sign-in, as cloud.js sets the
// host up), so the host needs nothing new.
(function () {
  const ICON = {
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-4.2-4.2"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    clear: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="currentColor"/><path d="M8.5 8.5l7 7M15.5 8.5l-7 7" stroke="#000" stroke-width="2" stroke-linecap="round"/></svg>',
    chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 4c4.4 0 8 3 8 7s-3.6 7-8 7c-1 0-2-.1-2.9-.4L5 19l1.2-3.4C4.8 14.4 4 12.8 4 11c0-4 3.6-7 8-7Z"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
    folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 17-5-5-9 8"/></svg>',
    back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>',
  };
  const ROOT = "/workspace";
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const mark = (text, q) => {
    const t = String(text), i = q ? t.toLowerCase().indexOf(q.toLowerCase()) : -1;
    return i < 0 ? esc(t) : esc(t.slice(0, i)) + "<b>" + esc(t.slice(i, i + q.length)) + "</b>" + esc(t.slice(i + q.length));
  };
  const isImage = (p) => /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i.test(p);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---- the sandbox: a script through Lizard's exec API, with cloud.js's sign-in ---------------
  async function run(script, args, timeoutS = 20) {
    const cloud = globalThis.StudioCloud?._test;
    const id = cloud?.state?.sandboxId;
    if (!cloud?.api || !id) throw new Error("Not connected to your sandbox yet.");
    let r = await cloud.api("POST", `/api/sandboxes/${encodeURIComponent(id)}/exec`,
      { cmd: ["bash", "-c", script, "search", ...args], timeoutMs: timeoutS * 1000 }, { timeoutMs: (timeoutS + 20) * 1000 });
    if (r?.operationId && r.exitCode == null) {
      const until = Date.now() + (timeoutS + 20) * 1000;
      while (Date.now() < until) {
        await sleep(800);
        const p = await cloud.api("GET", `/api/sandboxes/${encodeURIComponent(id)}/exec-operations/${r.operationId}`);
        const done = p?.result || p;
        if (done && (done.exitCode != null || p.status === "done" || p.status === "failed")) { r = done; break; }
      }
    }
    // Lizard's exec keeps the first 512 KB of what a command prints and says so.
    if (r?.truncated) throw new Error("The sandbox sent back only part of the file.");
    return r?.stdout || "";
  }

  // Two scripts, so names and chats show at once and contents follow (a 40 GB volume takes
  // seconds to read). Tab-separated: kind, file type (f or d), path.
  // NAMES: file and folder names under /workspace, and the chats whose session files say it.
  const NAMES = `q="$1"
timeout 6 find ${ROOT} -xdev -mindepth 1 \\( -name node_modules -o -name .git -o -name .lizard-bot -o -name .cache -o -name target -o -name dist -o -name .next -o -name .venv -o -name __pycache__ -o -name lost+found \\) -prune -o -iname "*$q*" -printf 'name\\t%y\\t%p\\n' 2>/dev/null | head -50
true`;
  const CHATS = `q="$1"
timeout 6 grep -rliF --include='*.jsonl' -- "$q" "$HOME/.claude/projects" "$HOME/.local/share/lizard-bot/grok/sessions" "$HOME/.local/share/lizard-bot/gemini/sessions" 2>/dev/null | head -80 | sed 's/^/chat\\tf\\t/'
true`;
  // TEXT: files whose content says it (rg skips binaries; else grep).
  const TEXT = `q="$1"
if command -v rg >/dev/null 2>&1; then
  timeout 15 rg -l -i -F --max-filesize 1M --hidden -g '!node_modules' -g '!.git' -g '!.lizard-bot' -g '!.cache' -g '!.studio' -g '!target' -g '!dist' -g '!build' -g '!out' -g '!.next' -g '!.turbo' -g '!.venv' -g '!*.jsonl' -g '!*.map' -g '!*.lock' -g '!*-lock.json' -- "$q" ${ROOT} 2>/dev/null | head -50 | sed 's/^/text\\tf\\t/'
else
  timeout 15 grep -rIli --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=.lizard-bot --exclude-dir=.cache --exclude-dir=target --exclude-dir=dist --exclude='*.jsonl' -- "$q" ${ROOT} 2>/dev/null | head -50 | sed 's/^/text\\tf\\t/'
fi
true`;

  // ---- the screen -----------------------------------------------------------------------------
  let screen = null, field = null, list = null, tabsEl = null, tab = "all", query = "", serial = 0;
  let found = { chats: [], files: [], pending: false, error: "" };

  async function chatIndex() {
    const key = globalThis.StudioCloud?.storeKey?.() || "rkChatV2";
    const d = await new Promise((r) => chrome.storage.local.get([key], r));
    const prefs = d?.[key] || {};
    const bySession = new Map();
    for (const t of [...(prefs.tabs || []), ...(prefs.history || [])]) if (t.sessionId) bySession.set(t.sessionId, t);
    return bySession;
  }
  function chatsByTitle(q) {
    const out = [];
    for (const item of document.querySelectorAll(".chat-menu-item[data-chat-id]:not(.bot-inc)")) {
      const title = item.querySelector(".chat-menu-row-title")?.textContent || "";
      if (title.toLowerCase().includes(q.toLowerCase())) out.push({ id: item.dataset.chatId, title, where: "Chat" });
    }
    return out;
  }

  async function search(q) {
    const mine = ++serial;
    found = { chats: q ? chatsByTitle(q) : [], files: [], pending: q.length >= 2, error: "" };
    render();
    if (q.length < 2) return;
    await new Promise(r => setTimeout(r, window.__botSupports("searchIndex") ? 70 : 240));
    if (mine !== serial) return;
    const seenChat = new Set(found.chats.map((c) => c.id));
    const seenFile = new Set();
    const bySession = chatIndex();
    const take = async (out) => {
      const sessions = await bySession;
      if (mine !== serial) return;
      const matches = Array.isArray(out) ? out : out.split("\n").map(line => line.split("\t"));
      for (const [kind, type, path] of matches) {
        if (!path) continue;
        if (kind === "chat") {
          const sid = path.split("/").pop().replace(/\.jsonl$/, "");
          const t = sessions.get(sid);
          const id = t?.id || "cloud-" + sid;
          // A bot's chats are found in Bots.
          if (!t || seenChat.has(id) || window.__botIsBot(id)) continue;
          seenChat.add(id);
          found.chats.push({ id, title: t.title || "Chat", where: "Said in the chat" });
        } else if (!seenFile.has(path)) {
          seenFile.add(path);
          found.files.push({ path, dir: type === "d", byName: kind === "name" });
        }
      }
      found.files.sort((a, b) => (b.byName - a.byName) || a.path.length - b.path.length);
      render();
    };
    const fail = (e) => { if (mine === serial && !found.error) found.error = e?.message || String(e); };
    const indexed = window.__botSupports("searchIndex") && await window.__botRead({ type: "cloudSearch", query: q });
    if (mine !== serial) return;
    if (indexed?.rows) await take(indexed.rows);
    if (mine !== serial) return;
    const partial = indexed?.partial || [true, true, true];
    await Promise.all([NAMES, TEXT, CHATS].map((script, i) =>
      partial[i] && run(script, [q], 25).then(take, fail)));
    if (mine !== serial) return;
    found.pending = false;
    render();
  }

  function row(icon, title, sub, onTap) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "phone-search-row";
    b.innerHTML = `<span class="phone-search-tile">${icon}</span><span class="phone-search-text"><span class="phone-search-title">${title}</span><span class="phone-search-sub">${sub}</span></span>`;
    b.addEventListener("click", onTap);
    return b;
  }
  function render() {
    if (!screen) return;
    const q = query.trim();
    screen.classList.toggle("has-query", !!q);
    tabsEl.hidden = !q;
    for (const t of tabsEl.children) t.classList.toggle("on", t.dataset.tab === tab);
    list.replaceChildren();
    if (!q) return;
    const rel = (p) => p.startsWith(ROOT + "/") ? p.slice(ROOT.length + 1) : p;
    if (tab !== "files") for (const c of found.chats) {
      list.appendChild(row(ICON.chat, mark(c.title, q), esc(c.where), () => { close(); window.__botPhone?.openChat(c.id); }));
    }
    if (tab !== "chats") for (const f of found.files) {
      const name = f.path.split("/").pop();
      const icon = f.dir ? ICON.folder : isImage(name) ? ICON.image : ICON.file;
      const where = rel(f.path.slice(0, -name.length - 1)) || "workspace";
      list.appendChild(row(icon, mark(name, q), esc((f.dir ? "Folder" : f.byName ? "File" : "Found inside") + " · " + where), () => { if (viewer && viewer === filesPage) close(); view(f.path, f.dir, q); }));
    }
    if (found.pending) for (let i = 0; i < 4; i++) {
      const s = document.createElement("div");
      s.className = "phone-search-row skeleton";
      s.innerHTML = '<span class="phone-search-tile"></span><span class="phone-search-text"><span></span><span></span></span>';
      list.appendChild(s);
    }
    if (!found.pending && !list.children.length) {
      const n = document.createElement("div");
      n.className = "phone-search-none";
      n.textContent = found.error || "Nothing found";
      list.appendChild(n);
    }
  }

  function build() {
    screen = document.createElement("div");
    screen.className = "phone-search";
    screen.hidden = true;
    screen.innerHTML = `
      <div class="phone-search-tabs" hidden>
        <button type="button" data-tab="all">All</button><button type="button" data-tab="chats">Chats</button><button type="button" data-tab="files">Files</button>
      </div>
      <div class="phone-search-list"></div>
      <div class="phone-search-empty">${ICON.search}<span>Search chats and files</span></div>
      <div class="phone-search-bar">
        <label class="phone-search-field">${ICON.search}<input type="search" placeholder="Search" enterkeyhint="search" autocomplete="off" autocorrect="off" spellcheck="false" />
          <button type="button" class="phone-search-clear" aria-label="Clear" hidden>${ICON.clear}</button></label>
        <button type="button" class="phone-search-close" aria-label="Close search">${ICON.close}</button>
      </div>`;
    document.body.appendChild(screen);
    field = screen.querySelector("input");
    list = screen.querySelector(".phone-search-list");
    tabsEl = screen.querySelector(".phone-search-tabs");
    const clear = screen.querySelector(".phone-search-clear");
    field.addEventListener("input", () => {
      query = field.value;
      clear.hidden = !query;
      search(query.trim());
    });
    field.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); field.blur(); } });
    clear.addEventListener("click", () => { field.value = ""; field.dispatchEvent(new Event("input")); field.focus(); });
    screen.querySelector(".phone-search-close").addEventListener("click", () => close());
    tabsEl.addEventListener("click", (e) => { const t = e.target.closest("[data-tab]"); if (t) { tab = t.dataset.tab; render(); } });
  }
  function open() {
    if (!screen) build();
    window.__botPhone.stay(screen);
    screen.hidden = false;
    tab = "all";
    if (window.__botSupports("searchIndex")) window.__botRead({ type: "cloudSearch", query: "" });
    search(query.trim());
    setTimeout(() => field.focus(), 60);
  }
  function close(way = "fade", ms) {
    ++serial;
    if (!screen || screen.hidden) return;
    screen.hidden = true;
    window.__botPhone.leave(screen, way, null, ms);
    field.blur();
  }

  // ---- the viewer: a file (text with what was found marked, or an image) or a folder ----------
  // Two of them: a window over the page, for a path in a chat or a search result, and the Files
  // section's own page, which starts at the workspace and never closes. `viewer` is the one in use.
  let viewer = null, floating = null, filesPage = null;
  const currentScope = () => JSON.stringify([window.__botView.viewScope(), globalThis.__botNative.storage.local.studioCloud?.sandboxId]);
  let owner = currentScope();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || (!changes.studioCloud && !changes.studioCloudAuth) || owner === currentScope()) return;
    owner = currentScope();
    close();
    query = "";
    if (field) field.value = "";
    found = { chats: [], files: [], pending: false, error: "" };
    list?.replaceChildren();
    if (floating && !floating.hidden) {
      floating.hidden = true;
      floating._stack = [];
      releasePreview(floating);
    }
    if (filesPage) {
      filesPage._stack = [];
      releasePreview(filesPage);
      if (viewer === filesPage && window.__botView.viewScope()) view(ROOT, true, "");
    }
  });
  const VIEW = `p="$1"; case "$p" in "~/"*) p="$HOME/\${p:2}" ;; esac
if [ -d "$p" ]; then echo "dir"; exit 0; fi
[ -f "$p" ] || { echo "gone"; exit 0; }
size=$(stat -Lc %s -- "$p")
# A picture goes by its first bytes: not every sandbox has the file command.
case "$(head -c 16 -- "$p" | od -An -v -tx1 | tr -d ' \\n')" in
  89504e470d0a1a0a*) mime=image/png ;;
  ffd8ff*) mime=image/jpeg ;;
  474946383[79]61*) mime=image/gif ;;
  52494646????????57454250*) mime=image/webp ;;
  ????????6674797061766966*|????????6674797061766973*) mime=image/avif ;;
  ????????6674797068656963*|????????6674797068656978*|????????667479706d696631*) mime=image/heic ;;
  00000100*) mime=image/x-icon ;;
  255044462d*) mime=application/pdf ;;
  *) mime=$(file -Lb --mime-type -- "$p" 2>/dev/null || echo application/octet-stream) ;;
esac
case "$p" in
  *.[pP][dD][fF]) mime=application/pdf ;;
  *.[sS][vV][gG]) mime=image/svg+xml ;;
  *.md|*.markdown|*.txt|*.json|*.csv|*.tsv|*.log|*.yaml|*.yml) mime=text/plain ;;
esac
echo "file	$size	$mime	$([ ! -L "$p" ] && LC_ALL=C stat -c '%d:%i:%.9Z:%s' -- "$p")"
case "$p" in *.mp4|*.m4v|*.mov|*.webm|*.mp3|*.m4a|*.wav|*.aac|*.ogg) exit 0 ;; esac
case "$mime" in
  video/*|audio/*|application/pdf) ;;
  image/svg*) head -c 400000 -- "$p" | base64 -w0 ;;
  image/*) [ "$size" -le 320000 ] && base64 -w0 -- "$p" ;;
  text/*|application/json|application/javascript|application/xml|application/x-sh*|inode/x-empty|application/x-empty) head -c 300000 -- "$p" ;;
  *) if LC_ALL=C grep -Iq . -- "$p" 2>/dev/null; then head -c 300000 -- "$p"; fi ;;
esac
true`;
  // A video, a sound or a big picture: its bytes through exec, 320 KB at a time (exec keeps
  // 512 KB of output; 320 KB is 437 KB of base64), six at once, put together on the phone and
  // shown from a blob, as iOS plays any mp4 it holds.
  const PIECE = 5; // × 64 KB
  const MEDIA_MAX = 400 * 1024 * 1024;
  const CHUNK = `p="$1"; case "$p" in "~/"*) p="$HOME/\${p:2}" ;; esac
dd if="$p" bs=65536 skip="$2" count="$3" status=none | base64 -w0`;
  const MEDIA_TYPES = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm",
    mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", aac: "audio/aac", ogg: "audio/ogg" };
  const mediaType = (path, mime) => (/^(video|audio)\//.test(mime || "") ? mime : MEDIA_TYPES[(path.split(".").pop() || "").toLowerCase()] || "");
  function bytes(b64) {
    if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(b64.trim());
    const bin = atob(b64.trim());
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  async function fetchBlob(path, size, type, token, progress) {
    const n = Math.max(1, Math.ceil(size / (PIECE * 65536)));
    const parts = new Array(n);
    let done = 0, next = 0;
    const worker = async () => {
      while (next < n) {
        const i = next++;
        const out = await run(CHUNK, [path, String(i * PIECE), String(PIECE)], 60);
        if (token.signal.aborted) throw new Error("closed");
        parts[i] = bytes(out);
        progress(++done / n);
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, n) }, worker));
    const blob = new Blob(parts, { type });
    if (blob.size !== size) throw new Error(`got ${blob.size} of ${size} bytes`);
    return blob;
  }
  const BLOCK = 512 * 1024;
  function ranges(path, identity, size, signal) {
    const source = globalThis.__botNative.storage.local.studioCloud;
    const box = source?.sandboxId;
    const owner = window.__botView.viewScope();
    return async (offset, length) => {
      if (!owner || !box || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
          offset < 0 || length < 1 || offset + length > size) throw new Error("Invalid range");
      const result = new Uint8Array(length);
      for (let i = 0; i < length; i += BLOCK) {
        if (signal.aborted || owner !== window.__botView.viewScope() ||
            box !== globalThis.__botNative.storage.local.studioCloud?.sandboxId) throw new Error("Preview closed");
        const n = Math.min(BLOCK, length - i);
        const chunk = await window.__botRead({ type: "cloudRange", path, identity, offset: offset + i, length: n }, signal, 12000);
        if (!chunk?.data) throw new Error("Cannot read range");
        const data = bytes(chunk.data);
        if (data.length !== n) throw new Error("Incomplete range");
        result.set(data, i);
      }
      return result;
    };
  }

  let currentMedia;
  navigator.serviceWorker?.addEventListener("message", event => {
    if (event.data?.type !== "preview" || !event.ports[0]) return;
    if (currentMedia?.key === event.data.key) currentMedia.respond(event.ports[0]);
    else event.ports[0].postMessage(null);
  });
  function streamMedia(size, type, read, body, signal, fallback) {
    const key = crypto.randomUUID();
    const media = document.createElement(type.startsWith("audio") ? "audio" : "video");
    media.controls = true;
    media.playsInline = true;
    media.preload = "metadata";
    const respond = port => {
      port.onmessage = async ({ data: { offset, length } }) => {
        try {
          if (length > BLOCK) throw new Error("Range too large");
          const part = await read(offset, length);
          port.postMessage(part, [part.buffer]);
        } catch { port.postMessage(null); }
      };
      port.postMessage({ size, type });
    };
    currentMedia = { key, respond };
    const dispose = () => {
      if (currentMedia?.key === key) currentMedia = null;
      media.removeAttribute("src");
      media.load();
    };
    signal.addEventListener("abort", dispose, { once: true });
    media.addEventListener("error", () => {
      if (signal.aborted) return;
      signal.removeEventListener("abort", dispose);
      dispose();
      body.classList.remove("media");
      media.remove();
      fallback();
    }, { once: true });
    body.classList.add("media");
    body.appendChild(media);
    media.src = "/__preview/" + key;
  }

  function showPicture(src, name, body, token) {
    const img = document.createElement("img");
    img.alt = name;
    // A damaged file, or a kind this browser can't draw (HEIC in Chrome).
    img.addEventListener("error", () => {
      if (token.signal.aborted) return;
      body.className = "phone-viewer-body note";
      body.textContent = "Could not show this file. Download it to open it.";
    }, { once: true });
    img.src = src;
    body.classList.add("image");
    body.appendChild(img);
  }

  async function loadPreview(path, size, type, body, token) {
    // In the middle of the viewer: a ring that fills, the share in it, what loads and how much.
    const note = document.createElement("div");
    note.className = "phone-viewer-progress";
    const what = type === "application/pdf" ? "PDF" : type === "text/plain" ? "text" : type.startsWith("audio") ? "sound" : type.startsWith("image") ? "picture" : "video";
    const R = 26, C = 2 * Math.PI * R;
    note.innerHTML = `<div class="pv-ring"><svg viewBox="0 0 64 64" aria-hidden="true"><circle class="pv-track" cx="32" cy="32" r="${R}"/>` +
      `<circle class="pv-fill" cx="32" cy="32" r="${R}" stroke-dasharray="${C}" stroke-dashoffset="${C}"/></svg><span class="pv-pct">0%</span></div>` +
      `<div class="pv-label">Loading ${what}</div><div class="pv-size"></div>`;
    const fill = note.querySelector(".pv-fill"), pct = note.querySelector(".pv-pct"), sizeText = note.querySelector(".pv-size");
    const mb = (n) => (n / 1048576).toFixed(n < 10485760 ? 1 : 0);
    const say = (f) => {
      fill.setAttribute("stroke-dashoffset", String(C * (1 - f)));
      pct.textContent = Math.round(f * 100) + "%";
      sizeText.textContent = `${mb(size * f)} of ${mb(size)} MB`;
    };
    say(0);
    body.classList.add("progress");
    body.appendChild(note);
    const blob = await fetchBlob(path, size, type, token, say);
    if (token.signal.aborted) return;
    note.remove();
    body.classList.remove("progress");
    if (type === "application/pdf") {
      body.classList.add("loading");
      const { showPDF } = await import("./pdf-viewer.js");
      if (!token.signal.aborted) await showPDF(blob, body, token.signal);
      return;
    }
    if (type === "text/plain") return blob.text();
    const url = body.parentElement._url = URL.createObjectURL(blob);
    if (type.startsWith("image")) { showPicture(url, path.split("/").pop(), body, token); return; }
    const media = document.createElement(type.startsWith("audio") ? "audio" : "video");
    media.controls = true;
    media.playsInline = true;
    media.setAttribute("playsinline", "");
    media.preload = "metadata";
    media.src = url;
    body.classList.add("media");
    body.appendChild(media);
  }

  function releasePreview(own = viewer) {
    own._token?.abort();
    if (own._url) URL.revokeObjectURL(own._url);
    own._url = own._leave = null;
    own.querySelector(".phone-viewer-actions").replaceChildren();
    own.querySelector(".phone-viewer-body").replaceChildren();
  }

  function makeViewer(page) {
    const own = document.createElement("div");
    own.className = "phone-viewer";
    own.innerHTML = `<div class="phone-viewer-bar"><button type="button" class="phone-viewer-back" aria-label="Back">${ICON.back}</button>
        <span class="phone-viewer-title"><b></b><span></span></span>
        <div class="phone-viewer-actions"></div></div><div class="phone-viewer-body"></div>`;
    own.querySelector(".phone-viewer-back").addEventListener("click", () => {
      const stack = own._stack || [];
      const here = stack.pop(), prev = stack.pop();
      if (page && own !== viewer) releasePreview(own);
      else if (prev) view(prev.path, prev.dir, prev.q, prev);
      else if (!page) {
        own.hidden = true;
        own._token?.abort();
        // Its picture is there until it is out of sight, unless another file opened in it.
        window.__botPhone.leave(own, "aside", () => { if (own.hidden) releasePreview(own); }, own._ms);
        own._ms = 0;
      } else if (here) view(ROOT, true, "");
    });
    if (!page) { document.body.appendChild(own); return own; }
    own.classList.add("bot-page", "files-page");
    own.dataset.page = "files";
    // Where it is: Files / folder / file, each a way back. On a phone the list's button first.
    const menu = document.createElement("button");
    menu.type = "button";
    menu.className = "bot-page-menu";
    menu.setAttribute("aria-label", "Chats");
    menu.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 9h16"/><path d="M4 15h10"/></svg>';
    menu.addEventListener("click", () => document.getElementById("menu-btn").click());
    const crumbs = document.createElement("nav");
    crumbs.className = "files-crumbs";
    crumbs.setAttribute("aria-label", "Location");
    own.querySelector(".phone-viewer-title").replaceWith(crumbs);
    own.firstElementChild.prepend(menu);
    document.getElementById("chat-shell").appendChild(own);
    return own;
  }
  function showCrumbs(path, go) {
    const inside = path === ROOT || path.startsWith(ROOT + "/");
    const parts = inside ? path.slice(ROOT.length).split("/").filter(Boolean) : [path];
    const row = [["Files", ROOT], ...parts.map((name, i) => [name, inside ? [ROOT, ...parts.slice(0, i + 1)].join("/") : path])];
    const crumbs = viewer.querySelector(".files-crumbs");
    crumbs.replaceChildren(...row.map(([name, to], i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = name;
      if (i === row.length - 1) { b.disabled = true; b.setAttribute("aria-current", "page"); }
      b.addEventListener("click", () => { viewer._leave?.(); go(to, true); });
      return b;
    }));
    crumbs.scrollLeft = crumbs.scrollWidth;
    viewer.classList.toggle("files-root", path === ROOT);
  }
  // sections.inc.js: the user goes into Files, or out of it. The folder or file that was open
  // there stays open.
  function page(on) {
    if (on === (!!viewer && viewer === filesPage)) return;
    close();
    if (floating && !floating.hidden) { floating._stack = []; floating.querySelector(".phone-viewer-back").click(); }
    if (on) filesPage ||= makeViewer(true);
    viewer = on ? filesPage : floating;
    if (!on) {
      filesPage._leave?.();
      for (const media of filesPage.querySelectorAll("video, audio")) media.pause();
      return;
    }
    filesPage.hidden = false;
    const at = filesPage._stack?.at(-1);
    if (!at) view(ROOT, true, "");
    else if (at.dir) { filesPage._stack.pop(); view(at.path, true, at.q, at); } // what changed since
  }

  function openViewer(title, subtitle, entry) {
    if (!viewer) viewer = floating = makeViewer();
    if (viewer.hidden || !viewer._stack) viewer._stack = [];
    viewer._stack.push(entry);
    window.__botPhone.stay(viewer);
    viewer.hidden = false;
    const heading = viewer.querySelector(".phone-viewer-title");
    if (heading) {
      heading.querySelector("b").textContent = title;
      heading.querySelector("span").textContent = subtitle;
    }
    releasePreview();
    const actions = viewer.querySelector(".phone-viewer-actions");
    const token = viewer._token = new AbortController();
    const body = viewer.querySelector(".phone-viewer-body");
    body.scrollTo(0, 0);
    return { body, actions, token };
  }

  async function view(path, dir, q, entry = {}) {
    path = path.replace(/\/+$/, "") || "/";
    const name = path.split("/").pop() || path;
    const subtitle = path.startsWith(ROOT) ? path.slice(ROOT.length + 1, -name.length - 1) || "workspace" : path;
    Object.assign(entry, { path, dir, q });
    const { body, actions, token } = openViewer(path === ROOT ? "Files" : name, subtitle, entry);
    body.className = dir ? "phone-viewer-body" : "phone-viewer-body loading";
    const go = (child, folder) => {
      const index = viewer._stack.findIndex(e => e.path === child);
      if (index >= 0) {
        const [previous] = viewer._stack.splice(index);
        return view(child, folder, q, previous);
      }
      return view(child, folder, q);
    };
    if (viewer === filesPage) showCrumbs(path, go);
    let out, files;
    try {
      const [{ fileTools }] = await Promise.all([import("./files.js"), path === ROOT && globalThis.StudioCloud.ready]);
      if (token.signal.aborted) return;
      files = fileTools({ viewer, body, actions, entry, go, run, signal: token.signal, mark });
      if (dir) return await files.folder();
      out = await run(VIEW, [path], 30);
      if (token.signal.aborted) return;
      if (out.trim() === "dir") {
        entry.dir = true;
        return await files.folder();
      }
    } catch (e) {
      if (token.signal.aborted) return;
      body.className = "phone-viewer-body note";
      body.textContent = e?.message || String(e);
      if (!entry.dir) files?.preview();
      return;
    }
    const nl = out.indexOf("\n");
    const head = (nl < 0 ? out : out.slice(0, nl)).split("\t");
    const rest = nl < 0 ? "" : out.slice(nl + 1);
    body.className = "phone-viewer-body";
    if (head[0] === "gone") { body.className += " note"; body.textContent = "This file is gone."; return; }
    const [, size, mime, id] = head;
    files.preview(id);
    if (head[0] !== "file" || !mime || !Number.isSafeInteger(Number(size))) {
      body.className += " note";
      body.textContent = "Could not read this file.";
      return;
    }
    const pdf = mime === "application/pdf" || /\.pdf$/i.test(name);
    const largeImage = mime.startsWith("image/") && !mime.startsWith("image/svg") && !rest;
    const longText = !mime.startsWith("image/") && rest && Number(size) > 300000 && Number(size) <= 5 * 1024 * 1024;
    const type = pdf ? "application/pdf" : mediaType(path, mime) || (largeImage ? mime : longText ? "text/plain" : "");
    if (type) {
      if (Number(size) > MEDIA_MAX) {
        body.className += " note";
        body.textContent = "This file is too large to preview. Download it to open it.";
        return;
      }
      const fallback = async () => {
        try {
          const full = await loadPreview(path, Number(size), type, body, token);
          if (type === "text/plain" && !token.signal.aborted) showText(full, name, q, body, actions, false);
        } catch (e) {
          if (token.signal.aborted) return;
          body.className = "phone-viewer-body note";
          body.textContent = e?.name === "PasswordException" ? "Download this PDF to enter its password."
            : "Could not show this file. Download it to open it.";
        }
      };
      if (id && Number(size) > 0 && path.startsWith(ROOT + "/") && window.__botSupports("previewRanges")) {
        const read = ranges(path, id, Number(size), token.signal);
        if (pdf && Number(size) > 128 * 1024) {
          try {
            const { showPDF } = await import("./pdf-viewer.js");
            await showPDF({ size: Number(size), read }, body, token.signal);
            return;
          } catch {
            if (token.signal.aborted) return;
          }
        }
        if (/^(audio|video)\//.test(type) && navigator.serviceWorker?.controller && crypto.randomUUID) {
          streamMedia(Number(size), type, read, body, token.signal, fallback);
          return;
        }
      }
      await fallback();
      return;
    }
    if (mime.startsWith("image/") && rest) {
      showPicture(`data:${mime.startsWith("image/svg") ? "image/svg+xml" : mime};base64,${rest.trim()}`, name, body, token);
      return;
    }
    if (!rest && Number(size) > 0) {
      body.className += " note";
      body.textContent = `No preview for this file (${mime}, ${(Number(size) / 1024).toFixed(0)} KB).`;
      return;
    }
    showText(rest, name, q, body, actions, Number(size) > 300000);
  }

  function showText(rest, name, q, body, actions, truncated) {
    const pre = document.createElement("pre");
    pre.className = "phone-viewer-text";
    let html = esc(rest);
    if (q) {
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[&<>"]/g, (c) => esc(c)), "gi");
      html = html.replace(re, (m) => `<mark>${m}</mark>`);
    }
    pre.innerHTML = html + (truncated ? '\n\n<span class="phone-viewer-more">… the first 300 KB of the file</span>' : "");
    if (/\.(md|markdown)$/i.test(name) && !truncated && rest.length <= 300000) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "phone-viewer-toggle";
      let rendered;
      function display(source) {
        toggle.textContent = source ? "Preview" : "Source";
        if (!source) rendered ||= RKRender.markdown(rest);
        body.replaceChildren(source ? pre : rendered);
        body.scrollTo(0, 0);
      }
      toggle.onclick = () => display(body.firstChild !== pre);
      actions.prepend(toggle);
      display(!!q);
    } else body.appendChild(pre);
    pre.querySelector("mark")?.scrollIntoView({ block: "center" });
  }

  // ---- paths in Claude's replies open in the viewer ------------------------------------------
  // A path in inline code (\`/workspace/out/film.mp4\`) or in the text (/workspace/…) is a link:
  // a tap opens the file, folder, picture, video or sound here, as a search result does.
  const PATH_CODE = /^(?:\/workspace\/|\/tmp\/|\/root\/|~\/)[^\s]*[^\s.,;:!?)]$/;
  const PATH_TEXT = /\/workspace\/[^\s`'"<>()]*[^\s`'"<>().,;:!?]/g;
  function linkPaths(root) {
    for (const code of root.querySelectorAll(".msg-assistant code:not(.phone-path), .msg-user code:not(.phone-path)")) {
      if (code.closest("pre, a")) continue;
      const text = code.textContent.trim();
      if (!PATH_CODE.test(text)) continue;
      code.classList.add("phone-path");
      code.setAttribute("role", "link");
      code.dataset.path = text;
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (t) =>
      t.nodeValue.includes("/workspace/") && t.parentElement?.closest(".msg-assistant, .msg-user") && !t.parentElement.closest("pre, code, a, textarea, .phone-path")
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT });
    const found = [];
    while (walker.nextNode()) found.push(walker.currentNode);
    for (const t of found) {
      const v = t.nodeValue;
      PATH_TEXT.lastIndex = 0;
      if (!PATH_TEXT.test(v)) continue;
      PATH_TEXT.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let at = 0, m;
      while ((m = PATH_TEXT.exec(v))) {
        frag.append(v.slice(at, m.index));
        const a = document.createElement("span");
        a.className = "phone-path";
        a.setAttribute("role", "link");
        a.dataset.path = m[0];
        a.textContent = m[0];
        frag.append(a);
        at = m.index + m[0].length;
      }
      frag.append(v.slice(at));
      t.replaceWith(frag);
    }
  }
  // Only what changed: going over the whole chat again on each streamed word grew with the chat.
  const unlinked = new Set();
  new MutationObserver((records) => {
    if (!unlinked.size) requestAnimationFrame(() => { const roots = [...unlinked]; unlinked.clear(); for (const root of roots) if (root.isConnected && root.closest(".chat-messages")) linkPaths(root); });
    for (const { target, addedNodes } of records) {
      if (target.nodeType === 1 && target.matches(".chat-stack, .chat-messages, .assistant-body, .assistant-stream, .md, .md > div")) { for (const n of addedNodes) if (n.nodeType === 1) unlinked.add(n); }
      else unlinked.add(target.nodeType === 1 ? target : target.parentElement || document.body);
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
  // Studio renders Markdown file links with the path in data-path and the label as HTML.
  // Handle them before Studio's download listener, including clicks inside a bold label.
  function openChatPath(e) {
    const link = e.target.closest?.(".phone-path, .chat-messages .path[data-path]");
    if (!link || (!link.classList.contains("phone-path") && !link.dataset.path.startsWith("/workspace/"))) return;
    // Keep direct downloads for other formats, including archives and spreadsheets.
    if (!link.classList.contains("phone-path") && /\.[^/]+$/.test(link.dataset.path)
      && !/\.(pdf|md|markdown|txt|log|jsonl?|ya?ml|csv|tsv|xml|html?|css|[jt]sx?|py|sh|rs|swift|toml|ini|sql|tex|rst)$/i.test(link.dataset.path)) return;
    if (e.type === "click" && window.getSelection()?.toString().trim()) return;
    e.preventDefault();
    e.stopPropagation();
    if (viewer && viewer !== filesPage) viewer._stack = [];
    view(link.dataset.path, false, "");
  }
  document.addEventListener("click", openChatPath, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") openChatPath(e);
  }, true);

  // ---- the chat list's search button ----------------------------------------------------------
  function button() {
    const head = document.querySelector(".chat-menu-head");
    if (!head || head.querySelector(".phone-search-btn")) return !!head;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "phone-search-btn";
    b.setAttribute("aria-label", "Search chats and files");
    b.innerHTML = ICON.search;
    b.addEventListener("click", open);
    head.appendChild(b);
    return true;
  }
  // On a computer (lizard-desk) search and the viewer are windows over the page: Escape steps
  // back (the viewer, then search), and a click beside the window closes it.
  const shown = (e) => e && !e.hidden;
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !document.body.classList.contains("lizard-desk") || e.target.closest?.(".phone-toast")) return;
    if (shown(viewer) && viewer.querySelector(".files-menu, dialog[open]")) return;
    // In Files Escape goes up to the first folder and stays there; search is over that page.
    if (viewer && viewer === filesPage) {
      if (shown(screen)) close();
      else if (e.target.matches?.("input") && e.target.value || viewer._stack.length < 2 || !document.querySelector("#settings-overlay.hidden")) return;
      else viewer.querySelector(".phone-viewer-back").click();
    } else if (shown(viewer)) viewer.querySelector(".phone-viewer-back").click();
    else if (shown(screen)) close();
    else return;
    e.preventDefault();
  }, true);
  document.addEventListener("pointerdown", (e) => {
    if (!document.body.classList.contains("lizard-desk") || e.target.closest?.(".phone-toast")) return;
    if (shown(viewer) && viewer.querySelector(".files-menu, dialog[open]")) return;
    if (shown(viewer) && viewer !== filesPage) { if (!viewer.contains(e.target)) { viewer._stack = []; viewer.querySelector(".phone-viewer-back").click(); e.preventDefault(); } }
    else if (shown(screen) && !screen.contains(e.target)) { close(); e.preventDefault(); }
  }, true);

  // A finger to the right takes the file or search away, from anywhere on the screen, as in
  // Telegram. A file that was opened from a folder goes back to it.
  let swipe = null; // { x, y, at, el, part, on, dx, past }
  const sideways = (el, end) => {
    for (; el && el !== end; el = el.parentElement) {
      if (el.matches("input[type=range], video, audio")) return true;
      if (el.scrollLeft > 0 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
    }
    return false;
  };
  document.addEventListener("touchstart", (e) => {
    if (swipe?.on) settle(false);
    swipe = null;
    const t = e.touches[0], el = shown(floating) ? floating : shown(screen) ? screen : null;
    if (!el || e.touches.length > 1 || !el.contains(e.target) || document.body.classList.contains("lizard-desk")) return;
    if (el === floating && el.querySelector(".files-menu, dialog[open]")) return;
    if (t.clientX > 28 && sideways(e.target, el)) return;
    // In a folder's file only the page under the bar goes.
    const part = el === floating && el._stack?.length > 1 ? el.querySelector(".phone-viewer-body") : el;
    swipe = { x: t.clientX, y: t.clientY, at: Date.now(), el, part, on: false, dx: 0, past: [] };
  }, { passive: true, capture: true });
  document.addEventListener("touchmove", (e) => {
    if (!swipe) return;
    const t = e.touches[0], dx = t.clientX - swipe.x, dy = t.clientY - swipe.y;
    if (!swipe.on) {
      if (Math.hypot(dx, dy) < 3) return;
      // The first move says which way it goes; a finger that rested first picks text.
      if (dx < Math.abs(dy) * 1.2 || !e.cancelable || Date.now() - swipe.at > 400 || e.touches.length > 1) { swipe = null; return; }
      e.preventDefault();
      if (dx < 8) return;
      swipe.on = true;
      swipe.x += 8;
      if (swipe.el === screen) field.blur();
      swipe.part.classList.add("phone-swiped");
    }
    e.preventDefault();
    swipe.dx = Math.max(0, t.clientX - swipe.x);
    swipe.past.push([performance.now(), swipe.dx]);
    swipe.part.style.transform = `translateX(${swipe.dx}px)`;
  }, { passive: false, capture: true });
  function settle(lifted) {
    const { el, part, dx, past } = swipe, now = performance.now();
    swipe = null;
    part.classList.remove("phone-swiped");
    const from = past.find(([at]) => now - at < 90), wide = innerWidth;
    const speed = lifted && from ? (dx - from[1]) / Math.max(8, now - from[0]) : 0; // px a ms
    if (lifted && (speed > 0.35 || dx > wide * 0.4 && speed > -0.2)) {
      const ms = Math.round(Math.min(260, Math.max(120, (wide - dx) / Math.max(speed, 1.2))));
      if (el === screen) return close("aside", ms);
      if (part === el) { el._ms = ms; el._stack.length = Math.min(1, el._stack.length); }
      const back = () => el.querySelector(".phone-viewer-back").click();
      if (part === el) return back();
      window.__botPhone.leave(part, "aside", back, ms);
      return;
    }
    part.style.transform = "";
    part.animate([{ transform: `translateX(${dx}px)` }, { transform: "none" }], { duration: 220, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
  }
  for (const kind of ["touchend", "touchcancel"]) document.addEventListener(kind, (e) => {
    if (!swipe?.on) { swipe = null; return; }
    if (e.cancelable) e.preventDefault(); // no click where the finger lifts
    settle(kind === "touchend");
  }, { passive: false, capture: true });

  const watch = new MutationObserver(() => { if (button()) watch.disconnect(); });
  watch.observe(document.body, { childList: true, subtree: true });
  window.__botSearch = { open, close, view, bytes, page };
})();
