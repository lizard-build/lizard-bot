// The script that sets the host up in the sandbox (Web/pwa/setup-script.js), run for real in a
// process, mount and network namespace of its own (a host may already run on this machine): an
// empty /workspace and /tmp, a home of its own, GitHub and npm answered here, slowly. Needs Linux,
// root (unshare) and a built host.
//
//   node Web/test/setup.mjs [--host path]
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const i = process.argv.indexOf("--host");
const HOST = resolve(i > 0 ? process.argv[i + 1] : join(ROOT, "host/target/debug/lizard-bot-host"));
if (!existsSync(HOST)) throw new Error("no host at " + HOST);
const T = mkdtempSync("/var/tmp/lizard-bot-setup-"); // the test's /tmp is empty
const bin = join(T, "bin");
for (const d of ["bin", "home", "work"]) mkdirSync(join(T, d));
copyFileSync(HOST, join(T, "host")); // the test's /workspace hides the repo
const REAL = execFileSync("bash", ["-c", "command -v curl"], { encoding: "utf8" }).trim();
// GitHub: the newest release after 3 s, its host after 1 s more. The local host is the real curl's.
writeFileSync(join(bin, "curl"), `#!/bin/bash
case "$*" in
  *releases/latest/download*|*releases/download*) sleep 1; while [ $# -gt 0 ]; do [ "$1" = -o ] && cp "$FAKE_HOST" "$2"; shift; done ;;
  *releases/latest*) sleep 3; [ -s "$T/latest" ] && printf 'https://github.com/x/releases/tag/v%s' "$(cat "$T/latest")" ;;
  *127.0.0.1*health*) [ -e "$T/busy" ] && { echo '{"ok":true,"busy":2}'; exit 0; }; exec ${REAL} "$@" ;;
  *127.0.0.1*) exec ${REAL} "$@" ;;
  *) exit 7 ;;
esac
`);
for (const name of ["npm", "codex", "claude"]) writeFileSync(join(bin, name), "#!/bin/bash\nexit 1\n");
for (const name of ["curl", "npm", "codex", "claude"]) chmodSync(join(bin, name), 0o755);
await import(join(ROOT, "Web/pwa/setup-script.js"));
writeFileSync(join(T, "setup.sh"), globalThis.__botSetupScript("sbx-1", "https://lizard.build", { workspace: "Команда Лизард", project: "x'; touch /tmp/no; '", workspaceId: "w-1", projectId: "p$(id)" }));
// Settings' Update button: the same, then a wait for the new host. A busy host is put back first.
for (const [name, want, now] of [["ask", "1.3.0", false], ["now", "1.3.0", true], ["idle", "1.4.0", false], ["gone", "9.0.0", false]])
  writeFileSync(join(T, `update-${name}.sh`), globalThis.__botUpdateScript("sbx-1", "https://lizard.build", want, now));
