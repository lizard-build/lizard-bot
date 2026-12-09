"use strict";
// Lizard Bot's cloud, for Lizard Studio's cloud.js (globalThis.__STUDIO_CLOUD__): its own
// workspace and project "Lizard Bot", volume bot-data, and lizard-bot-host (the Rust host in
// host/) on port 8790 instead of the Studio host. Loaded before cloud.js.
(function () {
  const native = window.__botNative;
  // Settings → "Use my Lizard Studio cloud": Studio's own cloud (its project, volume, host and
  // setup) with the same sandbox, files, Claude sign-in and chats as Lizard Studio in the
  // browser. The app takes the host sandbox the account already runs, says it is the Mac app
  // (Mac tools, and the browser learns where its chats went), and each side adds the chats made
  // in the other to its history. One holds the cloud at a time.
  if (window.__botStudioCloud) {
    globalThis.__STUDIO_CLOUD__ = {
      client: "mac",
      cloudOnly: true,
      adoptHost: true,
      syncChats: true,
      browserLabel: "Cloud chats can use Chrome on this Mac",
      signInText: "Sign in with Lizard to use your Lizard Studio cloud: the same sandbox, files and chats as Lizard Studio in your browser. It works on this Mac and in its Chrome when you let it.",
    };
    return;
  }
  const REGION = "us-east-1";
  const IMAGE = "lizard-bot";
  globalThis.__STUDIO_CLOUD__ = {
    name: "Lizard Bot",
    volume: "bot-data",
    bridgePort: 8790,
    bridgePath: "/bot",
    client: "mac",
    cloudOnly: true,
    hostLabel: "Lizard Bot host",
    browserLabel: "Cloud chats can use Chrome on this Mac",
    signInText: "Sign in with Lizard to run your chats. A Lizard sandbox runs the agent; it works on this Mac and in its Chrome when you let it, and keeps working while your laptop sleeps.",
    // lizardStudio=host lets Lizard write the project's agent logins into it (POST /api/studio/agent-env):
    // Claude in the sandbox is signed in from the project's Agents page, as in Lizard Studio.
    metadata: { lizardStudio: "host", lizardBot: "host" },
    // The lizard-bot template (Chrome, Node, Python, Rust, the coding agents, the host) where the
    // region has it; else a ready snapshot named lizard-bot in the account; else claude.
    async image(api) {
      const templates = await api("GET", `/api/sandbox-templates?region=${REGION}`).catch(() => []);
      if ((Array.isArray(templates) ? templates : []).includes(IMAGE)) return { template: IMAGE };
      const snaps = await api("GET", "/api/sandbox-snapshots").catch(() => []);
      const mine = (Array.isArray(snaps) ? snaps : []).filter((s) => s?.name === IMAGE && s.region === REGION && ["ready", "warming"].includes(s.status));
      const pick = mine.find((s) => s.accountWide) || mine[0];
      return pick ? { snapshotId: pick.id } : { template: "claude" };
    },
    // The app's own script (CloudSetup.setupScript): installs lizard-bot-host of this app's
    // version on the volume, starts it, prints @@HOST@@ and @@KEY@@.
    setupScript: (id, api) => native.call("setupScript", { sandbox: id, api }),
  };
})();
