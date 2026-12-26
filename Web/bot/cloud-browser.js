"use strict";
// The sandbox for the cloud browser (Camoufox, the desktop-camoufox template; the host serves it
// to Claude as the MCP server "camoufox") and the sandbox's proxy. Loaded after cloud.js and
// /bot/sandbox.js, on the Mac and on a phone.
//
//   template  a new sandbox starts from desktop-camoufox where the region has it (config.js).
//             A sandbox from another image moves to it once: when it is connected and no chat
//             runs, it is deleted and cloud.js makes the new one on the same volume (chats,
//             files and Claude's sign-in live there).
//   proxy     Settings → Computer → Proxy. Lizard sends every connection of the sandbox through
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
  // Settings → Computer: the Proxy row, in the place the page keeps for it (Web/pwa/settings.inc.js).
  // The page draws itself again on each change, so the row comes back each time.
  function mount(slot) {
    const row = document.createElement("div");
    row.className = "bot-set-row bot-proxy-row";
    row.innerHTML = '<span class="bot-set-main"><span class="bot-set-name">Proxy</span></span><input class="cloud-select bot-proxy-input" type="text" spellcheck="false" autocomplete="off" aria-label="Proxy" placeholder="http://user:pass@host:port">';
    const note = document.createElement("span");
    note.className = "bot-set-sub bot-proxy-note";
    note.textContent = "All traffic of the computer goes through it. Empty: none.";
    row.firstElementChild.append(note);
    slot.append(row);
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
        note.textContent = value ? "The computer goes out through this proxy now." : "No proxy: the computer goes out directly.";
      } catch (e) {
        note.textContent = "Not saved: " + (e?.message || e);
      }
      input.disabled = false;
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); input.blur(); } });
    input.addEventListener("change", save);
  }
  globalThis.__botProxy = { shown, set: setProxy, mount };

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
    console.log("[Lizard Crew] moving sandbox", id, "from", sb.template || "a snapshot", "to", TEMPLATE);
    await api("DELETE", `/api/sandboxes/${id}`).catch((e) => { if (e.status !== 404) throw e; });
    const st = (await get("studioCloud")) || {};
    await set({ studioCloud: { ...st, sandboxId: undefined, bridgeKey: undefined, host: undefined, hostVersion: undefined, error: undefined } });
    // A storage write that answers comes after the ones before it: all are saved when the page starts again.
    await call("storageSet", { area: "local", values: {}, removed: [] }).catch(() => {});
    location.reload();
  }
})();