writeFileSync(join(T, "test.sh"), `
mount --bind "$T/work" /workspace && mount -t tmpfs tmpfs /tmp && ip link set lo up || exit 9
now() { date +%s%3N; }
setup() { local s=$(now); bash "$T/setup.sh" > "$T/$1.out" 2> "$T/$1.err"; echo "$1: exit $? in $(($(now) - s)) ms, $(tr '\\n' ' ' < "$T/$1.out")"; }
B=/workspace/.lizard-bot
hosts() { pgrep -fc '[l]izard-bot-host serve'; }
echo 1.0.0 > "$T/latest"; setup first; echo "config: $(cat $B/state/config.json)"
old=$(pgrep -f '[l]izard-bot-host serve'); sleep 5
setup again; echo "same host: $([ "$old" = "$(pgrep -f '[l]izard-bot-host serve')" ] && echo yes)"; sleep 6
echo 1.1.0 > "$T/latest"; setup update
down=0; for i in $(seq 1 1000); do [ "$(cat $B/bin/.version)" = 1.1.0 ] && break; sleep 0.01; done
s=$(now); sleep 0.05; for i in $(seq 1 500); do ${REAL} -fsS -m 1 http://127.0.0.1:8790/health >/dev/null 2>&1 && break; sleep 0.01; done
echo "updated: version $(cat $B/bin/.version), down $(($(now) - s)) ms, hosts $(hosts), loops $(pgrep -fc '^lizard-bot-loop')"
new=$(pgrep -f '[l]izard-bot-host serve'); echo "new host: $([ "$old" != "$new" ] && echo yes)"
# The next release after that one: nothing the first update left behind may stand in its way.
# (An older script left such a copy of itself, under this name.)
(exec -a "lizard-bot-update left idle" sleep 60) &
echo 1.2.0 > "$T/latest"; setup second
for i in $(seq 1 1000); do [ "$(cat $B/bin/.version)" = 1.2.0 ] && break; sleep 0.01; done; sleep 1
echo "updated again: version $(cat $B/bin/.version), hosts $(hosts), loops $(pgrep -fc '^lizard-bot-loop'), left waiting $(pgrep -fc '^lizard-bot-swap')"
echo 1.0.5 > "$T/latest"; setup older; sleep 5; echo "kept: $(cat $B/bin/.version)"
press() { echo "press $1: $(bash "$T/update-$1.sh" 2>&1 | grep -o '@@UPDATE@@.*'), version $(cat $B/bin/.version), hosts $(hosts)"; }
echo 1.3.0 > "$T/latest"; touch "$T/busy"; press ask; press now; rm "$T/busy"; sleep 1
echo 1.4.0 > "$T/latest"; press idle; press gone; sleep 1; echo "at the end: hosts $(hosts), loops $(pgrep -fc '^lizard-bot-loop')"
`);
const r = spawnSync("unshare", ["-pfmn", "--mount-proc", "bash", join(T, "test.sh")], { encoding: "utf8", timeout: 120000,
  env: { ...process.env, T, FAKE_HOST: join(T, "host"), HOME: join(T, "home"), PATH: bin + ":" + process.env.PATH } });
console.log(r.stdout, r.stderr);
const out = r.stdout, ms = (name) => Number(out.match(new RegExp(name + ": exit 0 in (\\d+) ms"))?.[1] ?? NaN);
const fail = (why) => { console.error("FAIL " + why); process.exit(1); };
if (!(ms("first") > 3000)) fail("the first setup waits for its host");
for (const name of ["again", "update", "second", "older"]) if (!(ms(name) < 2500)) fail(name + " waited for GitHub");
const config = JSON.parse(out.match(/^config: (.*)$/m)?.[1] || "{}");
if (config.workspace !== "Команда Лизард" || "project" in config || config.workspaceId !== "w-1" || "projectId" in config || config.sandboxId !== "sbx-1") fail("the names in config.json: a quote in one leaves it out");
const keys = out.match(/@@KEY@@\S+/g);
if (keys?.length !== 5 || new Set(keys).size !== 1) fail("one key, printed each time");
if (!/same host: yes/.test(out) || !/new host: yes/.test(out)) fail("the host is replaced for a newer release only");
if (!/updated: version 1\.1\.0, down (\d+) ms, hosts 1, loops 1/.test(out) || Number(RegExp.$1) > 1500) fail("the update");
if (!/updated again: version 1\.2\.0, hosts 1, loops 1, left waiting 0/.test(out)) fail("the update after an update");
if (!/kept: 1\.2\.0/.test(out)) fail("never an older host");
if (!/press ask: @@UPDATE@@waits, version 1\.2\.0, hosts 1/.test(out)) fail("a busy host is replaced only when asked again");
if (!/press now: @@UPDATE@@done, version 1\.3\.0/.test(out)) fail("the update at once");
if (!/press idle: @@UPDATE@@done, version 1\.4\.0/.test(out)) fail("the update of an idle host");
if (!/press gone: @@UPDATE@@failed, version 1\.4\.0/.test(out) || !/at the end: hosts 1, loops 1/.test(out)) fail("a release that isn't there");
console.log("ok");
