"use strict";
// Lizard Crew's address for webhooks (host/src/bots/cloud.rs deploys it). A call to
// /h/<bot>/<routine>/<signature> wakes the user's computer and starts that routine there with
// the call's body. It keeps nothing.
const http = require("http");
const crypto = require("crypto");
const { CREW_API, CREW_SANDBOX, CREW_KEY, CREW_SECRET, CREW_WAKE, CREW_HOST, CREW_STATE, PORT = 3000 } = process.env;
const MAX = 64 * 1024;

const sign = (what) => crypto.createHmac("sha256", CREW_SECRET || "").update(what).digest("hex").slice(0, 40);
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function lizard(path, body) {
  const res = await fetch(`${CREW_API}/api/sandboxes/${CREW_SANDBOX}/${path}`, {
    method: "POST", headers: { authorization: `Bearer ${CREW_KEY}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function deliver(bot, routine, text) {
  const data = Buffer.from(text).toString("base64");
  const cmd = `bash ${quote(CREW_WAKE)} && printf %s ${quote(data)} | ${quote(CREW_HOST)} hook --id ${bot} --state ${quote(CREW_STATE)} -- ${routine}`;
  for (const pause of [0, 3000, 10000, 30000]) {
    await wait(pause);
    try {
      const up = await lizard("resume", {});
      if (up.status === 401 || up.status === 404) return console.log(`the computer is gone (${up.status})`);
      const run = await lizard("exec", { cmd: ["bash", "-c", cmd], timeoutMs: 90000 });
      if (run.status < 300 && run.body.exitCode === 0) return console.log(`delivered to ${routine}`);
      const why = String(run.body.stderr || run.body.error || "").trim();
      console.log(`not delivered (${run.status}): ${why}`);
      if (/paused|gone|Too many/.test(why)) return;
    } catch (e) { console.log(`not delivered: ${e.message}`); }
  }
}

http.createServer((req, res) => {
  const end = (code, text) => { res.writeHead(code, { "content-type": "text/plain" }); res.end(text + "\n"); };
  const m = /^\/h\/([a-z0-9]{1,32})\/([a-z0-9]{1,32})\/([0-9a-f]{40})\/?$/.exec((req.url || "").split("?")[0]);
  if (!m) return end(req.url === "/" ? 200 : 404, req.url === "/" ? "ok" : "Not found");
  if (!CREW_SECRET || !same(m[3], sign(`${m[1]}/${m[2]}`))) return end(404, "Not found");
  if (req.method !== "POST") return end(405, "Send a POST");
  const parts = [];
  let size = 0;
  req.on("data", (d) => { size += d.length; if (size <= MAX) parts.push(d); });
  req.on("end", () => {
    end(202, "Accepted");
    const event = ["x-github-event", "x-gitlab-event", "x-event-key", "linear-event", "sentry-hook-resource"].filter((h) => req.headers[h]).map((h) => `${h}: ${req.headers[h]}\n`).join("");
    const body = Buffer.concat(parts).toString("utf8");
    deliver(m[1], m[2], `${event}${body}${size > MAX ? "\n(the rest was too long)" : ""}`);
  });
}).listen(PORT, () => console.log(`listening on ${PORT}`));
