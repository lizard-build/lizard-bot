# Lizard Bot

**[Download for Mac →](https://github.com/lizard-build/lizard-bot/releases/latest/download/Lizard-Bot.zip)** (macOS 14 or later, Apple silicon and Intel)

A Mac app for Claude Code chats that run in your Lizard Studio cloud on Lizard (lizard.build), with tools that act on your Mac and its Chrome. Claude keeps working while the laptop sleeps; when you let it, it runs shell commands and AppleScript, sees the screen, clicks and types, copies files both ways and drives Chrome.

- One window for chats, plus Quick Ask: press ⌥Space anywhere for a floating prompt.
- The same cloud as the Lizard Studio Chrome extension: one sandbox, the same Claude sign-in. Chats the extension runs show up here too.
- No local agent. Nothing listens on your Mac; the app dials out to the sandbox.

## First run

1. Unzip and move **Lizard Bot** to Applications. The app is signed ad hoc, not notarized, so macOS blocks the first launch: open it once, then go to System Settings → Privacy & Security and click **Open Anyway**. Or run `xattr -dr com.apple.quarantine "/Applications/Lizard Bot.app"`.
2. Sign in with Lizard, or with an API key from lizard.build → Settings → API keys.
3. The app finds the cloud the extension made and wakes it. With an API key it can also make one from scratch.
4. The first connect installs the newest Lizard Studio host in the cloud. If an older one runs there later, a bar offers to update it.
5. For Chrome: View → Developer → **Allow JavaScript from Apple Events**, once.

macOS asks for Accessibility (mouse and keyboard), Screen Recording (screenshots) and Automation (AppleScript) the first time a tool needs them.

## How it works

```
Lizard Bot.app ──wss──► cloud-bridge.mjs (sandbox, port 8789)
  runs mac_* and browser_*        │
  ops on this Mac                 ▼
                       router daemon ◄── claude-host ◄── claude
                                              ▲
                      mcp-browser.mjs (servers `browser` and `mac`)
```

The host and the bridge come from [lizard-build/lizard-studio](https://github.com/lizard-build/lizard-studio) (`src/host`, see `docs/cloud-mode.md`). Lizard Bot speaks the same protocol the extension speaks. A chat it starts sends `device: "mac"` with `start`, and the host (v47 and up) then gives Claude a second MCP server, `mac`, next to `browser`. Its tools reach the app as `browser` frames with ops named `mac_<tool>`:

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

The `browser_*` tools keep their names and run through AppleScript in Chrome: tabs, page text, snapshot with refs, clicks, typing, navigation, screenshots. Console and network logs, dialogs and file uploads need the extension.

Only one client holds the cloud at a time. Opening Lizard Bot moves your cloud chats from the extension, and the extension's "Take back" moves them back. While the extension holds them, `mac_*` calls fail at once with a clear error.

## Safety

- Settings → Mac picks the rule: ask every time (default), ask only before actions, allow everything, or off.
- An ask in the chat shows what will run: Allow, Allow for This Chat, or Deny. When you already allowed the call in Claude's own ask, the app does not ask again. Copying a file from the Mac to the cloud always asks.
- An ask with no answer is refused after about three minutes.

## Build

On macOS 14 or later with Xcode 16:

```sh
swift test                    # StudioCore: protocol, transcript, PKCE
bash scripts/bundle.sh 0.1.0  # dist/Lizard Bot.app and dist/Lizard-Bot.zip
```

The Build workflow runs both on every push; a push to `main` also publishes a release. `StudioCore` is plain Foundation and builds on Linux too. `LiveBridgeTests` drives a real bridge, host and Claude when `STUDIO_TEST_BRIDGE` (a `ws://…/studio?k=…` URL) and `STUDIO_TEST_CWD` are set.

## Sign-in

- **Sign in with Lizard**: OAuth with PKCE through Lizard Studio's client, back to `http://127.0.0.1:47789/callback` (or ports 47790, 47791). Lizard matches redirect URIs exactly, so lizard-client lists them in `public/studio/oauth/client.json`.
- **API key**: only this kind of sign-in may create the cloud from scratch. A Lizard sign-in can use one the extension already made.

## Not built yet

- Developer ID signing, notarization and auto-update.
- Console and network logs, dialogs and file uploads in Chrome without the extension.
- Lizard Bot and the extension connected at once (the bridge serves one).

## License

MIT © Dragon Labs LLC. See [LICENSE](LICENSE).
