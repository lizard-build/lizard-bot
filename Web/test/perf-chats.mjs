// Made-up chats shaped like a real account's (perf.mjs): 240 session files whose sizes follow the
// ones on a sandbox in daily use (median 1 MB, a tenth over 11 MB, one of 200 MB), with the same
// mix of lines (tool results with their second copy, thinking, tool calls, Markdown replies).
// Every chat's last reply ends with its own marker, so the bench knows it is on screen.
//
//   node Web/test/perf-chats.mjs <home>     writes <home>/.claude/projects/-workspace/*.jsonl
import { closeSync, mkdirSync, openSync, utimesSync, writeSync } from "node:fs";
import { join } from "node:path";

export const COUNT = 240;
const SIZES = [[0, 4e3], [.1, 6e4], [.25, 4.2e5], [.5, 1.05e6], [.75, 2.65e6], [.9, 10.9e6], [.95, 23e6], [.99, 5.2e7], [1, 2e8]];
export const name = (i) => "c" + String(i).padStart(3, "0");
export const sessionId = (i) => "00000000-0000-4000-8000-" + String(i).padStart(12, "0");
export const marker = (i) => "⟦" + name(i) + "⟧";

let seed = 1;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const WORDS = ("the host reads a page of the chat and sends it to every app that asked for it while the panel keeps the list in order "
  + "sandbox volume deploy build cache index cursor socket frame table column reply prompt model error retry branch commit test file folder path").split(" ");
const words = (n) => { let s = ""; for (let i = 0; i < n; i++) s += WORDS[Math.floor(rnd() * WORDS.length)] + (i % 14 === 13 ? ". " : " "); return s.trim(); };
const BLOB = words(9000);
const blob = (n) => { let s = ""; while (s.length < n) { const at = Math.floor(rnd() * (BLOB.length - 2000)); s += BLOB.slice(at, at + Math.min(2000, n - s.length)) + "\n"; } return s; };
const code = () => "```js\n" + Array.from({ length: 6 + Math.floor(rnd() * 20) }, (_, i) => `const value${i} = await read("${words(2)}", { limit: ${i * 7} }); // ${words(5)}`).join("\n") + "\n```";
const table = () => "| Name | Before | After |\n|---|---|---|\n" + Array.from({ length: 4 + Math.floor(rnd() * 6) }, () => `| ${words(2)} | ${Math.floor(rnd() * 900)} ms | ${Math.floor(rnd() * 90)} ms |`).join("\n");
const reply = () => { const parts = [`## ${words(4)}`, words(60)]; if (rnd() < .5) parts.push(Array.from({ length: 5 }, () => `- **${words(2)}** ${words(14)} \`${words(1)}\``).join("\n"));
  if (rnd() < .4) parts.push(code()); if (rnd() < .3) parts.push(table()); parts.push(words(40)); return parts.join("\n\n"); };

export function sizeOf(i) {
  const p = (((i + 30) * 97) % COUNT) / (COUNT - 1); // spread over the list, the same every run; the 200 MB one is chat 17
  let k = 0;
  while (k < SIZES.length - 2 && SIZES[k + 1][0] < p) k++;
  const [[a, x], [b, y]] = [SIZES[k], SIZES[k + 1]];
  return Math.exp(Math.log(x) + (Math.log(y) - Math.log(x)) * (p - a) / (b - a));
}

/** Chat i's file; chat 0 is the newest, each next one 40 minutes older. */
export function writeChat(dir, i, now = Date.now()) {
  seed = i + 1;
  const target = sizeOf(i), end = now - i * 40 * 60000, file = join(dir, sessionId(i) + ".jsonl"), f = openSync(file, "w");
  let size = 0, uuid = 0, buf = "";
  const flush = () => { writeSync(f, buf); buf = ""; };
  const line = (o, back = 0) => { const s = JSON.stringify({ parentUuid: null, isSidechain: false, cwd: "/workspace", sessionId: sessionId(i), version: "2.1.346", uuid: "u" + ++uuid,
    ...o, timestamp: new Date(end - 60000 - back).toISOString() }) + "\n"; size += Buffer.byteLength(s); buf += s; if (buf.length > 4e6) flush(); };
  const say = (text) => line({ type: "assistant", message: { id: "msg_" + uuid, type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 400 } } });
  let turn = 0;
  do {
    turn++;
    line({ type: "user", message: { role: "user", content: turn === 1 ? `Chat ${name(i)} ${words(6)}` : words(6 + Math.floor(rnd() * 40)) } });
    if (target > 3e4) line({ type: "attachment", attachment: { type: "context", content: blob(4000 + rnd() * 18000) } });
    const steps = target < 3e4 ? 0 : 2 + Math.floor(rnd() * 9);
    for (let k = 0; k < steps && size < target; k++) {
      const id = `toolu_${i}_${uuid}`, big = rnd() < .12 ? 60000 : 9000;
      line({ type: "assistant", message: { id: "msg_" + uuid, type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "", signature: blob(1500 + rnd() * 4500) }] } });
      line({ type: "assistant", message: { id: "msg_" + (uuid - 1), type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id, name: rnd() < .7 ? "Bash" : "Read",
        input: { command: blob(200 + rnd() * 2500), description: words(6), file_path: "/workspace/app/" + words(1) + ".js" } }] } });
      const out = blob(300 + rnd() * big);
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: out }] }, toolUseResult: { stdout: out, stderr: "", interrupted: false } });
      if (rnd() < .25) say(words(30));
    }
    if (size < target) say(reply());
  } while (size < target);
  say(reply() + "\n\nDone " + marker(i));
  line({ type: "last-prompt", lastPrompt: words(12) });
  flush();
  closeSync(f);
  utimesSync(file, end / 1000, end / 1000);
  return size;
}

export function writeChats(home, count = COUNT) {
  const dir = join(home, ".claude/projects/-workspace");
  mkdirSync(dir, { recursive: true });
  let total = 0;
  for (let i = 0; i < count; i++) total += writeChat(dir, i);
  return total;
}

if (import.meta.url === "file://" + process.argv[1]) {
  const total = writeChats(process.argv[2]);
  console.log(`${COUNT} chats, ${(total / 1e6).toFixed(0)} MB in ${process.argv[2]}`);
}
