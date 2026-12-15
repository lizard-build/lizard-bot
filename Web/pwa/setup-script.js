"use strict";
// The script that sets the host up in the sandbox, for the site (the Mac app's window and the
// phone; /bot/config.js uses it on both). It began as CloudSetup.setupScript
// (Sources/StudioCore/CloudSetup.swift), which only Swift tests and old app versions still use.
// The site has no version of its own, so it asks for the newest release, and it never replaces a
// newer host (the Mac app and the phone share this host).
(function () {
  const RELEASES = "https://github.com/lizard-build/lizard-bot/releases";
  const PORT = 8790;

  globalThis.__botSetupScript = function setupScript(sandbox, api) {
    if (!/^[A-Za-z0-9_.-]+$/.test(String(sandbox || ""))) throw new Error("bad sandbox id");
    const base = /^https:\/\/[A-Za-z0-9.-]+$/.test(String(api || "")) ? api : "https://lizard.build";
    return `set -e
case '${sandbox}' in ''|*[!A-Za-z0-9_.-]*) echo "bad sandbox id" >&2; exit 2 ;; esac
[ -d /workspace ] || { echo "No /workspace: the volume is not attached" >&2; exit 3; }
B=/workspace/.lizard-bot
mkdir -p "$B/bin" "$B/state" "$B/home"
chmod 700 "$B" "$B/state" "$B/home"
# What a new sandbox would lose lives on the volume: Claude's sign-in, chats and settings.
keep() {
  local home="$HOME/$1" vol="$B/home/$1"
  [ -L "$home" ] && [ "$(readlink "$home")" = "$vol" ] && return 0
  mkdir -p "$(dirname "$vol")" "$(dirname "$home")"
  if [ -e "$home" ] && [ ! -L "$home" ]; then if [ ! -e "$vol" ]; then mv "$home" "$vol"; else rm -rf "$home"; fi; fi
  if [ ! -e "$vol" ]; then if [ "$2" = dir ]; then mkdir -p "$vol"; else : > "$vol"; fi; fi
  rm -f "$home"; ln -s "$vol" "$home"
}
for d in .claude .config .ssh .local; do keep "$d" dir; done
# Preserve CLI logins and native session files when the sandbox changes.
# Keep an existing image-local profile intact if both copies already exist.
for d in .grok .gemini; do
  if [ ! -e "$HOME/$d" ] || [ ! -e "$B/home/$d" ]; then keep "$d" dir; fi
done
for f in .claude.json .gitconfig; do keep "$f" file; done
# Kept only once the volume has them (moved in from Lizard Studio, say): toolchains, npm, shell history.
for x in .cargo .rustup .npm .npmrc .bash_history .codex; do if [ -e "$B/home/$x" ]; then keep "$x" dir; fi; done
node -e 'const fs=require("fs"),f=process.argv[1];let j={};try{j=JSON.parse(fs.readFileSync(f,"utf8")||"{}")}catch{}
  j.hasCompletedOnboarding=true;j.bypassPermissionsModeAccepted=true;j.projects=j.projects||{};
  j.projects["/workspace"]={...(j.projects["/workspace"]||{}),hasTrustDialogAccepted:true};
  fs.writeFileSync(f,JSON.stringify(j,null,2))' "$HOME/.claude.json" 2>/dev/null || true
have=$(cat "$B/bin/.version" 2>/dev/null || true)
# The newest release; the one installed when GitHub can't be asked.
want=$(curl -fsSIL --retry 2 -m 30 -o /dev/null -w '%{url_effective}' '${RELEASES}/latest' 2>/dev/null | sed -n 's|.*/tag/v\\([0-9A-Za-z._-]*\\)$|\\1|p')
[ -n "$want" ] || want="$have"
[ -n "$want" ] || want=dev
# The Mac app and the phone's web app share this host: never go back to an older one.
older() { [ -z "$1" ] || [ "$1" = dev ] || { [ "$1" != "$2" ] && [ "$(printf '%s\\n%s\\n' "$1" "$2" | sort -V | head -1)" = "$1" ]; }; }
# The release, into the file given.
fetch_host() {
  # The lizard-bot template carries a host; use it when it is this version.
  if [ "$want" != dev ] && [ "$(cat /usr/local/share/lizard-bot-host.version 2>/dev/null)" = "$want" ]; then
    cp /usr/local/bin/lizard-bot-host "$1"
  elif [ "$want" != dev ]; then
    curl -fsSL --retry 3 -m 180 "${RELEASES}/download/v$want/lizard-bot-host-x86_64-linux" -o "$1" \\
      || curl -fsSL --retry 3 -m 180 '${RELEASES}/latest/download/lizard-bot-host-x86_64-linux' -o "$1"
  else
    curl -fsSL --retry 3 -m 180 '${RELEASES}/latest/download/lizard-bot-host-x86_64-linux' -o "$1"
  fi
  chmod 755 "$1"
}
# A host with turns running stays as it is: replacing it would stop them. The new one waits in
# lizard-bot-host.next and takes over when no turn runs (update-when-idle.sh), so a host that is
# always in use still gets each release.
busy() { curl -fsS -m 2 http://127.0.0.1:${PORT}/health 2>/dev/null | grep -q '"busy":[1-9]'; }
if [ ! -x "$B/bin/lizard-bot-host" ] || { older "$have" "$want" && ! busy; }; then
  fetch_host "$B/bin/lizard-bot-host.new"
  mv "$B/bin/lizard-bot-host.new" "$B/bin/lizard-bot-host"
  echo "$want" > "$B/bin/.version"
  rm -f "$B/bin/lizard-bot-host.next" "$B/bin/.next-version"
  pkill -f "[l]izard-bot-host serve" || true
elif older "$have" "$want" && [ "$(cat "$B/bin/.next-version" 2>/dev/null)" != "$want" ]; then
  fetch_host "$B/bin/lizard-bot-host.part" && mv "$B/bin/lizard-bot-host.part" "$B/bin/lizard-bot-host.next" && echo "$want" > "$B/bin/.next-version"
fi
if [ -x "$B/bin/lizard-bot-host.next" ] && ! pgrep -f "^lizard-bot-update" >/dev/null 2>&1; then
  cat > "$B/bin/update-when-idle.sh" <<'UPD'
B=$1; P=$2
for i in $(seq 1 5760); do
  sleep 30
  [ -x "$B/bin/lizard-bot-host.next" ] || exit 0
  curl -fsS -m 2 "http://127.0.0.1:$P/health" 2>/dev/null | grep -q '"busy":[1-9]' && continue
  mv "$B/bin/lizard-bot-host.next" "$B/bin/lizard-bot-host"
  mv "$B/bin/.next-version" "$B/bin/.version"
  pkill -f "[l]izard-bot-host serve" || true
  exit 0
done
UPD
  (setsid nohup bash -c 'exec -a lizard-bot-update bash "$0" "$1" "$2"' "$B/bin/update-when-idle.sh" "$B" ${PORT} >/dev/null 2>&1 </dev/null &)
fi
# Claude Code, where the image has none (desktop-camoufox): the native build in ~/.local, which
# lives on the volume, so the next sandbox has it too. npm's when that installer can't run.
export PATH="$HOME/.local/bin:$PATH"
if ! command -v claude >/dev/null 2>&1; then
  curl -fsSL -m 120 https://claude.ai/install.sh 2>/dev/null | bash >>"$B/state/claude-install.log" 2>&1 \
    || npm install -g @anthropic-ai/claude-code >>"$B/state/claude-install.log" 2>&1 || true
fi
# Codex (the ChatGPT chats): the image's falls behind, and its model list with it (no new
# models). The newest from npm goes to ~/.local, which lives on the volume, in the background.
if ! pgrep -f "npm install -g --prefix $HOME/.local @openai/codex" >/dev/null 2>&1; then
  (setsid nohup bash -c 'cw=$(npm view @openai/codex version 2>/dev/null); ch=$(codex --version 2>/dev/null | sed -n "s/^codex-cli //p");
    [ -n "$cw" ] && [ "$cw" != "$ch" ] && [ "$(printf "%s\\n%s\\n" "$ch" "$cw" | sort -V | tail -1)" = "$cw" ] && npm install -g --prefix "$HOME/.local" "@openai/codex@$cw"' \\
    >>"$B/state/codex-install.log" 2>&1 </dev/null &)
fi
[ -s "$B/state/key" ] || (umask 077; head -c 24 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\\n' > "$B/state/key")
node -e 'const fs=require("fs"),f=process.argv[1];let j={};try{j=JSON.parse(fs.readFileSync(f,"utf8"))}catch{}
  j.sandboxId=process.argv[2];j.api=process.argv[3];if(!Number.isFinite(j.idleMinutes))j.idleMinutes=30;
  fs.writeFileSync(f,JSON.stringify(j),{mode:0o600})' "$B/state/config.json" '${sandbox}' '${base}'
if ! pgrep -f "^lizard-bot-loop" >/dev/null 2>&1; then
  (cd /workspace; IS_SANDBOX=1 setsid nohup bash -c 'exec -a lizard-bot-loop bash -c "while true; do \\"\\$0\\" serve --port ${PORT} --state \\"\\$1\\"; sleep 2; done" "$0" "$1"' "$B/bin/lizard-bot-host" "$B/state" >>"$B/state/loop.out" 2>&1 </dev/null &)
fi
for i in $(seq 1 100); do curl -fsS -m 1 http://127.0.0.1:${PORT}/health >/dev/null 2>&1 && break; sleep 0.1; done
curl -fsS -m 2 http://127.0.0.1:${PORT}/health >/dev/null || { echo "The Lizard Bot host did not start" >&2; tail -5 "$B/state/loop.out" >&2 || true; exit 4; }
printf '@@HOST@@%s\\n' "$(cat "$B/bin/.version" 2>/dev/null || echo "$want")"
printf '@@KEY@@%s\\n' "$(cat "$B/state/key")"
`;
  };
})();
