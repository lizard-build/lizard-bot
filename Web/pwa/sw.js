"use strict";
// Lizard Bot's service worker (served at /sw.js). It keeps this build's files, so the app opens
// without a network, and it shows the host's pushes (host/src/push.rs): a turn that
// ended, or Claude asking for a tool, while the app was off screen. build.sh writes the lists
// below. Every file has an address with its hash (/b/<hash>/…), the page and the icons too: a new
// build fetches only the files that changed, and never one of another build.
const NAMES = __NAMES__; // the page and the icons: the address the app asks for, and the file's own
const FIRST = __FIRST__; // what the app needs to open
const LATER = __LATER__; // the rest (fonts, the PDF viewer): not worth holding up a new build for
const CACHE = "lizard-bot-files";
const PAGE = "/src/panel/panel.html";

// The server answers for a file it no longer has with X-Bot-Gone (Caddyfile): never keep that.
const good = (res) => res.ok && !res.headers.has("X-Bot-Gone");
async function keep(file) {
  const cache = await caches.open(CACHE);
  if (await cache.match(file)) return;
  // The page's own download of it, when the browser has it.
  const res = await fetch(file);
  if (!good(res)) throw new Error("Site changed during install");
  await cache.put(file, res);
}

self.addEventListener("install", (event) => {
  event.waitUntil(Promise.all(FIRST.map(keep)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith("lizard-bot-") && name !== CACHE) await caches.delete(name);
    const cache = await caches.open(CACHE), wanted = new Set([...FIRST, ...LATER]);
    for (const req of await cache.keys()) if (!wanted.has(new URL(req.url).pathname)) await cache.delete(req);
    await self.clients.claim();
    // Not waited for: pages get no answers until this event ends.
    (async () => { for (const file of LATER) await keep(file).catch(() => {}); })();
  })());
});

// The media element requests ordinary same-origin HTTP byte ranges. Only
// its own tab can answer, via the existing authenticated sandbox socket.
// Never put a path, a credential or any of the bytes in the worker cache.
async function preview(event, key) {
  const req = event.request;
  const client = event.clientId && await self.clients.get(event.clientId);
  if (!client) return new Response(null, { status: 404 });
  const { port1, port2 } = new MessageChannel();
  let timer, rejectRead;
  const close = () => {
    clearTimeout(timer);
    port1.close();
    rejectRead?.(new Error("Preview closed"));
    rejectRead = null;
  };
  const receive = () => new Promise((resolve, reject) => {
    rejectRead = reject;
    timer = setTimeout(close, 15000);
    port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      rejectRead = null;
      if (data == null) reject(new Error("Preview unavailable"));
      else resolve(data);
    };
  });
  const info = receive();
  client.postMessage({ type: "preview", key }, [port2]);
  const meta = await info.catch(() => null);
  if (!Number.isSafeInteger(meta?.size) || meta.size <= 0 || !/^(audio|video)\/[a-z0-9.+-]+$/i.test(meta.type)) {
    close();
    return new Response(null, { status: 404 });
  }
  const { size, type } = meta;
  const headers = new Headers({
    "Accept-Ranges": "bytes", "Content-Type": type, "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
  });
  let start = 0, end = size - 1;
  const range = req.headers.get("Range");
  if (range) {
    const r = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (r?.[1]) {
      start = Number(r[1]);
      if (r[2]) end = Math.min(end, Number(r[2]));
    } else if (r?.[2]) start = Math.max(0, size - Number(r[2]));
    else start = size;
    if (!Number.isSafeInteger(start) || start > end) {
      headers.set("Content-Range", "bytes */" + size);
      close();
      return new Response(null, { status: 416, headers });
    }
    headers.set("Content-Range", "bytes " + start + "-" + end + "/" + size);
  }
  headers.set("Content-Length", String(end - start + 1));
  const init = { status: range ? 206 : 200, headers };
  if (req.method === "HEAD") { close(); return new Response(null, init); }
  let offset = start;
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const length = Math.min(512 * 1024, end - offset + 1);
        const next = receive();
        port1.postMessage({ offset, length });
        const chunk = await next;
        if (!(chunk instanceof Uint8Array) || chunk.byteLength !== length) throw new Error("Incomplete range");
        controller.enqueue(chunk);
        offset += length;
        if (offset > end) { controller.close(); close(); }
      } catch (error) { close(); controller.error(error); }
    },
    cancel: close,
  });
  return new Response(stream, init);
}

// A kept file, read to its end before the browser gets it. Chromium's cache now and then breaks a
// file off (ERR_CACHE_CHECKSUM_MISMATCH) or never ends it, and a page cut short runs none of its
// scripts: read it again then, and leave it to the server after that, with a new copy for the next
// time. The answer is without the kept file's address: the page is the one the app asked for.
async function whole(event, cache, file) {
  for (let i = 0; i < 2; i++) {
    const res = await cache.match(file);
    if (!res) return null;
    let timer;
    const body = await Promise.race([res.arrayBuffer().catch(() => null), new Promise((r) => { timer = setTimeout(r, 1500); })]);
    clearTimeout(timer);
    if (body?.byteLength) return new Response(body, res);
  }
  event.waitUntil(fetch(file, { cache: "reload" }).then((res) => good(res) && cache.put(file, res)).catch(() => {}));
  return null;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  const range = /^\/__preview\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (range && (req.method === "GET" || req.method === "HEAD")) {
    event.respondWith(preview(event, range[1]));
    return;
  }
  if (req.method !== "GET") return;
  if (url.pathname === "/" && !url.search) {
    event.respondWith(Response.redirect(new URL(PAGE, url).href, 302));
    return;
  }
  // OAuth, diagnostics, build checks and another build's files go to the server.
  const named = Object.hasOwn(NAMES, url.pathname), file = named ? NAMES[url.pathname] : url.pathname;
  if (!FIRST.includes(file) && !LATER.includes(file)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // Nothing on the page can repair a bad page or app.js: boot.js does it for the other files.
    const res = await (named || file.endsWith("/app.js") ? whole(event, cache, file) : cache.match(file));
    if (res) return res;
    const sent = await fetch(req);
    if (!named && good(sent)) event.waitUntil(cache.put(file, sent.clone()).catch(() => {}));
    return sent;
  })());
});

self.addEventListener("push", (event) => {
  let note = {};
  try { note = event.data ? event.data.json() : {}; } catch (_) { note = { body: event.data?.text() || "" }; }
  // iOS takes back the subscription of an app whose pushes show nothing: every push shows.
  event.waitUntil(self.registration.showNotification(note.title || "Lizard Bot – Claude", {
    body: note.body || "",
    tag: note.chat || "lizard-bot",
    data: { chat: note.chat || null },
    icon: "/pwa/icons/icon-192.png",
    badge: "/pwa/icons/icon-192.png",
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const chat = event.notification.data?.chat || null;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = windows.find((w) => new URL(w.url).pathname === PAGE) || windows[0];
    if (open) {
      await open.focus().catch(() => {});
      if (chat) open.postMessage({ type: "openChat", chat });
      return;
    }
    await self.clients.openWindow(PAGE + (chat ? "?chat=" + encodeURIComponent(chat) : ""));
  })());
});
