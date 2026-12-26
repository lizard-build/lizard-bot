// Both CLIs speak ACP on stdio. Exercise the real daemon without calling a model.
import { createInterface } from "node:readline";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
// Gemini's, as gemini-cli 0.74.1 answers session/new.
const GEMINI = { models: { currentModelId: "auto", availableModels: [{ modelId: "auto", name: "auto", description: "Picks the model for each task" },
  { modelId: "gemini-2.5-pro", name: "gemini-2.5-pro" }, { modelId: "gemini-3.8-flash", name: "gemini-3.8-flash" }] },
  modes: { currentModeId: "default", availableModes: ["default", "autoEdit", "yolo", "plan"].map((id) => ({ id, name: id })) } };
// Grok keeps plan mode with the session: a process that loads it is still in it.
const planFlag = join(process.env.HOME, "." + agent, "test-plan-mode");
const PLAN = "# Add a page\n\n1. Write `page.html`\n2. Link it from the menu\n\n" + "Each step is small.\n\n".repeat(30) + "Last line of the plan.";
const ONCE = [{ optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }];
const config = { model: agent === "grok" ? "grok-main" : "auto", reasoning_effort: "high", mode: agent === "grok" ? "ask" : "default", plan: false };
const setPlan = (on) => {
  if (agent === "grok") { mkdirSync(join(planFlag, ".."), { recursive: true }); writeFileSync(planFlag, on ? "1" : ""); }
  config.plan = on;
};
// What the answer took of the context: each CLI has a message of its own for it.
const measured = () => agent === "grok"
  ? send({ method: "_x.ai/session_notification", params: { sessionId: sid, update: { sessionUpdate: "response_completed", usage: { input_tokens: 4000, cache_read_input_tokens: 60000, output_tokens: 20 } } } })
  : update({ sessionUpdate: "usage_update", used: 262144, size: 1048576 });
const finish = (text, stopReason = "end_turn") => { chunk(text); if (stopReason === "end_turn") measured(); send({ id: pending, result: { stopReason } }); };
const editInside = () => {
  // Accept edits: the host answers an edit in the chat's folder itself.
  const toolCall = { toolCallId: "tool-" + ++seq, kind: "edit", title: "Write a.txt", rawInput: { file_path: process.cwd() + "/a.txt" },
    locations: [{ path: process.cwd() + "/a.txt" }], status: "pending" };
  update({ sessionUpdate: "tool_call", ...toolCall });
  send({ id: 98, method: "session/request_permission", params: { sessionId: sid, toolCall, options: ONCE } });
};
const grokTool = (name, status, more) => update({ sessionUpdate: status === "pending" ? "tool_call" : "tool_call_update", toolCallId: name + "-" + seq,
  title: name, status, _meta: { "x.ai/tool": { name } }, ...more });
