# Lizard Bot

**[Download for Mac →](https://github.com/lizard-build/lizard-bot/releases/latest/download/Lizard-Bot.zip)** (macOS 14 or later, Apple silicon and Intel)

A Mac app for Claude Code chats that run in your own sandbox on Lizard (lizard.build), with tools that act on your Mac and its Chrome. Claude keeps working while the laptop sleeps; when you let it, it runs shell commands and AppleScript, sees the screen, clicks and types, copies files both ways and drives Chrome.

- One window for chats, plus quick ask: press ⌥Space anywhere for a floating prompt.
- Nothing runs on your Mac but the app, and nothing listens there: the app dials out to the sandbox.

## First run

1. Unzip and move **Lizard Bot** to Applications. The app is signed ad hoc, not notarized, so macOS blocks the first launch: open it once, then go to System Settings → Privacy & Security and click **Open Anyway**. Or run `xattr -dr com.apple.quarantine "/Applications/Lizard Bot.app"`.
2. Sign in with Lizard, or with an API key from lizard.build → Settings → API keys.
3. The app finds or creates your sandbox (workspace and project "Lizard Bot", a Medium sandbox with a 50 GB volume), installs the host and connects. A sandbox it has to wake takes about 10 seconds.
4. The first chat asks you to sign in to Claude in the sandbox, once.
5. For Chrome: View → Developer → **Allow JavaScript from Apple Events**, once.

macOS asks for Accessibility (mouse and keyboard), Screen Recording (screenshots) and Automation (AppleScript) the first time a tool needs them.

## How it works

```
Lizard Bot.app (Swift) ──wss /bot──► lizard-bot-host serve (Rust, port 8790)
  runs mac_* and browser_*                │            │
  ops on this Mac                         ▼            ▼
                                 claude (one per chat)  unix socket
                                         │                 ▲
                                         └─ starts ── lizard-bot-host mcp --toolset mac|browser
```

Two halves, both in this repository:

- **The app** (`Sources/`, Swift with SwiftUI and AppKit). `StudioCore` holds the protocol, the chat model and the Lizard API and builds on Linux too; `LizardBot` is the Mac app.
- **The host** (`host/`, Rust with tokio and axum). One static binary, about 1.5 MB, that the app installs in the sandbox (`/workspace/.lizard-bot`) from the release of its own version:
  - `serve`: the WebSocket for the app (`/bot?k=<key>`, one client at a time), one `claude` process per chat driven with stream-json, Claude's permission asks, a replay of the running turn for an app that reconnects, history from Claude's session files, Claude sign-in, the model list, cloud folders and git clone. It pauses the sandbox after 30 idle minutes and keeps a two-hour "pause, never delete" lifetime.
  - `mcp`: the MCP servers `mac` and `browser` that Claude starts for each chat. A tool call goes to the daemon over a Unix socket, then to the app as a `browser` frame (`mac_<tool>` or a browser op); file copies move in chunks.

The sandbox starts from the `lizard-bot` template where the region has it: Chrome, Node, Python with uv, Rust, Claude Code, Codex, Gemini CLI, Grok and the host come with it, and the app copies that host instead of downloading it when the versions match. Until then the app uses a snapshot named `lizard-bot` from your account, if you made one, else the `claude` template.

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

## Safety

- Settings → Mac picks the rule: ask every time (default), ask only before actions, allow everything, or off.
- An ask in the chat shows what will run: Allow, Allow for this chat, or Deny. When you already allowed the call in Claude's own ask, the app does not ask again. Copying a file from the Mac to the cloud always asks.
- An ask with no answer is refused after about three minutes.
- The sandbox sits in a workspace of its own, so no teammate can run commands in the box that reaches your Mac. The host's port needs Lizard's port token and the host's key; the MCP socket needs a token only Claude's MCP servers get.

## Build

The app, on macOS 14 or later with Xcode 16:

```sh
swift test                    # StudioCore: protocol, transcript, PKCE, setup script
bash scripts/bundle.sh 0.1.0  # dist/Lizard Bot.app and dist/Lizard-Bot.zip
```

The host, anywhere with Rust:

```sh
cd host
cargo test
cargo build --release --target x86_64-unknown-linux-musl
```

Try a host by hand: put a key in a folder, run `lizard-bot-host serve --port 8790 --state <folder>`, and point `LiveBridgeTests` at it with `STUDIO_TEST_BRIDGE=ws://127.0.0.1:8790/bot?k=<key>` and `STUDIO_TEST_CWD=<folder for the chat>`: it runs a real chat with Claude and a Mac tool, then reads the history back.

The Build workflow does all of this on every push, takes screenshots of the app on the macOS runner (the `screenshot` artifact; `--demo` shows sample chats without signing in), and a push to `main` publishes release `v0.1.<run>` with both halves.

## Not built yet

- Developer ID signing, notarization and auto-update.
- Console and network logs, dialogs and file uploads in Chrome.
- More than one Mac connected at once (the newer one takes over).

## License

MIT © Dragon Labs LLC. See [LICENSE](LICENSE).
