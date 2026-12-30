#!/usr/bin/env node
// The list of agent versions that every Lizard Crew host follows (host/src/agents.rs): agents.json in
// the release `agents`. .github/workflows/agents.yml runs these steps; Web/test/agents.mjs is the
// test between them.
//
//   node scripts/agents.mjs plan [--all]        what to test: [{agent, version, from}]
//   node scripts/agents.mjs pi <version> <file> the package files a sandbox installs that Pi from
//   node scripts/agents.mjs publish <folder>    the tests' results, one <agent>.json each, onto the list
//   node scripts/agents.mjs drop <agent>@<version>   a bad one off the list: hosts go back
//
// `--list <file>` works on a file in place of the release, and sends nothing to Slack.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AGENTS = {
  claude: ["Claude Code", "@anthropic-ai/claude-code"],
  codex: ["Codex", "@openai/codex"],
  grok: ["Grok", "@xai-official/grok"],
  gemini: ["Gemini", "@google/gemini-cli"],
  pi: ["Pi", "@earendil-works/pi-coding-agent"],
  lizard: ["Lizard CLI", "@lizard-build/cli"],
};
const args = process.argv.slice(2), at = args.indexOf("--list"), FILE = at >= 0 ? args.splice(at, 2)[1] : null;
const [step, ...rest] = args, DAY = 86_400_000;
const run = (cmd, list, o = {}) => execFileSync(cmd, list, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 1 << 26, ...o });
const parse = (v) => /^\d+\.\d+\.\d+$/.test(v || "") ? v.split(".").map(Number) : null;
const compare = (a, b) => { const [x, y] = [parse(a), parse(b)]; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
const newer = (a, b) => !b || compare(a, b) > 0;

function released() { try { return run("gh", ["release", "view", "agents", "--json", "assets"], { stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; } }
function readList() {
  if (FILE) return existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
  // No release, no list: the first run. A list that can't be read is an error, not an empty one.
  return released()?.includes('"agents.json"') ? JSON.parse(run("gh", ["release", "download", "agents", "-p", "agents.json", "-O", "-"])) : {};
}
function writeList(list, files = []) {
  // `version` first in each: the setup script reads it with sed (Web/pwa/setup-script.js).
  const text = JSON.stringify(Object.fromEntries(Object.keys(AGENTS).filter((a) => list[a]?.version || list[a]?.failed).map((a) => { const { version, ...more } = list[a]; return [a, { version, ...more }]; })));
  console.log(text);
  if (FILE) return writeFileSync(FILE, text);
  if (!released()) run("gh", ["release", "create", "agents", "--prerelease", "--latest=false", "--title", "Agent versions",
    "--notes", "The versions of Claude Code, Codex, Grok, Gemini, Pi and Lizard CLI that passed Lizard Crew's tests. Every sandbox reads `agents.json` and installs from it. Written by the Agents workflow."]);
  const out = join(mkdtempSync(join(tmpdir(), "agents-")), "agents.json");
  writeFileSync(out, text);
  if (files.length) run("gh", ["release", "upload", "agents", ...files, "--clobber"]); // the list names them, so it goes last
  run("gh", ["release", "upload", "agents", out, "--clobber"]);
}
async function slack(words) {
  const text = words.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]) + (process.env.RUN_URL ? ` <${process.env.RUN_URL}|The run>` : "");
  console.log("Slack: " + text);
  if (FILE || !process.env.SLACK_WEBHOOK) return;
  const r = await fetch(process.env.SLACK_WEBHOOK, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
  if (!r.ok) throw new Error("Slack said " + r.status);
}
/** The release before this one: what a sandbox may still have. */
const before = (agent, version) => JSON.parse(run("npm", ["view", AGENTS[agent][1], "versions", "--json"])).filter((v) => parse(v) && compare(v, version) < 0).sort(compare).at(-1);

const steps = {
  plan() {
    const list = readList(), all = rest.includes("--all");
    const due = Object.keys(AGENTS).flatMap((agent) => {
      const version = run("npm", ["view", AGENTS[agent][1], "dist-tags.latest"]).trim(), had = list[agent] || {};
      if (!parse(version)) { console.error(`${agent}: "${version}" is no plain version, left alone`); return []; }
      // One that failed gets another try a day later: a service may have been down.
      const waits = had.failed?.version === version && Date.now() - Date.parse(had.failed.at) < DAY;
      if (!all && (!newer(version, had.version) || had.not?.includes(version) || waits)) return [];
      return [{ agent, version, from: had.version && newer(version, had.version) ? had.version : before(agent, version) }];
    });
    console.log(JSON.stringify(due));
  },

  pi() {
    const [version, file] = rest, dir = mkdtempSync(join(tmpdir(), "pi-"));
    if (!parse(version)) throw new Error("which version?");
    const pkg = { dependencies: { [AGENTS.pi[1]]: version } };
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
    run("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir });
    writeFileSync(file, JSON.stringify({ package: pkg, lock: JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8")) }));
  },

  async publish() {
    const dir = rest[0], list = readList(), files = [], news = [];
    for (const name of readdirSync(dir).filter((n) => AGENTS[n.replace(/\.json$/, "")])) {
      const { agent, version, ok, why } = JSON.parse(readFileSync(join(dir, name), "utf8")), had = list[agent] ||= {};
      // Only a version hosts don't have yet; a push tests the listed ones too.
      if (!parse(version) || !newer(version, had.version) || had.not?.includes(version)) continue;
      if (ok) {
        const { failed, ...kept } = had;
        list[agent] = { ...kept, version, before: had.version, at: new Date().toISOString() };
        if (agent === "pi") files.push(join(dir, `pi-${version}.json`));
      } else {
        if (had.failed?.version !== version) news.push(`${AGENTS[agent][0]} ${version} did not pass Lizard Crew's tests: ${why || "no reason given"}. Sandboxes stay on ${had.version || "the version they have"}.`);
        had.failed = { version, at: new Date().toISOString(), why };
      }
    }
    writeList(list, files);
    for (const text of news) await slack(text);
  },

  drop() {
    const [agent, version] = (rest[0] || "").split("@"), list = readList(), had = list[agent];
    if (!had || !parse(version)) throw new Error("drop what? e.g. claude@2.1.359");
    had.not = [...new Set([...(had.not || []), version])];
    if (had.version === version) {
      had.version = had.before && !had.not.includes(had.before) ? had.before : before(agent, version);
      delete had.before;
    }
    writeList(list);
  },
};
if (!steps[step]) throw new Error("plan, pi, publish or drop?");
await steps[step]();
