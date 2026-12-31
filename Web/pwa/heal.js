"use strict";
// The browser keeps the page and its scripts (Caddyfile), each script under its hash. A release
// takes the old scripts off the server; when the browser has thrown one away and still has the
// page, the server answers with this script in its place, or boot.js asks for it. Get the page
// again, past every cache, and start over.
(async function () {
  const startup = document.getElementById("panel-startup");
  if (window.__botHealing || !startup || startup.hidden) return; // the panel runs: leave it alone
  window.__botHealing = true;
  const KEY = "lizardBot.healed";
  let tries = [];
  try { tries = JSON.parse(sessionStorage.getItem(KEY)).filter((at) => Date.now() - at < 60000); } catch (_) {}
  if (tries.length >= 4) {
    document.getElementById("panel-startup-message").textContent = "Lizard Crew is being updated. Try again in a minute.";
    const retry = document.getElementById("panel-startup-retry");
    retry.hidden = false;
    retry.onclick = () => location.reload();
    return;
  }
  try { sessionStorage.setItem(KEY, JSON.stringify([...tries, Date.now()])); } catch (_) {}
  // The old server and the new one can both answer for a moment: give them time.
  await new Promise((r) => setTimeout(r, tries.length * 1500));
  // A service worker answers with its own copies. Let it go to the server when they do not help.
  if (tries.length && window.caches) for (const name of await caches.keys().catch(() => [])) if (name.startsWith("lizard-bot-")) await caches.delete(name).catch(() => {});
  await fetch("/src/panel/panel.html", { cache: "reload" }).then((r) => r.text()).catch(() => {});
  location.reload();
})();
