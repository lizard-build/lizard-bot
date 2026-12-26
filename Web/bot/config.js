"use strict";
// Lizard Crew's cloud, for Lizard Studio's cloud.js (globalThis.__STUDIO_CLOUD__): its own
// workspace and project "Lizard Crew", volume bot-data, and lizard-bot-host (the Rust host in
// host/) on port 8790 instead of the Studio host. Loaded before cloud.js.
(function () {
  const native = window.__botNative;
  const REGION = "us-east-1";
  const IMAGE = "lizard-bot";
  // The cloud browser's template (Camoufox on a desktop; /bot/cloud-browser.js, the host's
  // cloud_browser.rs). The setup script adds Claude Code, which it lacks.
  const BROWSER_IMAGE = "desktop-camoufox";
  // desktop-camoufox where the region has it; else the lizard-bot template (Chrome, Node, Python,
  // Rust, the coding agents, the host); else a ready snapshot named lizard-bot in the account;
  // else claude.
  async function pickImage(api) {
    const templates = await api("GET", `/api/sandbox-templates?region=${REGION}`).catch(() => []);
    if ((Array.isArray(templates) ? templates : []).includes(BROWSER_IMAGE)) return { template: BROWSER_IMAGE };
    if ((Array.isArray(templates) ? templates : []).includes(IMAGE)) return { template: IMAGE };
    const snaps = await api("GET", "/api/sandbox-snapshots").catch(() => []);
    const mine = (Array.isArray(snaps) ? snaps : []).filter((s) => s?.name === IMAGE && s.region === REGION && ["ready", "warming"].includes(s.status));
    const pick = mine.find((s) => s.accountWide) || mine[0];
    return pick ? { snapshotId: pick.id } : { template: "claude" };
  }
  globalThis.__STUDIO_CLOUD__ = {
    name: "Lizard Crew",
    volume: "bot-data",
    bridgePort: 8790,
    bridgePath: "/bot",
    client: "mac",
    cloudOnly: true,
    hostLabel: "Lizard Crew host",
    browserLabel: "Cloud chats can use Chrome on this Mac",
    signInText: "Sign in with Lizard to run your chats. A Lizard sandbox runs the agent; it works on this Mac and in its Chrome when you let it, and keeps working while your laptop sleeps.",
    // lizardStudio=host lets Lizard write the project's agent logins into it (POST /api/studio/agent-env):
    // Claude in the sandbox is signed in from the project's Agents page, as in Lizard Studio.
    metadata: { lizardStudio: "host", lizardBot: "host" },
    // The image (pickImage). The sandbox's own Lizard key reaches the whole workspace, so the agent
    // can make projects (apps) next to its own (sessionKeyScope, Lizard platform #178).
    async image(api) {
      return { ...(await pickImage(api)), sessionKeyScope: "workspace" };
    },
    // The site's script (/pwa/setup-script.js, the same on the Mac and a phone): installs the
    // newest lizard-bot-host on the volume, starts it, prints @@HOST@@ and @@KEY@@. The app's
    // own (CloudSetup.setupScript) where the page has no such script.
    async setupScript(id, api) {
      if (!globalThis.__botSetupScript) return native.call("setupScript", { sandbox: id, api });
      const { studioCloud: state } = await chrome.storage.local.get("studioCloud");
      return globalThis.__botSetupScript(id, api, {
        workspace: state?.workspaceName, project: state?.projectName, workspaceId: state?.workspaceId, projectId: state?.projectId,
      });
    },
  };
})();
