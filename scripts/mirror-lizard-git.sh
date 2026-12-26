#!/usr/bin/env bash
# Puts this checkout's files on Lizard Git (yura-build/lizard-bot, branch main) as one commit.
# Lizard deploys the phone's web app (Web/pwa/Dockerfile) from there: service lizard-bot in
# project lizard-bot-web, which redeploys when main moves and Web/ changed. The Build workflow
# runs this on every push to main, with LIZARD_GIT_TOKEN (a token for that repository's main
# only). Lizard Git takes files, not git history: GitHub stays where the code lives.
set -euo pipefail
REPO=${LIZARD_GIT_REPO:-yura-build/lizard-bot}
SRC=$(cd "$(dirname "$0")/.." && pwd)
SHA=$(git -C "$SRC" rev-parse HEAD)
DST=$(mktemp -d)/lizard-git
lizard git clone "$REPO" "$DST" --json > /dev/null
# Everything but the checkout's own record goes, then this commit's files come in: files
# removed on GitHub are removed there too.
find "$DST" -mindepth 1 -maxdepth 1 ! -name .lizard-git -exec rm -rf {} +
git -C "$SRC" archive HEAD | tar -x -C "$DST"
cd "$DST"
changes=$(lizard git status --json | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{const j=JSON.parse(s);
  process.stdout.write(String(["added","modified","deleted"].reduce((n,k)=>n+(j[k]||[]).length,0)))})')
if [ "$changes" = 0 ]; then
  echo "Lizard Git already has ${SHA:0:7}"
  exit 0
fi
subject=$(git -C "$SRC" log -1 --format=%s "$SHA")
lizard git commit -m "$subject (github.com/lizard-build/lizard-crew@${SHA:0:7})" --push --json
echo "Lizard Git now has ${SHA:0:7}: $changes files changed"