let seq = 1, planned = false;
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
    // The host lists Gemini's models with a session of its own, without the chat's tools.
    const listing = agent === "gemini" && method === "session/new" && !params.mcpServers.length;
    config.tools = agent === "gemini" && !listing;
    for (const name of listing ? [] : ["browser", "mac"]) assert.ok(params.mcpServers.some((s) => s.name === name && s.command && s.env.length));
    if (agent === "grok") {
      assert.equal(typeof params._meta?.yoloMode, "boolean");
      config.mode = params._meta.yoloMode ? "always" : params._meta.autoMode ? "auto" : "ask";
    } else {
      assert.equal(params._meta, undefined);
      // Without it Gemini starts no MCP servers and refuses yolo.
      assert.equal(process.env.GEMINI_CLI_TRUST_WORKSPACE, listing ? undefined : "true");
      if (!listing) assert.equal(JSON.parse(readFileSync(process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH, "utf8")).general.sessionRetention.enabled, false);
    }
    if (method === "session/load") {
      assert.equal(params.sessionId, sid);
      loaded = true;
      config.plan = agent === "grok" && existsSync(planFlag) && readFileSync(planFlag, "utf8") === "1";
      chunk("duplicate replay");
    }
    send({ id, result: { sessionId: sid, ...(agent === "grok" ? { configOptions: options() } : GEMINI) } });
  } else if (method === "session/cancel") {
    // A no in the chat ends the turn (the host sends it after the answer).
    finish("stopped by the user", "cancelled");
  } else if (method === "session/close") {
    assert.equal(agent, "gemini");
    send({ id, result: {} });
  } else if (method === "session/set_model") {
    assert.equal(agent, "gemini");
    assert.ok(GEMINI.models.availableModels.some((m) => m.modelId === params.modelId));
    config.model = params.modelId;
    send({ id, result: {} });
  } else if (method === "session/set_mode") {
    assert.ok((agent === "grok" ? ["default", "plan"] : ["default", "autoEdit", "yolo", "plan"]).includes(params.modeId));
    if (agent === "gemini") config.mode = params.modeId;
    setPlan(params.modeId === "plan");
    send({ id, result: {} });
    if (agent === "grok") update({ sessionUpdate: "current_mode_update", currentModeId: params.modeId });
    else chunk("[MODE_UPDATE] " + params.modeId);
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
      chunk(agent === "grok" ? `settings ${config.model}/${config.reasoning_effort}/${config.plan ? "plan" : config.mode}` : `settings ${config.model}/${config.mode}`);
      send({ id, result: { stopReason: "end_turn" } });
      continue;
    }
    if (text.endsWith("edit inside")) {
      pending = id;
      editInside();
      continue;
    }
    if (text.endsWith("make a plan")) {
      assert.ok(config.plan, "not in plan mode");
      pending = id;
      ++seq;
      chunk("Reading the project.");
      if (agent === "grok") {
        grokTool("ask_user_question", "pending");
        send({ id: 97, method: "_x.ai/ask_user_question", params: { sessionId: sid, toolCallId: "ask_user_question-" + seq, mode: "plan", questions: [
          { question: "Which page?", options: [{ label: "About", description: "Who we are" }, { label: "Prices, monthly" }], multiSelect: null },
          { question: "What title?", options: [{ label: "Same as the page" }], multiSelect: null }] } });
      } else {
        const file = join(process.env.HOME, ".gemini", "plan one.md");
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, PLAN);
        send({ id: 95, method: "session/request_permission", params: { sessionId: sid, options: ONCE,
          toolCall: { toolCallId: "exit_plan_mode-" + seq, status: "pending", title: "Requesting plan approval for: " + file, content: [], locations: [], kind: "switch_mode" } } });
      }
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
    measured();
    send({ id, result: { stopReason: "end_turn" } });
  } else if (id === 98) {
    // While the user waits for a plan the host leaves files as they are.
    assert.equal(result.outcome.optionId, config.plan ? "deny" : "once");
    if (config.plan) { update({ sessionUpdate: "tool_call_update", toolCallId: "tool-" + seq, status: "failed" }); finish("edit refused"); continue; }
    update({ sessionUpdate: "tool_call_update", toolCallId: "tool-" + seq, status: "completed" });
    finish(planned ? "plan carried out" : "edited without asking");
    planned = false;
  } else if (id === 97) {
    if (result.outcome === "cancelled") { grokTool("ask_user_question", "completed"); continue; }
    assert.deepEqual(result, { outcome: "accepted", answers: { "Which page?": ["Prices, monthly"], "What title?": ["Other"] }, annotations: { "What title?": { notes: "Our prices" } } });
    grokTool("ask_user_question", "completed", { content: [{ type: "content", content: { type: "text", text: "raw answers" } }] });
    ++seq;
    grokTool("exit_plan_mode", "pending");
    send({ id: 96, method: "_x.ai/exit_plan_mode", params: { sessionId: sid, toolCallId: "exit_plan_mode-" + seq, planContent: PLAN } });
  } else if (id === 96 || id === 95) {
    const yes = agent === "grok" ? result.outcome === "approved" : result.outcome.optionId === "once";
    if (!yes) {
      assert.equal(agent === "grok" ? result.outcome : result.outcome.optionId, agent === "grok" ? "cancelled" : "deny");
      if (agent === "grok") grokTool("exit_plan_mode", "completed");
      else update({ sessionUpdate: "tool_call_update", toolCallId: "exit_plan_mode-" + seq, status: "failed" });
      continue;
    }
    setPlan(false);
    if (agent === "grok") update({ sessionUpdate: "current_mode_update", currentModeId: "default" });
    else { config.mode = "default"; chunk("[MODE_UPDATE] default"); }
    if (agent === "grok") grokTool("exit_plan_mode", "completed");
    else update({ sessionUpdate: "tool_call_update", toolCallId: "exit_plan_mode-" + seq, status: "completed" });
    planned = true;
    editInside();
  } else if (id === 99) {
    assert.equal(result.outcome.optionId, "once");
    update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
    chunk("approved once");
    send({ id: pending, result: { stopReason: "end_turn" } });
  } else assert.fail("Unexpected ACP message");
}
// With MCP servers the real Gemini CLI stays up after its input closes; only a signal ends it.
if (config.tools) setTimeout(() => {}, 60_000);
