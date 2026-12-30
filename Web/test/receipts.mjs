// Exercise the real host without an agent or a browser.
// node Web/test/receipts.mjs host/target/debug/lizard-bot-host
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";

const state = mkdtempSync(join(tmpdir(), "bot-receipts-"));
const key = randomUUID();
writeFileSync(join(state, "key"), key);
writeFileSync(join(state, "chats.json"), JSON.stringify({ test: 200 }));
writeFileSync(join(state, "seen.json"), JSON.stringify({ test: 100 }));

async function run(check) {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  const host = spawn(process.argv[2] || "host/target/debug/lizard-bot-host",
    ["serve", "--port", String(port), "--state", state],
    { env: { ...process.env, HOME: state, LIZARD_BOT_ROOT: state, LIZARD_BOTS_DIR: join(state, "bots") }, stdio: "inherit" });
  try {
    for (let i = 0; i < 100; i++) {
      if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)) break;
      await sleep(50);
    }
    const ws = new WebSocket(`ws://127.0.0.1:${port}/bot?k=${key}`);
    await once(ws, "open");
    const send = (msg) => ws.send(JSON.stringify(msg));
    const hello = async () => {
      const result = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("No cloudHello")), 5000);
        ws.onmessage = ({ data }) => {
          const msg = JSON.parse(data);
          if (msg.type === "cloudHello") { clearTimeout(timer); resolve(msg.chats.test); }
        };
      });
      send({ type: "cloudHello" });
      return result;
    };
    await check(hello, (resultAt) => send({ type: "chatSeen", id: "test", resultAt }));
    ws.close();
  } finally {
    if (host.exitCode == null && host.kill()) await once(host, "exit");
  }
}

await run(async (hello, read) => {
  read(100);
  read(300);
  assert.equal((await hello()).seenAt, 100);
  read(200);
  assert.equal((await hello()).seenAt, 200);
});
await run(async (hello) => assert.equal((await hello()).seenAt, 200));
console.log("PASS stale and future receipts ignored, current receipt survives restart");
