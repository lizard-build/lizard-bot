// What the stand-in agents of Web/test/bots.mjs do with a prompt: `SAY <words>` answers them,
// `RUN <command>` runs it in the bot's folder and answers what it printed, `FAIL <words>` fails;
// `SLEEP <ms>` waits first. The last order counts: a group's text holds the earlier ones too.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export const log = (m) => process.env.BOTS_LOG && appendFileSync(process.env.BOTS_LOG, JSON.stringify(m) + "\n");
export async function act(text, cwd) {
  const inside = text.replace(/<bot-note>[\s\S]*?<\/bot-note>/g, "").replace(/<\/?(routine|from-bot|group)>/g, "").trim();
  const sleep = /SLEEP (\d+)/.exec(inside);
  if (sleep) await new Promise((r) => setTimeout(r, Number(sleep[1])));
  const [, order, rest] = [...inside.matchAll(/(FAIL|RUN|SAY) (.*)/g)].at(-1) || [];
  const what = (rest || "").replace(/"}$/, "");
  if (order !== "RUN") return { words: order ? what : `heard: ${inside.split("\n").at(-1)}`, failed: order === "FAIL" };
  // Not spawnSync's to wait for: the host answers `./bot` while this agent goes on.
  const r = spawnSync("sh", ["-c", what], { encoding: "utf8", cwd });
  return { words: (r.stdout + r.stderr).trim() || "(nothing)", failed: false };
}
