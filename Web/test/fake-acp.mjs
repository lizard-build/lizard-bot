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
// Grok's models, reasoning levels and per-session permission switches, as grok 1.0.112 reports them.
const MODELS = [
  { modelId: "grok-main", name: "Grok Main", _meta: { supportsReasoningEffort: true, totalContextTokens: 256000, reasoningEfforts: [
    { id: "high", label: "High", description: "Thorough", default: true }, { id: "medium", description: "Balanced" }, { id: "low", description: "Fast" }] } },
  { modelId: "grok-fast", name: "Grok Fast", description: "Fast variant", _meta: { supportsReasoningEffort: true, reasoningEfforts: [
    { id: "high", description: "Thorough" }, { id: "low", description: "Fast", default: true }] } },
];
const config = { model: "grok-main", reasoning_effort: "high", mode: "ask" };
const options = () => {
  const model = MODELS.find((m) => m.modelId === config.model);
  return [
    { id: "model", category: "model", type: "select", currentValue: config.model, options: MODELS.map((m) => ({ value: m.modelId, name: m.name })) },
    { id: "reasoning_effort", category: "thought_level", type: "select", currentValue: config.reasoning_effort,
      options: model._meta.reasoningEfforts.map((r) => ({ value: r.id, name: r.id })) },
  ];
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") {
    assert.equal(params.protocolVersion, 1);
    const meta = agent === "grok" ? { modelState: { currentModelId: "grok-main", availableModels: MODELS } } : undefined;
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, _meta: meta } });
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
    if (agent === "grok") {
      assert.equal(typeof params._meta?.yoloMode, "boolean");
      config.mode = params._meta.yoloMode ? "always" : params._meta.autoMode ? "auto" : "ask";
    } else assert.equal(params._meta, undefined);
    if (method === "session/load") {
      assert.equal(params.sessionId, sid);
      loaded = true;
      chunk("duplicate replay");
    }
    send({ id, result: { sessionId: sid, configOptions: agent === "grok" ? options() : undefined } });
  } else if (method === "session/set_config_option") {
    assert.equal(agent, "grok");
    assert.ok(options().find((o) => o.id === params.configId).options.some((o) => o.value === params.value));
    config[params.configId] = params.value;
    // A new model starts on its own default level, as Grok does.
    if (params.configId === "model") config.reasoning_effort = MODELS.find((m) => m.modelId === params.value)._meta.reasoningEfforts.find((r) => r.default).id;
    send({ id, result: { configOptions: options() } });
  } else if (method === "session/prompt") {
    assert.equal(params.sessionId, sid);
    const text = params.prompt.at(-1).text;
    if (text.endsWith("wait for stop")) { chunk("waiting to stop now."); continue; }
    if (text.endsWith("which settings")) {
      chunk(`settings ${config.model}/${config.reasoning_effort}/${config.mode}`);
      send({ id, result: { stopReason: "end_turn" } });
      continue;
    }
    if (text.endsWith("edit inside")) {
      // Accept edits: the host answers an edit in the chat's folder itself.
      pending = id;
      const toolCall = { toolCallId: "tool-2", kind: "edit", title: "Write a.txt", rawInput: { file_path: process.cwd() + "/a.txt" }, status: "pending" };
      update({ sessionUpdate: "tool_call", ...toolCall });
      send({ id: 98, method: "session/request_permission", params: { sessionId: sid, toolCall, options: [
        { optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }] } });
      continue;
    }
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
  } else if (id === 98) {
    assert.equal(result.outcome.optionId, "once");
    update({ sessionUpdate: "tool_call_update", toolCallId: "tool-2", status: "completed" });
    chunk("edited without asking");
    send({ id: pending, result: { stopReason: "end_turn" } });
  } else if (id === 99) {
    assert.equal(result.outcome.optionId, "once");
    update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
    chunk("approved once");
    send({ id: pending, result: { stopReason: "end_turn" } });
  } else assert.fail("Unexpected ACP message");
}
