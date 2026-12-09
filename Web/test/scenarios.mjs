// What the panel test does (run.mjs): each scenario drives the page and checks it.
export default {
  // Settings → Claude reads and writes the sandbox's CLAUDE.md through the host.
  async claudemd({ step, evaluate, waitFor, screenshot, sleep }) {
    await step("CLAUDE.md loads and saves", async () => {
      await waitFor(`document.getElementById("panel-startup")?.hidden`, 20000);
      await sleep(2500);
      await evaluate(`document.getElementById("settings-btn").click()`);
      await sleep(600);
      await evaluate(`[...document.querySelectorAll("[role=tab], .settings-nav button, .settings-tabs button")].find((b) => b.textContent.trim() === "Claude").click()`);
      await waitFor(`!document.querySelector(".settings-body, .settings")?.innerText.includes("Loading")`, 15000);
      await screenshot("claude-md");
      return await evaluate(`(document.querySelector("textarea.settings-editor, .settings textarea, textarea[spellcheck=false]") || {}).value ?? "no editor"`);
    });
  },
  // A look at the chat list and every settings section, signed in (pictures for a person to check).
  async tour({ step, evaluate, waitFor, screenshot, sleep }) {
    await step("chat list", async () => {
      await waitFor(`document.getElementById("panel-startup")?.hidden`, 20000);
      await sleep(2500);
      await evaluate(`document.querySelector(".chat-menu-btn, #chat-menu-btn, [title*='chats' i], [aria-label*='chats' i]")?.click()`);
      await sleep(800);
      return await screenshot("menu");
    });
    await step("settings", async () => {
      await evaluate(`document.getElementById("settings-btn").click()`);
      await sleep(1200);
      await screenshot("settings");
      const tabs = await evaluate(`[...document.querySelectorAll(".settings-nav button, .settings-tabs button, [role=tab]")].map((b) => b.textContent.trim()).filter(Boolean)`);
      for (let i = 0; i < tabs.length; i++) {
        await evaluate(`[...document.querySelectorAll(".settings-nav button, .settings-tabs button, [role=tab]")][${i}].click()`);
        await sleep(700);
        await screenshot("settings-" + tabs[i].replace(/\W+/g, "-").toLowerCase());
      }
      return tabs.join(", ");
    });
  },
  // A first start, not signed in to Lizard: the cloud's sign-in, never the extension's install steps.
  async signedout({ step, evaluate, waitFor, screenshot, sleep }) {
    await step("the first screen is the cloud's sign-in", async () => {
      await waitFor(`document.getElementById("panel-startup")?.hidden`, 20000);
      await waitFor(`document.body.innerText.includes("Sign in with Lizard")`, 15000);
      await sleep(1500);
      await screenshot("signed-out");
      const text = await evaluate(`document.body.innerText`);
      for (const bad of ["Install extension", "Install agent", "lizard-studio-host", "Connect your agent", "this browser"]) {
        if (text.includes(bad)) throw new Error("shows " + JSON.stringify(bad));
      }
      return "ok";
    });
    await step("Sign in with Lizard opens Lizard's sign-in page", async () => {
      await evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent.includes("Sign in with Lizard")).click()`);
      await waitFor(`window.__botNative.calls.some((c) => c[0] === "openURL" && String(c[1].url).startsWith("https://lizard.build/oauth/authorize"))`, 15000);
      return await evaluate(`new URL(window.__botNative.calls.find((c) => c[0] === "openURL")[1].url).searchParams.get("redirect_uri")`);
    });
  },
  // The real Lizard (run.mjs --live): sign-in, sandbox, host, a chat.
  async live({ step, evaluate, waitFor, screenshot, sleep, type, key }) {
    await step("the cloud comes up", async () => {
      await waitFor(`document.getElementById("panel-startup")?.hidden`, 30000);
      await waitFor(`(window.__botNative.storage && true) && JSON.stringify(window.__botNative.calls).includes("setupScript") || document.body.innerText.includes("Choose")`, 240000);
      await screenshot("setup");
      await waitFor(`(() => { try { return JSON.parse(sessionStorage.getItem("__bot_live")).studioCloud.hostVersion; } catch (_) { return false; } })()`, 300000);
      await sleep(8000);
      await screenshot("connected");
      return await evaluate(`JSON.stringify((({ sandboxId, hostVersion, size, projectId }) => ({ sandboxId, hostVersion, size, projectId }))(JSON.parse(sessionStorage.getItem("__bot_live")).studioCloud))`);
    });
    await step("a chat starts in the cloud", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("Reply with exactly: lizard bot live ok");
      await key("Enter");
      // The answer, Claude's sign-in card, or the panel's own sign-in gate: whichever comes.
      const answer = `(() => { const t = document.body.innerText;
        const said = [...document.querySelectorAll(".assistant-stream, .assistant-body")].map((n) => n.textContent).join(" ");
        if (/lizard bot live ok/i.test(said)) return "Claude answered";
        if (/Claude isn.t signed in|Not logged in/i.test(t)) return "Claude asks to sign in";
        if (/Sign in with Lizard/.test(t)) return "signed out of Lizard";
        return ""; })()`;
      await waitFor(answer, 180000);
      await sleep(3000);
      await screenshot("chat");
      const what = await evaluate(answer);
      if (what === "signed out of Lizard") throw new Error(what);
      return what;
    });
  },
  // ChatGPT (Codex) as the chat's agent, against the fake codex app-server.
  async chatgpt({ step, evaluate, waitFor, screenshot, sleep, type, key }) {
    await step("panel opens", async () => {
      await waitFor(`document.getElementById("panel-startup")?.hidden`, 20000);
      await sleep(2500);
    });
    await step("the agent picker switches the chat to ChatGPT", async () => {
      await evaluate(`document.getElementById("harness-btn").click()`);
      await waitFor(`[...document.querySelectorAll("#harness-menu *")].some(e => e.textContent.trim() === "ChatGPT")`, 10000);
      await screenshot("agents");
      await evaluate(`[...document.querySelectorAll("#harness-menu button, #harness-menu [role=menuitem], #harness-menu .branch-item")].find(e => e.textContent.includes("ChatGPT")).click()`);
      await waitFor(`document.getElementById("harness-btn").textContent.includes("ChatGPT")`, 10000);
    });
    await step("ChatGPT answers", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("hello codex");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("Hello!")`, 30000);
      await sleep(800);
      return await screenshot("chatgpt-replied");
    });
    await step("ChatGPT asks before a command and runs it when allowed", async () => {
      await type("run something");
      await key("Enter");
      const yes = `[...document.querySelectorAll("*")].filter(e => /(^|[^0-9])1\\.\\s*Yes/.test(e.textContent.trim()) && e.children.length < 4).pop()`;
      await waitFor(yes, 30000);
      await screenshot("chatgpt-asked");
      await evaluate(`${yes}.click()`);
      await sleep(2000);
      return await screenshot("chatgpt-ran");
    });
  },
  // A reload in the middle of a turn: the host replays the turn so far and the rest follows.
  async reload({ step, evaluate, waitFor, screenshot, sleep, type, key, cdp }) {
    await step("panel opens", async () => {
      await waitFor(`document.getElementById("panel-startup")?.hidden`, 20000);
      await sleep(2500);
    });
    await step("a reply survives a reload in the middle of the turn", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("give me a slow answer");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("one word at a time")`, 20000);
      await cdp("Page.reload");
      await sleep(1500);
      await waitFor(`document.getElementById("panel-startup")?.hidden`, 20000);
      await waitFor(`document.body.innerText.includes("ends with the word done")`, 30000);
      await sleep(500);
      const text = await evaluate(`document.body.innerText`);
      if ((text.match(/one word at a time/g) || []).length !== 1) throw new Error("the reply shows twice or not at all");
      return await screenshot("after-reload");
    });
  },
  // The page runs in-app.mjs's steps itself; this waits for its testDone.
  async inapp({ step, evaluate, waitFor, screenshot }) {
    await step("in-app steps", async () => {
      await waitFor(`window.__botNative.calls.some(c => c[0] === "testDone")`, 120000);
      const done = await evaluate(`JSON.stringify(window.__botNative.calls.find(c => c[0] === "testDone")[1])`);
      await screenshot("end");
      if (JSON.parse(done).failed) throw new Error(done);
      return done;
    });
  },
  async debug({ step, evaluate, waitFor, screenshot, sleep }) {
    await waitFor(`document.getElementById("panel-startup")?.hidden`, 20000);
    await sleep(4000);
    await step("state", async () => evaluate(`JSON.stringify({ session: window.__botNative.storage.session,
      status: (window.__botNative.calls.filter(c => c[0] === "cloudState").pop() || [])[1]?.status,
      chats: window.__botNative.storage.local.rkChatV2,
      starts: window.__botNative.calls.length })`));
  },
  // Settings → "Use my Lizard Studio cloud", on Lizard Studio's own host (run.mjs studio): the app
  // takes the Studio sandbox the account runs, lists the chats made in Lizard Studio, and its
  // chats get the Mac tools.
  async studio({ step, evaluate, waitFor, screenshot, sleep, type, key, processes, studioState, readFile }) {
    const stored = `(() => { try { return JSON.parse(sessionStorage.getItem("__bot_local")) || {}; } catch (_) { return {}; } })()`;
    await step("takes the Studio sandbox, makes none", async () => {
      await waitFor(`!document.getElementById("panel-startup") || document.getElementById("panel-startup").hidden`, 20000);
      await waitFor(`${stored}.studioCloud?.hostVersion === "1.0.85"`, 30000);
      const calls = await evaluate(`window.__lizardCalls`);
      if (calls.includes("POST /api/sandboxes")) throw new Error("created a sandbox");
      const { sandboxId, projectId, workspaceSlug } = await evaluate(`${stored}.studioCloud`);
      if (sandboxId !== "studio-box" || projectId !== "p-studio") throw new Error(JSON.stringify({ sandboxId, projectId }));
      await sleep(2500);
      await screenshot("connected");
      return `${sandboxId} in ${workspaceSlug}`;
    });
    await step("the chat made in Lizard Studio is in the list", async () => {
      await waitFor(`(${stored}.rkChatV2?.history || []).some((h) => h.sessionId === "s-from-studio" && h.where === "cloud")`, 20000);
      await waitFor(`document.body.innerText.includes("Fix the login page")`, 10000);
      await screenshot("history");
      return JSON.parse(studioState()).sharedWithMac ? "bridge knows Lizard Bot uses this cloud" : "";
    });
    await step("a new chat gets the Mac tools", async () => {
      // A folder first. With no /workspace (CI) the panel has already opened its folder menu,
      // and a click on the chip would close it.
      await sleep(1000);
      await evaluate(`document.querySelector(".cloud-menu") || document.getElementById("folder-btn").click()`);
      await waitFor(`document.body.innerText.includes("demo-app")`, 15000);
      await evaluate(`[...document.querySelectorAll("*")].filter((e) => e.textContent.trim() === "demo-app").pop().click()`);
      await sleep(500);
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("hello from the test");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("test reply from the fake Claude")`, 30000);
      // The host passes its MCP servers in a file (--mcp-config <path>).
      const claude = processes().split("\n").find((l) => /^\S*node \S*fake-claude\.mjs .*--mcp-config /.test(l));
      if (!claude) throw new Error("no claude running");
      const servers = Object.keys(JSON.parse(readFile(/--mcp-config (\S+)/.exec(claude)[1])).mcpServers);
      if (!servers.includes("mac")) throw new Error("MCP servers: " + servers.join(", "));
      await sleep(800);
      return await screenshot("replied");
    });
    await step("opening the Studio chat shows its history", async () => {
      await evaluate(`[...document.querySelectorAll(".chat-menu-row, [class*=chat-menu] [class*=row]")].find((r) => r.textContent.includes("Fix the login page")).click()`);
      await waitFor(`document.body.innerText.includes("Fixed it in Lizard Studio.")`, 20000);
      await sleep(800);
      return await screenshot("studio-chat");
    });
  },
  async chat({ step, evaluate, waitFor, screenshot, sleep, type, key }) {
    await step("panel opens", async () => {
      await waitFor(`!document.getElementById("panel-startup") || document.getElementById("panel-startup").hidden`, 20000);
      return await screenshot("opened");
    });
    await step("connects to the host", async () => {
      await sleep(3000);
      await screenshot("connected");
      return await evaluate(`window.__botNative.calls.map(c => c[0]).join(",")`);
    });
    await step("the folder menu lists the cloud's folders", async () => {
      await evaluate(`document.getElementById("folder-btn").click()`);
      await waitFor(`document.body.innerText.includes("demo-app")`, 15000);
      await screenshot("folders");
      await key("Escape");
      await evaluate(`document.body.click()`);
      await sleep(300);
    });
    await step("sends a prompt and streams the reply", async () => {
      await evaluate(`document.querySelector("textarea, [contenteditable=true]").focus()`);
      await type("hello from the test");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("test reply from the fake Claude")`, 30000);
      await sleep(800);
      return await screenshot("replied");
    });
    await step("slash commands come from the host", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("/");
      await waitFor(`!document.getElementById("slash-menu").classList.contains("hidden") && document.getElementById("slash-menu").innerText.includes("review")`, 15000);
      await screenshot("slash");
      await key("Backspace");
      await evaluate(`(() => { const t = document.querySelector("textarea"); t.value = ""; t.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    });
    await step("bash mode runs a command in the sandbox", async () => {
      await evaluate(`document.querySelector("textarea").focus()`);
      await type("!");
      await waitFor(`!document.getElementById("bash-pill").classList.contains("hidden")`, 10000);
      await type("echo bash-$((40+2))");
      await key("Enter");
      await waitFor(`document.body.innerText.includes("bash-42")`, 20000);
      await sleep(500);
      await screenshot("bash");
      await evaluate(`document.getElementById("bash-pill").click()`);
    });
    await step("asks before a tool and runs it when allowed", async () => {
      await type("please run it");
      await key("Enter");
      const yes = `[...document.querySelectorAll("*")].filter(e => /(^|[^0-9])1\\.\\s*Yes\\s*$/.test(e.textContent.trim())).pop()`;
      await waitFor(yes, 30000);
      await screenshot("asked");
      await evaluate(`${yes}.click()`);
      await waitFor(`document.body.innerText.includes("The command printed hello")`, 30000);
      await sleep(800);
      return await screenshot("tool-ran");
    });
  },
};
