"use strict";
// Lizard Bot's service worker (served at /sw.js). It keeps this build's files, so the app opens
// without a network, and it shows the host's pushes (host/src/push.rs): a turn that
// ended, or Claude asking for a tool, while the app was off screen. build.sh writes the build's
// name in BUILD and its file list in /pwa/files.json.
const BUILD = "__BUILD__";
const CACHE = "lizard-bot-" + BUILD;
const PAGE = "/src/panel/panel.html";

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const checkBuild = async () => {
      const res = await fetch("/pwa/build.txt", { cache: "no-store" });
      if (!res.ok || (await res.text()).trim() !== BUILD) throw new Error("Site changed during install");
    };
    await checkBuild();
    const files = await (await fetch("/pwa/files.json", { cache: "no-store" })).json();
    const cache = await caches.open(CACHE);
    await cache.addAll(files.map((f) => new Request(f, { cache: "no-store" })));
    await checkBuild();
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith("lizard-bot-") && name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

// Serve one complete build. Fetching each script separately mixed old and new
// files during updates and made every script wait for a slow network.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname === "/" && !url.search) {
    event.respondWith(Response.redirect(new URL(PAGE, url).href, 302));
    return;
  }
  // OAuth, diagnostics and build checks must always reach the server.
  if (!/^\/(src|bot|icons|pwa)\//.test(url.pathname) && url.pathname !== "/manifest.webmanifest") return;
  if (url.pathname.startsWith("/pwa/diag") || url.pathname === "/pwa/build.txt") return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const kept = await cache.match(url.pathname === PAGE ? PAGE : req);
    return kept || fetch(req);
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
