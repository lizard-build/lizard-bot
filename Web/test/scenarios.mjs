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
  // Settings → Sandbox → Proxy: a wrong URL is refused with Lizard's reason, a right one is set on
  // the running sandbox (shown back without its password) and kept for the next sandbox.
  async proxy({ step, evaluate, waitFor, screenshot, sleep }) {
    const input = `document.querySelector(".bot-proxy-input")`;
    const enter = (v) => evaluate(`(() => { const i = ${input}; i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event("change")); })()`);
    await step("the Sandbox section has a Proxy field", async () => {
      await waitFor(`document.getElementById("panel-startup")?.hidden`, 20000);
      await sleep(2500);
      await evaluate(`document.getElementById("settings-btn").click()`);
      await sleep(600);
      // The tab with the Sandbox section.
      for (const name of await evaluate(`[...document.querySelectorAll(".settings-nav button, .settings-tabs button, [role=tab]")].map((b) => b.textContent.trim())`)) {
        await evaluate(`[...document.querySelectorAll(".settings-nav button, .settings-tabs button, [role=tab]")].find((b) => b.textContent.trim() === ${JSON.stringify(name)}).click()`);
        await sleep(300);
        if (await evaluate(`!!${input}`)) break;
      }
      await waitFor(`!!${input}`, 5000);
      await screenshot("proxy-empty");
      return await evaluate(`${input}.closest(".settings-section").querySelector(".settings-section-title").textContent`);
    });
    await step("a URL without a port is refused with Lizard's reason", async () => {
      await enter("http://user:pw@proxy.example.com");
      await waitFor(`document.querySelector(".bot-proxy-note").textContent.startsWith("Not saved")`, 5000);
      return await evaluate(`document.querySelector(".bot-proxy-note").textContent`);
    });
    await step("a proxy is set on the sandbox and shown without its password", async () => {
      await enter("http://user:secret@proxy.example.com:8080");
      await waitFor(`${input}.value === "http://user@proxy.example.com:8080"`, 5000);
      await screenshot("proxy-set");
      if (!(await evaluate(`window.__lizardCalls.includes("PUT /api/sandboxes/test-box/proxy")`))) throw new Error("no PUT");
      const kept = await evaluate(`new Promise((r) => chrome.storage.local.get("lizardBotProxy", (v) => r(v.lizardBotProxy)))`);
      if (kept !== "http://user:secret@proxy.example.com:8080") throw new Error("kept " + kept);
      return "kept for the next sandbox";
    });
    await step("a new sandbox gets the template, a workspace key and the proxy", async () => {
      const body = await evaluate(`globalThis.__STUDIO_CLOUD__.image(async () => ["desktop-camoufox", "lizard-bot"]).then((b) => JSON.stringify(b))`);
      if (body !== JSON.stringify({ template: "desktop-camoufox", sessionKeyScope: "workspace", proxy: "http://user:secret@proxy.example.com:8080" })) throw new Error(body);
      return body;
    });
    await step("empty turns it off", async () => {
      await enter("");
      await waitFor(`window.__lizardCalls.includes("DELETE /api/sandboxes/test-box/proxy")`, 5000);
      await waitFor(`document.querySelector(".bot-proxy-note").textContent.startsWith("No proxy")`, 5000);
      return "off";
    });
  },
  async desklists({ step, evaluate, waitFor, screenshot, sleep, key }) {
    await step("search sits left of the close button", async () => {
      await waitFor(`document.getElementById("panel-startup")?.hidden && !!document.querySelector(".chat-menu-head .desk-search")`, 20000);
      const order = await evaluate(`[...document.querySelector(".chat-menu-head").children].filter((e) => getComputedStyle(e).display !== "none").map((e) => e.className.split(" ").pop())`);
      if (order.slice(-2).join() !== "desk-search,desk-close") throw new Error(order.join());
      await evaluate(`document.querySelector(".desk-search").click()`);
      await waitFor(`!!document.querySelector(".phone-search") && !document.querySelector(".phone-search").hidden`, 5000);
      await evaluate(`document.querySelector(".phone-search-close").click()`);
      return order.join(" ");
    });
    const click = (key) => evaluate(`document.querySelector('.desk-nav [data-desk-tool="${key}"]').click()`);
    const expectList = (section, title) => waitFor(`
      document.querySelector(".phone-viewer:not([hidden]) .phone-viewer-title b")?.textContent === "${section}" &&
      document.querySelector(".phone-viewer-body.list .desk-list-item .phone-search-title")?.textContent === "${title}"`);
    const destination = () => evaluate(`(() => {
      const original = window.open;
      try {
        let url = "";
        window.open = (target) => { url = target; };
        document.querySelector(".desk-list-item").click();
        return url;
      } finally { window.open = original; }
    })()`);
    await step("workspace buttons are visible before either list loads", async () => {
      const items = await evaluate('[...document.querySelectorAll(".desk-nav > button")].filter(b => b.offsetWidth).map(b => b.textContent).join("|")');
      if (items !== "New chat|Files|Routines|Apps") throw Error(items);
      if (await evaluate('!!document.querySelector(".desk-nav [aria-expanded], .desk-nav [aria-controls]")')) throw Error("Unexpected dropdown");
      if (await evaluate('window.__lizardCalls.some(c => c.includes("sandbox-schedules") || c.endsWith("/services"))')) throw Error("Loaded inactive sections");
      await screenshot("desk-buttons");
    });
    await step("Routines opens the workspace schedule in the viewer and Escape closes it", async () => {
      await click("routines");
      await expectList("Routines", "Morning digest");
      if (await evaluate('document.querySelector(".desk-list-item .phone-search-sub").textContent !== "daily 9:00"')) throw Error("Missing schedule");
      if (await destination() !== "https://lizard.build/lizard-bot/lizard-bot") throw Error("Wrong project");
      await screenshot("desk-routines");
      await key("Escape");
      await waitFor('document.querySelector(".phone-viewer").hidden && !document.querySelector(".desk-list-item")');
    });
    await step("Apps uses the same viewer, skips other workspaces and closes on an outside click", async () => {
      await click("apps");
      await expectList("Apps", "todo-app");
      if (await evaluate('document.querySelectorAll(".desk-list-item").length !== 1 || window.__lizardCalls.some(c => c.endsWith("/p9/services"))')) throw Error("Other workspace");
      if (await destination() !== "https://todo-app-x1.onlizard.com") throw Error("Wrong app");
      await screenshot("desk-apps");
      await evaluate('document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))');
      await waitFor('document.querySelector(".phone-viewer").hidden && !document.querySelector(".desk-list-more")');
    });
    await step("network errors offer retry, and late results cannot replace a different section", async () => {
      await evaluate(`(() => {
        const original = window.fetch;
        let attempts = 0;
        window.fetch = async (url, ...args) => {
          if (String(url).endsWith("/p2/services")) {
            if (++attempts === 1) throw Error("Test offline");
            if (attempts === 2) await new Promise(r => { window.resumeApps = r; });
          }
          return original(url, ...args);
        };
      })()`);
      await click("apps");
      await waitFor('!!document.querySelector(".desk-list-note button")');
      await evaluate('document.querySelector(".desk-list-note button").click()');
      await waitFor("!!window.resumeApps");
      await click("routines");
      await expectList("Routines", "Morning digest");
      await evaluate("window.resumeApps()");
      await sleep(100);
      if (await evaluate('document.querySelector(".desk-list-item .phone-search-title").textContent !== "Morning digest"')) throw Error("Stale list");
      await click("apps");
      await expectList("Apps", "todo-app");
    });
    await step("opening Files clears the list and Back returns directly to chat", async () => {
      await click("files");
      await waitFor('document.querySelector(".phone-viewer-title b").textContent === "Files"');
      if (await evaluate('!!document.querySelector(".desk-list-item, .desk-list-more")')) throw Error("List leaked into Files");
      await evaluate('document.querySelector(".phone-viewer-back").click()');
      await waitFor('document.querySelector(".phone-viewer").hidden');
    });
  },
  // A sandbox from another image moves to desktop-camoufox once no chat runs: deleted, and the
  // app forgets it (cloud.js then makes the new one on the same volume).
  async move({ step, waitFor, evaluate }) {
    await step("the old sandbox is deleted and forgotten", async () => {
      await waitFor(`sessionStorage.getItem("__moved") === "1"`, 40000);
      await waitFor(`(() => { try { return !JSON.parse(sessionStorage.getItem("__bot_local")).studioCloud.sandboxId; } catch (_) { return false; } })()`, 15000);
      return "moved";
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
      await waitFor(`(window.__botMac || window.__botNative).calls.some((c) => c[0] === "openURL" && String(c[1].url).startsWith("https://lizard.build/oauth/authorize"))`, 15000);
      return await evaluate(`new URL((window.__botMac || window.__botNative).calls.find((c) => c[0] === "openURL")[1].url).searchParams.get("redirect_uri")`);
    });
  },
  // The real Lizard (run.mjs --live): sign-in, sandbox, host, a chat.
  async live({ step, evaluate, waitFor, screenshot, sleep, type, key }) {
    await step("the cloud comes up", async () => {
      await waitFor(`document.getElementById("panel-startup")?.hidden`, 30000);
      await waitFor(`((window.__botMac || window.__botNative).storage && true) && JSON.stringify((window.__botMac || window.__botNative).calls).includes("setupScript") || document.body.innerText.includes("Choose")`, 240000);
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
      await waitFor(`(window.__botMac || window.__botNative).calls.some(c => c[0] === "testDone")`, 120000);
      const done = await evaluate(`JSON.stringify((window.__botMac || window.__botNative).calls.find(c => c[0] === "testDone")[1])`);
      await screenshot("end");
      if (JSON.parse(done).failed) throw new Error(done);
      return done;
    });
  },
  async debug({ step, evaluate, waitFor, screenshot, sleep }) {
    await waitFor(`document.getElementById("panel-startup")?.hidden`, 20000);
    await sleep(4000);
    await step("state", async () => evaluate(`JSON.stringify({ session: (window.__botMac || window.__botNative).storage.session,
      status: ((window.__botMac || window.__botNative).calls.filter(c => c[0] === "cloudState").pop() || [])[1]?.status,
      chats: (window.__botMac || window.__botNative).storage.local.rkChatV2,
      starts: (window.__botMac || window.__botNative).calls.length })`));
  },
  async chat({ step, evaluate, waitFor, screenshot, sleep, type, key }) {
    await step("panel opens", async () => {
      await waitFor(`!document.getElementById("panel-startup") || document.getElementById("panel-startup").hidden`, 20000);
      return await screenshot("opened");
    });
    await step("connects to the host", async () => {
      await sleep(3000);
      await screenshot("connected");
      return await evaluate(`(window.__botMac || window.__botNative).calls.map(c => c[0]).join(",")`);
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
