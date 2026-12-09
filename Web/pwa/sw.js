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
    const files = await (await fetch("/pwa/files.json", { cache: "no-store" })).json();
    const cache = await caches.open(CACHE);
    await cache.addAll(files.map((f) => new Request(f, { cache: "no-store" })));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith("lizard-bot-") && name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

// The network first, so a launch always gets the newest page (iOS also reads the page's tags when
// the icon is added: a stale page there sticks); the kept build when the network is gone or slow.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  // The sign-in's way back, the bare site and the size report go to the server as they are.
  if (url.pathname === "/callback" || url.pathname === "/" || url.pathname === "/pwa/diag") return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const kept = () => (url.pathname === PAGE ? cache.match(PAGE, { ignoreSearch: true }) : cache.match(req));
    const fresh = fetch(req.mode === "navigate" ? url.href : req, { cache: "no-cache" }).then((res) => {
      if (res.ok && res.type === "basic") cache.put(url.pathname === PAGE ? PAGE : req, res.clone()).catch(() => {});
      return res;
    });
    const slow = new Promise((resolve) => setTimeout(resolve, 4000));
    try {
      const first = await Promise.race([fresh, slow.then(() => null)]);
      if (first) return first;
      return (await kept()) || (await fresh);
    } catch (_) {
      return (await kept()) || Response.error();
    }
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
