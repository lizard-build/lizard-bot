"use strict";
// The script that sets the host up in the sandbox, for the site (the Mac app's window and the
// phone; /bot/config.js uses it on both). It began as CloudSetup.setupScript
// (Sources/StudioCore/CloudSetup.swift), which only Swift tests and old app versions still use.
// The site has no version of its own, so it asks for the newest release, and it never replaces a
// newer host (the Mac app and the phone share this host).
(function () {
  const RELEASES = "https://github.com/lizard-build/lizard-crew/releases";
  const PORT = 8790;

  // names: the workspace and project as the account has them, and their ids, for what the host
  // tells the agents (briefing.rs). Without them config.json keeps the ones it has.
  globalThis.__botSetupScript = function setupScript(sandbox, api, names) {
    const id = (s) => (/^[A-Za-z0-9_-]{1,80}$/.test(s || "") ? s : "");
    const word = (s) => (/^[^"'`$\\\p{Cc}]{1,80}$/u.test(s || "") ? s : "");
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
# The host's loop: at once after a host that ran (an update), a moment after one that fails to start.
cat > "$B/bin/host-loop.sh.new" <<'LOOP'
B=$1; P=$2
while true; do
  s=$SECONDS
  "$B/bin/lizard-bot-host" serve --port "$P" --state "$B/state"
  [ $((SECONDS - s)) -gt 10 ] || sleep 2
done
LOOP
mv "$B/bin/host-loop.sh.new" "$B/bin/host-loop.sh"
# Everything that asks the internet, in a script of its own: with a host installed it runs behind
# the apps' connection (a sandbox that wakes answers with the host it slept with).
#   install   no host yet: the newest one, waited for
#   update    a newer host, when no turn runs
#   idle      waits until no turn runs, then swaps the host
#   now       swaps the host at once, whatever runs (Settings → General → Update)
cat > "$B/bin/update.sh.new" <<'UPD'
B=$1; P=$2
export PATH="$HOME/.local/bin:$PATH"
# The Mac app and the phone's web app share this host: never go back to an older one.
older() { [ -z "$1" ] || [ "$1" = dev ] || { [ "$1" != "$2" ] && [ "$(printf '%s\\n%s\\n' "$1" "$2" | sort -V | head -1)" = "$1" ]; }; }
busy() { curl -fsS -m 2 "http://127.0.0.1:$P/health" 2>/dev/null | grep -q '"busy":[1-9]'; }
# The release, into the file given.
fetch_host() {
  # The lizard-bot template carries a host; use it when it is this version.
  if [ "$want" != dev ] && [ "$(cat /usr/local/share/lizard-bot-host.version 2>/dev/null)" = "$want" ]; then
    cp /usr/local/bin/lizard-bot-host "$1"
  else
    { [ "$want" != dev ] && curl -fsSL --retry 3 -m 180 "${RELEASES}/download/v$want/lizard-bot-host-x86_64-linux" -o "$1"; } \\
      || curl -fsSL --retry 3 -m 180 '${RELEASES}/latest/download/lizard-bot-host-x86_64-linux' -o "$1"
  fi && chmod 755 "$1"
}
# The new host in place of the old one. The loop goes first: an older one waits 2 s before each start.
swap() {
  [ -x "$B/bin/lizard-bot-host.next" ] || return 0
  # Two may come at once (the wait for idle and Settings' Update): the second finds nothing to do.
  mv "$B/bin/lizard-bot-host.next" "$B/bin/lizard-bot-host" 2>/dev/null || return 0
  mv "$B/bin/.next-version" "$B/bin/.version"
  pkill -f "^lizard-bot-loop" || true
  pkill -f "[l]izard-bot-host serve" || true
  for i in $(seq 1 40); do pgrep -f "[l]izard-bot-host serve" >/dev/null || break; sleep 0.05; done
  # In a subshell of its own, with only the loop behind it: "cd && loop &" left a copy of this
  # script, under its name, waiting for the loop for good.
  (cd /workspace; IS_SANDBOX=1 setsid nohup bash -c 'exec -a lizard-bot-loop bash "$0" "$1" "$2"' "$B/bin/host-loop.sh" "$B" "$P" >>"$B/state/loop.out" 2>&1 </dev/null &)
}
if [ "$3" = now ]; then swap; exit; fi
if [ "$3" = idle ]; then
  # A host with turns running stays as it is: replacing it would stop them.
  for i in $(seq 1 5760); do
    [ -x "$B/bin/lizard-bot-host.next" ] || exit 0
    busy || { swap; exit 0; }
    sleep 30
  done
  exit 0
fi
have=$(cat "$B/bin/.version" 2>/dev/null)
# The newest release; the one installed when GitHub can't be asked.
want=$(curl -fsSIL --retry 2 -m 30 -o /dev/null -w '%{url_effective}' '${RELEASES}/latest' 2>/dev/null | sed -n 's|.*/tag/v\\([0-9A-Za-z._-]*\\)$|\\1|p')
want=\${want:-\${have:-dev}}
if [ "$3" = install ]; then
  fetch_host "$B/bin/lizard-bot-host.new" && mv "$B/bin/lizard-bot-host.new" "$B/bin/lizard-bot-host" && echo "$want" > "$B/bin/.version"
  exit
fi
if older "$have" "$want" && [ "$(cat "$B/bin/.next-version" 2>/dev/null)" != "$want" ]; then
  fetch_host "$B/bin/lizard-bot-host.part" && mv "$B/bin/lizard-bot-host.part" "$B/bin/lizard-bot-host.next" && echo "$want" > "$B/bin/.next-version"
fi
# Not "lizard-bot-update": the copy that older scripts left (swap) still has that name, and while it
# lived no later host was ever put in.
if [ -x "$B/bin/lizard-bot-host.next" ] && ! pgrep -f "^lizard-bot-swap" >/dev/null 2>&1; then
  setsid nohup bash -c 'exec -a lizard-bot-swap bash "$0" "$1" "$2" idle' "$B/bin/update.sh" "$B" "$P" >/dev/null 2>&1 </dev/null &
fi
UPD
mv "$B/bin/update.sh.new" "$B/bin/update.sh"
[ -x "$B/bin/lizard-bot-host" ] || bash "$B/bin/update.sh" "$B" ${PORT} install
# Claude Code, where the image has none (desktop-camoufox): the native build in ~/.local, which
# lives on the volume, so the next sandbox has it too. npm's when that installer can't run. The
# version is the newest that passed our tests; the host keeps it and the other agents current from
# then on (host/src/agents.rs).
export PATH="$HOME/.local/bin:$PATH"
if ! command -v claude >/dev/null 2>&1; then
  cv=$(curl -fsSL -m 20 '${RELEASES}/download/agents/agents.json' 2>/dev/null | sed -n 's/.*"claude":{"version":"\\([0-9.]*\\)".*/\\1/p')
  curl -fsSL -m 120 https://claude.ai/install.sh 2>/dev/null | bash -s "\${cv:-latest}" >>"$B/state/claude-install.log" 2>&1 \
    || npm install -g "@anthropic-ai/claude-code@\${cv:-latest}" >>"$B/state/claude-install.log" 2>&1 || true
fi
[ -s "$B/state/key" ] || (umask 077; head -c 24 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\\n' > "$B/state/key")
node -e 'const fs=require("fs"),f=process.argv[1];let j={};try{j=JSON.parse(fs.readFileSync(f,"utf8"))}catch{}
  j.sandboxId=process.argv[2];j.api=process.argv[3];
  ["workspace","project","workspaceId","projectId"].forEach((k,i)=>{if(process.argv[4+i])j[k]=process.argv[4+i]});if(!Number.isFinite(j.idleMinutes))j.idleMinutes=30;
  fs.writeFileSync(f,JSON.stringify(j),{mode:0o600})' "$B/state/config.json" '${sandbox}' '${base}' '${word(names?.workspace)}' '${word(names?.project)}' '${id(names?.workspaceId)}' '${id(names?.projectId)}'
if ! pgrep -f "^lizard-bot-loop" >/dev/null 2>&1; then
  (cd /workspace; IS_SANDBOX=1 setsid nohup bash -c 'exec -a lizard-bot-loop bash "$0" "$1" "$2"' "$B/bin/host-loop.sh" "$B" ${PORT} >>"$B/state/loop.out" 2>&1 </dev/null &)
fi
for i in $(seq 1 100); do curl -fsS -m 1 http://127.0.0.1:${PORT}/health >/dev/null 2>&1 && break; sleep 0.1; done
curl -fsS -m 2 http://127.0.0.1:${PORT}/health >/dev/null || { echo "The Lizard Crew host did not start" >&2; tail -5 "$B/state/loop.out" >&2 || true; exit 4; }
if ! pgrep -f "[u]pdate.sh $B ${PORT} update" >/dev/null 2>&1; then
  (setsid nohup bash "$B/bin/update.sh" "$B" ${PORT} update >>"$B/state/update.log" 2>&1 </dev/null &)
fi
printf '@@HOST@@%s\\n' "$(cat "$B/bin/.version" 2>/dev/null || echo dev)"
printf '@@KEY@@%s\\n' "$(cat "$B/state/key")"
`;
  };

  // Settings → General → Update: the setup, then a wait for the release it fetches. Prints
  // @@UPDATE@@ with "done" (the new host is in), "waits" (chats run; it goes in when they end, or
  // at once with `now`) or "failed".
  globalThis.__botUpdateScript = function updateScript(sandbox, api, want, now) {
    if (!/^[0-9][0-9.]*$/.test(String(want || ""))) throw new Error("bad version");
    return globalThis.__botSetupScript(sandbox, api) + `
atleast() { [ -n "$1" ] && [ "$1" != dev ] && [ "$(printf '%s\\n%s\\n' "$1" '${want}' | sort -V | tail -1)" = "$1" ]; }
said=failed
for i in $(seq 1 480); do
  if atleast "$(cat "$B/bin/.version" 2>/dev/null)"; then said=done; break; fi
  if [ -x "$B/bin/lizard-bot-host.next" ] && atleast "$(cat "$B/bin/.next-version" 2>/dev/null)"; then
    if [ '${now ? 1 : 0}' = 0 ] && curl -fsS -m 2 http://127.0.0.1:${PORT}/health 2>/dev/null | grep -q '"busy":[1-9]'; then said=waits; break; fi
    bash "$B/bin/update.sh" "$B" ${PORT} now
    said=done; break
  fi
  # The download ended and left nothing.
  if [ "$i" -gt 6 ] && ! pgrep -f "[u]pdate.sh $B ${PORT} update" >/dev/null 2>&1; then break; fi
  sleep 0.5
done
printf '@@UPDATE@@%s\\n' "$said"
`;
  };
})();
