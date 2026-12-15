// Both CLIs speak ACP on stdio. Exercise the real daemon without calling a model.
import { createInterface } from "node:readline";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [agent, ...args] = process.argv.slice(2);
// `grok login --device-auth` saves the sign-in where the agent reads it.
const grokAuth = join(process.env.GROK_HOME || join(process.env.HOME, ".grok"), "auth.json");
if (agent === "grok" && args[0] === "login") {
  assert.deepEqual(args, ["login", "--device-auth"]);
  process.stderr.write("\nTo sign in, open this URL in your browser:\n\n  https://accounts.x.ai/oauth2/device?user_code=TEST-C0DE\n\n"
    + "Confirm this code in your browser:\n\n  TEST-C0DE\n\n\x1b[90mOnly continue with a code you requested.\x1b[0m\n\nWaiting for authorization...\n");
  await new Promise((r) => setTimeout(r, 1500));
  mkdirSync(join(grokAuth, ".."), { recursive: true });
  writeFileSync(grokAuth, "{}");
  process.exit(0);
}
assert.deepEqual(args, agent === "grok" ? ["agent", "stdio"] : ["--acp"]);
const sid = "session-001"; // The providers are allowed to use identical IDs.
const send = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
const update = (update) => send({ method: "session/update", params: { sessionId: sid, update } });
const chunk = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
let pending, loaded = false, authenticated = agent === "grok";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") {
    assert.equal(params.protocolVersion, 1);
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (method === "authenticate") {
    assert.equal(params.methodId, "gemini-api-key");
    authenticated = true;
    send({ id, result: {} });
  } else if (method === "session/new" || method === "session/load") {
    const key = process.env[agent === "grok" ? "XAI_API_KEY" : "GEMINI_API_KEY"];
    const signedIn = agent === "grok" && existsSync(grokAuth);
    if (!key && !signedIn) { send({ id, error: { code: -32000, message: "Authentication required" } }); continue; }
    if (key) assert.equal(key, "test-" + agent);
    assert.ok(authenticated);
    assert.equal(params.cwd, process.cwd());
    for (const name of ["browser", "mac"]) assert.ok(params.mcpServers.some((s) => s.name === name && s.command && s.env.length));
    if (method === "session/load") {
      assert.equal(params.sessionId, sid);
      loaded = true;
      chunk("duplicate replay");
    }
    send({ id, result: { sessionId: sid } });
  } else if (method === "session/prompt") {
    assert.equal(params.sessionId, sid);
    const text = params.prompt.at(-1).text;
    if (text.endsWith("wait for stop")) { chunk("waiting to stop now."); continue; }
    if (text.endsWith("ask me")) {
      pending = id;
      const toolCall = { toolCallId: "tool-1", title: "Bash", rawInput: { command: "echo hello" }, status: "pending" };
      update({ sessionUpdate: "tool_call", ...toolCall });
      send({ id: 99, method: "session/request_permission", params: { sessionId: sid, toolCall, options: [
        { optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }
      ] } });
      continue;
    }
    chunk(agent + " says ");
    chunk(loaded ? "resumed" : "hello");
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id === 99) {
    assert.equal(result.outcome.optionId, "once");
    update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
    chunk("approved once");
    send({ id: pending, result: { stopReason: "end_turn" } });
  } else assert.fail("Unexpected ACP message");
}
