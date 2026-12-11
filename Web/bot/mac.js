"use strict";
// The Mac app's page, after Lizard Studio's scripts and Lizard Bot's worker:
//   - the sandbox the web app made is this app's too (/bot/sandbox.js);
//   - the host hears whether this window is on screen (clientState, as the web app says it), so a
//     reply that lands while the window is closed or behind other apps is pushed to the phone.
//     The app calls window.__botMacVisible(on) when that changes.
(function () {
  const native = window.__botNative;
  // A storage write that answers comes after the ones before it: the app has them all when the
  // page starts again (WebPanel.installScripts reads storage on every load).
  globalThis.__botSandbox.guard(async () => {
    await native.call("storageSet", { area: "local", values: {}, removed: [] }).catch(() => {});
    location.reload();
  });

  let hidden = false, bridge = null;
  const tell = () => { try { if (bridge?.readyState === 1) bridge.send(JSON.stringify({ type: "clientState", hidden })); } catch (_) {} };
  const RealWebSocket = window.WebSocket;
  window.WebSocket = class extends RealWebSocket {
    constructor(url, protocols) {
      super(url, protocols);
      if (!/\/bot\?/.test(String(url))) return;
      bridge = this;
      this.addEventListener("open", tell);
    }
  };
  window.__botMacVisible = (on) => { hidden = !on; tell(); };
})();
