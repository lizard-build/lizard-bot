# Lizard Crew

**[Download for Mac →](https://github.com/lizard-build/lizard-crew/releases/latest/download/Lizard-Crew.zip)** (macOS 14 or later, Apple silicon and Intel) · **[In a browser or on a phone →](https://lizard-bot-os711.onlizard.com)** (a web app: iPhone with iOS 16.4 or later, Android)

Chat with Claude Code, ChatGPT, Grok or Gemini in your own sandbox on Lizard (lizard.build). Chats keep running while your laptop sleeps. With your permission, the app can run shell commands and AppleScript, see the screen, click and type, copy files both ways and drive Chrome.

- The window is Lizard Studio's own chat panel: the same chats, history, rewind, slash commands, bash mode, git, settings and cloud screens as the Chrome extension.
- ⌥Space anywhere brings the window up.
- Nothing runs on your Mac but the app, and nothing listens there except the sign-in redirect on 127.0.0.1 while you sign in: the app dials out to the sandbox.

The app was called Lizard Bot until 2026-12-27. Its bundle id, folders, storage keys, `lizard-bot-host` and the site's address keep the old name, so sign-ins, chats and macOS permissions carry over.

## First run

1. Unzip and move **Lizard Crew** to Applications. The app is signed ad hoc, not notarized, so macOS blocks the first launch: open it once, then go to System Settings → Privacy & Security and click **Open Anyway**. Or run `xattr -dr com.apple.quarantine "/Applications/Lizard Crew.app"`. If you have Lizard Bot, quit it completely (menu bar icon) and delete it first: Lizard Crew takes over its sign-in, chats and permissions.
2. Sign in with Google, GitHub or Lizard in the window: Google or GitHub makes your Lizard account if you have none. Then pick the computer. The page suggests Medium (4 vCPU, 8 GB), shows its price for a month by how much it works, and when it falls asleep. A new account starts the 7-day trial there.
3. The app finds or creates your sandbox (workspace and project "Lizard Crew", or "Lizard Bot" in accounts from before the new name; a 50 GB volume), installs the host and connects; the window shows each step. A sandbox it has to wake takes about 10 seconds.
4. Connect Claude, ChatGPT, Grok or Gemini while the computer starts. You can also do it later: on that project's Agents page on lizard.build, or from the card the first chat shows.
5. In a new chat, open **Harness** next to the folder and pick an agent. For Grok and Gemini, pick a model from the list the agent reports (Grok's have effort levels too). Every agent works without asking for permission: there is no mode to pick, and when an agent asks for a tool anyway, the host says yes. It waits only for an answer to a question it puts to you. To see a plan first, turn on **Plan** in the composer (⋯ → **Plan first** on a phone): the agent reads the project, and the host refuses its file edits until you say yes to the plan. ChatGPT has **Read only** there. The host tells Gemini to trust the chat's folder: without that, Gemini starts no Mac or browser tools. Use `/login` to enter a provider API key in the password field. For Grok you can also click **Sign in with Grok**: the card shows a link and a code, and you confirm them with your Grok account. The sandbox stores the key in a private file on the volume, and Grok's sign-in in its profile there. Only connect an account or key you can share with others who have access to that sandbox. The host also reads `XAI_API_KEY` or `GEMINI_API_KEY` from the project or environment.
6. To chat with an open model on your own GPU, open Settings → Models → **Add a model** and paste a Hugging Face link to a GGUF model. Pick the GPU and how long it may idle before it sleeps (the file is under **Advanced**), and connect a [Modal](https://modal.com/settings/tokens) token once. Then press **Chat** next to it, or pick **Pi** where you pick the agent. It wakes when you write to it, and Modal bills you only while it is awake. "My server" takes any address that speaks Anthropic's Messages API, or OpenAI's for ChatGPT chats. These chats run on [Pi](https://pi.dev), a small open-source agent that sends nothing home; it has files, commands, the Mac, Chrome, the cloud browser and your skills and CLAUDE.md. Hooks, subagents, plugins and MCP servers of your own work only in Claude Code: tick it under **Use in** in the model's settings, alone or next to Pi.
7. Settings → General shows the version. The app updates its part in the sandbox when no chat runs; **Update** does it when you ask. Claude Code, Codex, Grok, Gemini, Pi and Lizard CLI update themselves too, to the newest version that passed our tests.
8. For Chrome: View → Developer → **Allow JavaScript from Apple Events**, once.

macOS asks for Accessibility (mouse and keyboard), Screen Recording (screenshots) and Automation (AppleScript) the first time a tool needs them.

## How it works

```
Lizard Crew.app ─ web view: Lizard Studio's panel ──wss /bot──► lizard-bot-host serve (Rust, port 8790)
  (Swift)        + Web/bot (chrome.*, worker)                     │            │
  runs mac_* and browser_* ops on this Mac                         ▼            ▼
                                                          claude (one per chat)  unix socket
                                                                  │                 ▲
                                                                  └─ starts ── lizard-bot-host mcp --toolset mac|browser
```

Three parts, all in this repository:

- **The panel** (`Web/`). `Web/studio` is Lizard Studio's own chat panel and its worker scripts (`cloud.js`, `session-runtime.js`, `prefs-sync.js`), copied from lizard-build/lizard-studio by `scripts/sync-studio.sh` (`STUDIO_COMMIT` says which commit). `Web/bot` gives them what Chrome gives an extension: `shim.js` (the `chrome.*` calls), `worker.js` (what the extension's background script does for a chat) and `config.js` (the Lizard Crew cloud for `cloud.js`: its project, volume, image, host and port). `Web/pwa/build.sh` puts together the one site that phones, browsers and the Mac app's window all open: Studio's panel with Lizard Crew's files and the web app's layout, search and file viewer (`phone.css`, `phone.js`, `search.js`; on a computer the `lizard-desk` layout, like ChatGPT on the web).
- **The app** (`Sources/`, Swift). `LizardBot/Web` shows the web app's site (`https://lizard-bot-os711.onlizard.com`, or `LIZARD_BOT_SITE`) and gives that site alone `window.__botMac`: storage (the Lizard sign-in in the Keychain), links, the sign-in redirect, notifications and the Mac and Chrome tools (`LizardBot/Device`). The app carries no copy of the page: a change to `Web/` reaches the Mac once the site redeploys. `StudioCore` keeps the setup script and builds on Linux too.
- **The host** (`host/`, Rust with tokio and axum). One static binary that the app installs in the sandbox (`/workspace/.lizard-bot`) from the release of its own version. It speaks Lizard Studio's host protocol:
  - `serve`: the WebSocket for the app (`/bot?k=<key>`, the Mac app and phones at once: every app sees every chat's frames, a reply goes to the app that asked, Mac tools go to the Mac used last); one `claude` per chat with stream-json and Studio's arguments; permission asks; every chat's frames since its last prompt replayed to an app that reconnects; history in pages; rewind; slash commands, skills and plugins; bash mode and background shells; git branches and diffs; CLAUDE.md, hooks, MCP and plugin settings; the cloud's folders, files and stats; Remote Control; Claude sign-in and the agent logins from the Lizard project's Agents page. It pauses the sandbox after 30 idle minutes (Settings → Cloud), also while apps are open: they keep the chat on screen and wake it when you do something. It keeps a two-hour "pause, never delete" lifetime.
  - The cloud browser: where the sandbox has Camoufox (the `desktop-camoufox` template, which new sandboxes use; an older one moves to it once no chat runs), the host runs `cloud_browser.py` and gives every chat the MCP server `camoufox` on 127.0.0.1 (navigate, snapshot with refs, click, type, screenshot, tabs). The window is on the sandbox's desktop, with a profile that keeps sign-ins. Settings → Computer → Proxy sends all of the sandbox's traffic through a proxy (Lizard's sandbox proxy, set on the VM).
  - The user's own models (`own_models.rs`): a proxy on 127.0.0.1:8794 that a chat's `claude` talks to instead of Anthropic. It waits while a sleeping model wakes and keeps the provider's token out of the chats. `own_models/modal_server.py` puts llama.cpp and the weights on the user's Modal account; Modal ends the container after the idle time, so the model sleeps even when the sandbox is off. `node Web/test/pwa.mjs own --live` runs the whole path on a real GPU.
  - Bots (`bots/`, `docs/bots.md`): agents that stay, each with a name, a job, a memory, skills, a folder and one endless chat, on any of the five agents. Routines start them at a time, on a webhook or when a page changes; they write to each other, answer in groups and move tasks on the board (Kanban). Before the sandbox sleeps, the host sets an alarm for the next routine: a small Lizard sandbox whose schedule wakes this one. A webhook's address is a small app in the user's own project (`bots/relay`) that wakes it the same way. `node Web/test/bots.mjs` tests it on stand-ins for the agents, `node Web/test/pwa.mjs bots` and `sections` the screens.
  - Pi (`pi/`): `lizard-bot-host pi` stands in for `claude` in those chats, with the same arguments and the same stream-json, so the daemon and the panel treat both alike. It runs Pi in RPC mode (exact versions from `pi/package-lock.json`, installed in the state folder on first use, `PI_OFFLINE=1`) and keeps the chat's history in Claude Code's format, so a conversation can go on with Claude and come back. `rules.rs` decides which tool calls ask. `node Web/test/pi.mjs` tests it with the real Pi and a stand-in for the model.
  - The agents' versions (`agents.rs`): the Agents workflow looks for new releases of the five CLIs and of Lizard CLI every three hours, tries each with the real host (`Web/test/agents.mjs`) and puts what passes on a list in the release `agents`. Hosts read it at start and every three hours; a new version goes in beside the old one, and chats that run end on the old one. Lizard CLI takes the place of the old one, where `lizard upgrade` puts it too. A bad version is taken back with Actions → Agents → Run workflow, `drop` = `claude@2.1.359`.
  - `mcp`: the MCP servers `mac` and `browser` that Claude starts for each chat. A tool call goes to the daemon over a Unix socket, then to the app as a `browser` frame (`mac_<tool>` or a browser op); file copies move in chunks.

The app checks for `desktop-camoufox` first, then the `lizard-bot` template, a snapshot named `lizard-bot` in your account, and finally the `claude` template. The host starts Grok Build and Gemini CLI over ACP on the first message. When an image lacks the selected CLI, the host installs it in `~/.local` on the volume. The panel reads recent messages from disk without launching the agent.

Claude's tools on the Mac:

| Tool | What it does on the Mac |
|---|---|
| `shell` | `zsh -l -c` with a timeout; exit code, stdout, stderr |
| `applescript` | AppleScript or JavaScript for Automation through `osascript` |
| `screenshot` | a display or one app's window, as an image Claude sees |
| `click`, `drag`, `scroll`, `type`, `key` | mouse and keyboard, in the last screenshot's pixels |
| `open` | URLs, files and apps |
| `apps` | displays, running apps, visible windows |
| `clipboard` | read or write text |
| `file_get`, `file_put` | copy a file into the sandbox or back, up to 200 MB |

The `browser_*` tools run in Chrome through AppleScript: tabs, page text, snapshot with refs, clicks, typing, navigation, screenshots. There are no console or network logs.

When the app is not connected, these tools fail at once with a clear error and Claude goes on with what it can do in the sandbox.

The app keeps running without its window, so Claude reaches the Mac whenever you are logged in. It registers a launch agent (System Settings → General → Login Items & Extensions) that starts it in the menu bar at login and after a crash; closing the window or ⌘Q leaves it there. The menu bar icon pauses Mac access (for an hour or until you resume), shows the activity log (`~/Library/Logs/Lizard Bot/actions.log`: every Mac and browser action, how it was allowed, and whether it worked) and quits it completely. Deleting, `sudo`, system settings, sending, killing processes and piping a download into a shell always ask, whatever Settings → Mac says; only a yes in Claude's own ask for that very call (on any device) skips it.

## On a phone

Open https://lizard-bot-os711.onlizard.com in Safari (the product page), sign in, tap Share, then **Add to Home Screen**. It opens full screen from there, laid out like the ChatGPT app: one chat on screen, the chat list slides in from the left (☰), your messages sit in bubbles, the composer rides on the keyboard, and settings fill the screen. In the chat list, **Notifications** turns on a push when Claude finishes or asks for your OK while the app is closed.

It is the same panel and the same sandbox as the Mac app: sign in with the same Lizard account and the phone joins the sandbox the Mac made. Both stay connected. Each lists the chats made on the other (past ones when it connects, new ones as soon as their turn ends), and opening one picks the conversation up with every turn: the other app's idle `claude` for it gives way, so one conversation never runs in two. A chat on the phone can use the Mac's tools while the Mac app is open (Claude's ask shows on the phone); with only the phone connected, Claude works in the sandbox, which has its own Chrome.

How it is made (`Web/pwa`):

- `panel.html` is the Mac app's page plus the web app's manifest and icons. `app.js` answers what the Swift app answers on the Mac (`window.__botNative`): storage in IndexedDB, Lizard's sign-in by a redirect back to `/callback`, the setup script (`setup-script.js`, which installs the newest host release and never replaces a newer one), and the account's existing Lizard Crew sandbox before `cloud.js` would make a second one on the same volume. `phone.css` and `phone.js` fit the panel to a phone.
- The app opens from its own copy, without waiting for the server. `build.sh` gives every file it loads an address with its hash (`/b/<hash>/…`), kept for good, and puts the scripts in three files that `boot.js` runs in order. The page is kept for a week; `app.js` fetches the next build behind the running app and shows it when the app is idle or starts again. `heal.js` gets the new page when a kept page's files are gone. `lizardBot.errors` in localStorage names the script and line (`src/panel/chat.js:6123`, as in the built site). `node Web/test/delivery.mjs` tests all this with Caddy.
- `sw.js` keeps the build's files, fetches only the ones a new build changed, and shows the host's pushes. The host (`host/src/push.rs`) makes its own VAPID key on the volume, keeps the phones' subscriptions and sends Web Push (RFC 8291 and 8292) through curl when a turn ends or Claude asks while no app watches. The phone tells the host when it leaves the screen.
- `Dockerfile` and `Caddyfile`: `build.sh` puts the site together, Caddy serves it with a redirect for `/callback` and a strict CSP. `/` is the product page (`landing/`), `/flow/` the first run with made-up accounts, and `first-run/` the first run in the app: `first-run.js` draws it, `real.js` ties it to the account and the computer, `flow/demo.js` to the made-up ones. Lizard builds it from Lizard Git: workspace Lizard Internal Tools, project `lizard-bot-web`, service `lizard-bot`, repository `yura-build/lizard-bot` on Lizard Git. That repository is a copy: on every push to `main` the Build workflow's `lizard-git` job (`scripts/mirror-lizard-git.sh`, secret `LIZARD_GIT_TOKEN`) puts `main`'s files there as one commit, and the service redeploys when `Web/` changed. Change the code here, not there.
- Sign-in uses Lizard Studio's OAuth client, so `/callback` on this site must be in its redirect URIs (`public/studio/oauth/client.json` in lizard-build/lizard-client).

Test it as an iPhone in Chrome (390 × 844, touch, the notch's safe areas):

```sh
node Web/test/pwa.mjs harness   # Grok and Gemini with a local ACP fixture
node Web/test/pwa.mjs phone     # also: firstrun, sleep, signin, chat, together (the phone and the Mac on one host); site --origin https://lizard-bot-os711.onlizard.com
```

## The iPhone app

`ios/` is a native app around the same site. The screen comes from the site, so a push to main changes the app on every phone: it fetches the new build in the background and shows it the next time the app leaves the screen or starts. A new version through TestFlight is needed only when `ios/` itself changes.

The app adds what a web app on the Home Screen lacks: the Lizard sign-in in the Keychain, the system's sign-in sheet, Apple's notifications that open the chat, the share sheet for files, a New chat action on the icon, and no bar over the keyboard. The page finds it at `window.__botIOS` (Web/pwa/app.js); `ios/App/Panel.swift` answers.

Notifications: the host sends its usual Web Push to `ios/relay`, a small server with the Apple key. The message is encrypted for the phone; the relay and Apple cannot read it. It runs on Lizard as the service `lizard-crew-push`, at the address in `PUSH_RELAY` (Web/pwa/app.js). A push to main does not deploy it: run `lizard up -p lizard-bot-web -s lizard-crew-push` in `ios/relay` when that folder changes. Its key works only for the production app, so a debug build from Xcode gets no notifications.

On a Mac with Xcode 26 or later: `scripts/ios.sh test`, `scripts/ios.sh shot`, `scripts/ios.sh project` (then open `ios/LizardBot.xcodeproj`), `scripts/ios.sh testflight`.

## Safety

- In the sandbox, agents run commands and change files without asking. Give the sandbox only what you would give them.
- On your Mac, the app asks before a tool runs, as Lizard Crew → Settings (⌘,) → Mac says: ask every time (default), ask only before actions, ask only before what can't be undone (deleting files, sudo, sending), never ask, or off.
- The app's ask offers Allow, Allow for this chat, or Don't allow.
- An ask with no answer is refused after about three minutes.
- The sandbox sits in a workspace of its own, so no teammate can run commands in the box that reaches your Mac. The host's port needs Lizard's port token and the host's key; the MCP socket needs a token only Claude's MCP servers get.

## Build

The app, on macOS 14 or later with Xcode 16:

```sh
bash scripts/sync-studio.sh ../lizard-studio   # after a change in Lizard Studio's panel
swift test                    # StudioCore: setup script and the rest
bash scripts/bundle.sh 0.1.0  # dist/Lizard Crew.app and dist/Lizard-Crew.zip
```

The host, anywhere with Rust:

```sh
cd host
cargo test
cargo build --release --target x86_64-unknown-linux-musl
```

The panel test runs Lizard Studio's panel with Lizard Crew's worker against a local host and a fake `claude` (`Web/test/fake-claude.mjs`): it opens the panel, sends a prompt, opens the folder menu and the slash menu, runs a bash command, runs a tool `claude` asks about without showing a card, and reloads in the middle of a reply. In Chrome (any Chrome with `--remote-debugging-port=9333`):

```sh
(cd host && cargo build)
node Web/test/run.mjs chat      # also: reload, inapp
```

On a Mac the same steps run inside the app (`Web/test/in-app.mjs`, `LIZARD_BOT_PANEL_TEST`). The Build workflow runs both on every push (artifacts `panel-chrome` and `panel-mac`, with pictures), and a push to `main` publishes release `v0.1.<run>` with the app and the host.

## Not built yet

- Developer ID signing, notarization and auto-update.
- Console and network logs, dialogs and file uploads in Chrome (the app drives Chrome through AppleScript).
- A chat started on one app shows on the other in its history (once its first turn ends), not as an open tab with the turn running live.
- Tools on the phone itself (photos, location, files): a web app can't reach them in the background.

## License

MIT © Dragon Labs LLC. See [LICENSE](LICENSE).
