"use strict";
// Lizard Bot's stand-in for Lizard Studio's background.js: the part of the worker a chat needs.
// session-runtime.js keeps the host connection and the chats; cloud.js signs in and keeps the
// sandbox. Browser and Mac tools go to the app (Chrome through AppleScript, the Mac directly)
// instead of chrome.debugger. No toolbar, page tools or side panel: this is a window.
(function () {
  const native = window.__botNative;

  // ---- browser and Mac tools: the host's `browser` frames, answered by the app -------------
  function createBotBrowser() {
    return {
      async handleBrowserOp(msg, reply) {
        let r;
        try { r = await native.call("browserOp", { op: msg.op, args: msg.args || {}, session: msg.session || null }); }
        catch (e) { r = { ok: false, error: String(e?.message || e) }; }
        reply({ type: "browserResult", bid: msg.bid, ok: !!r?.ok, data: r?.data ?? null, error: r?.error ?? null });
      },
      detachAllCdp() {},
      setContextTab() {},
    };
  }

  // ---- unread results and running chats (background.js, without the toolbar badge) --------
  const panelPorts = new Map();
  const unreadResults = new Map();
  let running = 0, serial = 0;
  const prefix = Date.now().toString(36);
  const activityMessage = () => ({ cmd: "sessionActivity", count: running, unread: [...unreadResults] });
  function publishActivity() {
    const message = activityMessage();
    for (const [port, windowId] of panelPorts) if (windowId != null) { try { port.postMessage(message); } catch (_) {} }
    native.call("activity", { running, unread: unreadResults.size }).catch(() => {});
  }
  function resultStatus(id, unread) {
    if (typeof id !== "string" || !id) return;
    if (unread) { unreadResults.set(id, prefix + "-" + ++serial); notifyDone(id); }
    else if (!unreadResults.delete(id)) return;
    publishActivity();
  }

  // A Mac tool the user allowed in Claude's own permission card runs without a second ask from
  // the app (DeviceGate.preApprove). The host port is watched here: its asks, and the answers,
  // given here or on a phone on the same host (its permissionCancel then says what it allowed).
  const connectHost = StudioCloud.connectHost;
  StudioCloud.connectHost = function () {
    const port = connectHost.apply(this, arguments);
    const asks = new Map();
    port.onMessage.addListener((msg) => {
      if (msg?.type === "permission" && String(msg.toolName || "").startsWith("mcp__mac__")) {
        asks.set(msg.requestId, { tool: msg.toolName, input: msg.input || {} });
      } else if (msg?.type === "permissionCancel") {
        const ask = asks.get(msg.requestId);
        asks.delete(msg.requestId);
        if (ask && msg.answered === "allow") {
          native.call("macApproved", { tool: ask.tool, input: msg.updatedInput || ask.input, session: msg.id || "", always: !!msg.always }).catch(() => {});
        }
      }
    });
    const post = port.postMessage.bind(port);
    port.postMessage = (msg) => {
      // Lizard Studio's host gives a chat the Mac tools only when it says so (Lizard Bot's own
      // host gives them to every chat).
      if (msg?.type === "start") msg = { ...msg, device: "mac" };
      if (msg?.type === "permissionResult" && asks.has(msg.requestId)) {
        const ask = asks.get(msg.requestId);
        asks.delete(msg.requestId);
        if (msg.behavior === "allow") {
          native.call("macApproved", { tool: ask.tool, input: msg.updatedInput || ask.input, session: msg.id || "",
            always: Array.isArray(msg.updatedPermissions) && msg.updatedPermissions.length > 0 }).catch(() => {});
        }
      }
      return post(msg);
    };
    return port;
  };

  // A turn that ended while the app was in the background: a notification with the chat's title.
  function notifyDone(id) {
    chrome.storage.local.get(["rkChatV2"], (d) => {
      const tab = (d?.rkChatV2?.tabs || []).find((t) => t.id === id);
      native.call("turnDone", { id, title: tab?.title || "Lizard Bot" }).catch(() => {});
    });
  }

  const prefsStore = StudioPrefsSync.createStore(chrome);
  const sessions = createStudioSessions({ chrome, prefsStore, createBrowser: createBotBrowser, resultStatus,
    activity(count) { running = count; publishActivity(); } });

  chrome.runtime.onConnect.addListener((port) => {
    if (sessions.connect(port)) return;
    if (port.name !== "rk-sidepanel") return;
    panelPorts.set(port, null);
    port.onMessage.addListener((msg) => {
      if (msg?.type === "resultRead") {
        if (typeof msg.token === "string" && unreadResults.get(msg.id) === msg.token) resultStatus(msg.id, false);
        return;
      }
      if (msg?.type !== "panelReady" || !Number.isInteger(msg.windowId)) return;
      panelPorts.set(port, msg.windowId);
      try { port.postMessage(activityMessage()); } catch (_) {}
    });
    port.onDisconnect.addListener(() => panelPorts.delete(port));
  });

  // Settings → Cloud and the setup screens ask the worker, which holds the Lizard sign-in.
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== "studioCloud") return;
    StudioCloud.handle(msg).then((result) => {
      if (result?.reset && !(StudioCloud.reconnectCloud && StudioCloud.reconnectCloud())) sessions.resetAll();
      native.call("cloudState", result?.state || null).catch(() => {});
      try { sendResponse(result); } catch (_) {}
    });
    return true;
  });

  window.__botWorker = { sessions, resultStatus };
})();
