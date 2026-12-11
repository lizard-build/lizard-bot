"use strict";
// The sandbox for the cloud browser (Camoufox, the desktop-camoufox template; the host serves it
// to Claude as the MCP server "camoufox") and the sandbox's proxy. Loaded after cloud.js and
// /bot/sandbox.js, on the Mac and on a phone.
//
//   template  a new sandbox starts from desktop-camoufox where the region has it (config.js).
//             A sandbox from another image moves to it once: when it is connected and no chat
//             runs, it is deleted and cloud.js makes the new one on the same volume (chats,
//             files and Claude's sign-in live there).
//   proxy     Settings → Sandbox → Proxy. Lizard sends every connection of the sandbox through
//             it (the VM's network, so nothing inside goes around it). Set on the running
//             sandbox at once (PUT /api/sandboxes/:id/proxy); kept here, with its password, for
//             the next sandbox this app makes (chrome.storage "lizardBotProxy"; the Mac app keeps
//             it in the Keychain). Lizard shows it back without the password.
(function () {
  const TEMPLATE = "desktop-camoufox";
  const KEY = "lizardBotProxy";
  const cloud = globalThis.__STUDIO_CLOUD__;
  const native = window.__botNative;
  const get = (k) => new Promise((r) => chrome.storage.local.get(k, (v) => r(v?.[k])));
  const set = (v) => new Promise((r) => chrome.storage.local.set(v, r));
  const remove = (k) => new Promise((r) => chrome.storage.local.remove(k, r));
  const api = (...a) => globalThis.StudioCloud._test.api(...a);
  const state = () => globalThis.StudioCloud?._test?.state || {};

  // ---- a new sandbox: the template's image, with the proxy ----------------------------------
  const image = cloud.image;
  cloud.image = async (call) => {
    const proxy = await get(KEY);
    return { ...(await image(call)), ...(proxy ? { proxy } : {}) };
  };

  // ---- the proxy ------------------------------------------------------------------------------
  async function shown() {
    const id = state().sandboxId;
    if (!id) return (await get(KEY)) ? "set" : "";
    const sb = await api("GET", `/api/sandboxes/${id}`).catch(() => null);
    return sb?.proxy || "";
  }
  async function setProxy(url) {
    url = String(url || "").trim();
    const id = state().sandboxId;
    if (id) {
      if (url) await api("PUT", `/api/sandboxes/${id}/proxy`, { proxy: url });
      else await api("DELETE", `/api/sandboxes/${id}/proxy`).catch((e) => { if (e.status !== 404) throw e; });
    }
    if (url) await set({ [KEY]: url });
    else await remove(KEY);
  }
  globalThis.__botProxy = { shown, set: setProxy };

  // Settings → Sandbox: a Proxy row before the section's buttons. The panel draws the tab again
  // on each visit, so the row comes back each time.
  function proxyRow() {
    const body = document.getElementById("settings-body");
    const section = body && [...body.querySelectorAll(".settings-section")]
      .find((x) => x.querySelector(".settings-section-title")?.textContent === "Sandbox");
    if (!section || section.querySelector(".bot-proxy-row")) return;
    const row = document.createElement("div");
    row.className = "settings-kv bot-proxy-row";
    row.innerHTML = '<span class="settings-kv-key">Proxy</span><span class="settings-kv-val"><input class="cloud-select bot-proxy-input" type="text" spellcheck="false" autocomplete="off" placeholder="http://user:pass@host:port"></span>';
    const note = document.createElement("p");
    note.className = "cloud-sub bot-proxy-note";
    note.textContent = "Every connection of the sandbox goes through it: the cloud browser, Claude, git. Empty: none.";
    const input = row.querySelector("input");
    let current = "";
    shown().then((v) => { current = v; if (document.activeElement !== input) input.value = v === "set" ? "" : v; }).catch(() => {});
    const save = async () => {
      const value = input.value.trim();
      // What Lizard shows back has no password: that text unchanged is no change.
      if (value === (current === "set" ? "" : current)) return;
      input.disabled = true;
      note.textContent = value ? "Setting the proxy…" : "Turning the proxy off…";
      try {
        await setProxy(value);
        current = await shown().catch(() => value);
        input.value = current === "set" ? "" : current;
        note.textContent = value ? "The sandbox goes out through this proxy now." : "No proxy: the sandbox goes out directly.";
      } catch (e) {
        note.textContent = "Not saved: " + (e?.message || e);
      }
      input.disabled = false;
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); input.blur(); } });
    input.addEventListener("change", save);
    const actions = section.querySelector(".cloud-actions");
    section.insertBefore(row, actions);
    section.insertBefore(note, actions);
  }
  new MutationObserver(proxyRow).observe(document.body, { childList: true, subtree: true });

  // ---- moving to the template -----------------------------------------------------------------
  let phase = "", running = 0, checked = false;
  const call = native.call.bind(native);
  native.call = (op, payload) => {
    if (op === "cloudState") { phase = payload?.status?.phase || phase; if (phase === "connected") maybeMove(); }
    if (op === "activity") running = Number(payload?.running) || 0;
    return call(op, payload);
  };
  async function maybeMove() {
    if (checked) return;
    checked = true;
    const id = state().sandboxId;
    if (!id) return;
    const sb = await api("GET", `/api/sandboxes/${id}`).catch(() => null);
    if (!sb || sb.template === TEMPLATE) return;
    const templates = await api("GET", `/api/sandbox-templates?region=${state().region || "us-east-1"}`).catch(() => []);
    if (!(Array.isArray(templates) && templates.includes(TEMPLATE))) return;
    // Never under a running reply: wait until every chat is idle for a while.
    for (let quiet = 0; quiet < 3;) {
      await new Promise((r) => setTimeout(r, 5000));
      quiet = running === 0 && phase === "connected" ? quiet + 1 : 0;
    }
    if (state().sandboxId !== id) return;
    console.log("[Lizard Bot] moving sandbox", id, "from", sb.template || "a snapshot", "to", TEMPLATE);
    await api("DELETE", `/api/sandboxes/${id}`).catch((e) => { if (e.status !== 404) throw e; });
    const st = (await get("studioCloud")) || {};
    await set({ studioCloud: { ...st, sandboxId: undefined, bridgeKey: undefined, host: undefined, hostVersion: undefined, error: undefined } });
    // A storage write that answers comes after the ones before it: all are saved when the page starts again.
    await call("storageSet", { area: "local", values: {}, removed: [] }).catch(() => {});
    location.reload();
  }
})();
