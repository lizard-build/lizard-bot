"use strict";
// Starts the site's other scripts. build.sh puts this in front of app.js, and the scripts app.js
// and startup.js name into two files (/b/<hash>/panel.js and chat.js) that the page asks for at
// once: each script is a function there, under its address, and runs when its turn comes.
(function () {
  const files = window.__botFiles = {};
  // One bad file must not leave the page waiting: a release may have taken it off the server while
  // the browser kept the page (heal.js gets the new page).
  const arrived = (node) => new Promise((resolve, reject) => {
    node.addEventListener("load", resolve, { once: true });
    node.addEventListener("error", () => {
      const heal = document.createElement("script");
      heal.src = "/pwa/heal.js";
      heal.onerror = () => reject(new Error("Could not load " + new URL(node.src || node.href).pathname.replace(/^\/b\/\w+/, "")));
      document.head.appendChild(heal);
    }, { once: true });
  });
  // The page only fetches them. Reading them holds up the page, so they come in at the first
  // __botRun: app.js has the chat list and the saved chat on screen by then.
  let scripts = null;
  const bundles = () => scripts ||= Promise.all([...document.querySelectorAll("link[data-bundle]")].map((link) => {
    const script = document.createElement("script");
    script.src = link.href;
    script.async = false;
    const done = arrived(script);
    document.head.appendChild(script);
    return done;
  }));
  // The stylesheet too, made here from the page's preload. It applies once it is there: until
  // then the page's own styles paint the first screen, and WebKit draws nothing behind a pending one.
  const sheet = document.createElement("link");
  sheet.rel = "stylesheet";
  sheet.media = "not all";
  sheet.href = document.querySelector("link[data-styles]").href;
  const styles = arrived(sheet).then(() => { sheet.media = "all"; });
  document.head.appendChild(sheet);
  styles.catch(() => {});

  // As a script element does: an error inside goes to the window, and the next script still runs.
  window.__botRun = async (src) => {
    await bundles();
    const path = new URL(src, location.href).pathname;
    if (!files[path]) throw new Error("Could not load " + path);
    try { files[path].call(window); } catch (e) { reportError(e); }
  };
  // startup.js's own load(), and what it waits for before the panel's big scripts: the saved chat
  // on screen. A hidden page draws no frames.
  window.__botLoad = (tag, src) => (tag === "link" ? styles : window.__botRun(src));
  window.__botFrame = () => new Promise((resolve) => {
    if (document.hidden) { resolve(); return; }
    requestAnimationFrame(() => setTimeout(resolve, 0));
    setTimeout(resolve, 100);
  });

  // app.js keeps the last errors (lizardBot.errors) with places in the minified files. Put the
  // script's own name and line there, from the file's map: "src/panel/chat.js:6123:9".
  const maps = new Map();
  const PLACE = /https?:\/\/[^\s)]+?(\/b\/\w+\/[\w.-]+\.js):(\d+):(\d+)/g;
  const DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  function origin(map, line, column) {
    const section = map.sections.findLast((s) => s.offset.line <= line);
    if (!section) return null;
    let source = 0, from = 0, found = null;
    for (const [i, row] of section.map.mappings.split(";").entries()) {
      const wanted = i === line - section.offset.line;
      if (i > line - section.offset.line) break;
      let at = 0;
      for (const part of row ? row.split(",") : []) {
        const n = [];
        let value = 0, shift = 0;
        for (const c of part) {
          const d = DIGITS.indexOf(c);
          value += (d & 31) << shift;
          if (d & 32) { shift += 5; continue; }
          n.push(value & 1 ? -(value >> 1) : value >> 1);
          value = shift = 0;
        }
        at += n[0];
        if (n.length > 1) { source += n[1]; from += n[2]; }
        if (wanted && at <= column) found = [section.map.sources[source], from + 1];
      }
    }
    return found && found.join(":");
  }
  async function explain() {
    const KEY = "lizardBot.errors";
    try {
      const text = localStorage.getItem(KEY) || "";
      for (const [, path] of text.matchAll(PLACE)) {
        if (!maps.has(path)) maps.set(path, await fetch(path + ".map").then((r) => (r.ok ? r.json() : null)).catch(() => null));
      }
      const named = (localStorage.getItem(KEY) || "").replace(PLACE, (all, path, line, column) =>
        (maps.get(path) && origin(maps.get(path), line - 1, column - 1)) || all);
      localStorage.setItem(KEY, named);
    } catch (_) {}
  }
  let soon = 0;
  for (const kind of ["error", "unhandledrejection"]) addEventListener(kind, () => { clearTimeout(soon); soon = setTimeout(explain, 1000); });
})();
