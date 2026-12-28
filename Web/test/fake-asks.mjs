// The fake claude's asks and troubles (asks.mjs): "ask bash|edit|fetch|mcp|plan|question" asks for
// that and says what it heard back, "limit warn|hit" and "api error" are what the real CLI sends
// when a plan's limit nears or the API fails, "todo list" keeps a plan of its own, "one by one" is
// a turn of tools that take a second each.
import { randomUUID } from "node:crypto";

export function fakeAsks({ out, save, reply, sessionId, model, cwd, setMode }) {
  let n = 0;
  const ASK = {
    bash: ["Bash", { command: 'git push origin fix/session-ttl && gh pr create --title "Sessions last a week" --body "Longer cookie, secure flag" --base main', description: "Push the branch and open a pull request" }],
    edit: ["Edit", { file_path: cwd() + "/src/auth/session.ts", old_string: "const ttl = 60 * 60;\nreturn { cookie, ttl };", new_string: 'const ttl = 60 * 60 * 24 * 7;\nconst cookie = sign(id, { secure: true, sameSite: "lax" });\nreturn { cookie, ttl, renewedAt: Date.now() };' }],
    fetch: ["WebFetch", { url: "https://docs.stripe.com/api/subscriptions/update", prompt: "How do I change the price?" }],
    mcp: ["mcp__browser__browser_open_page", { url: "https://lizard.build/docs", wait: true }],
    plan: ["ExitPlanMode", { plan: "# Sessions that last a week\n\n## What changes\n\n1. `session.ts`: the cookie lives 7 days and is marked `secure`.\n2. `middleware.ts`: renew it once a day.\n3. A migration drops `sessions.old_ttl`.\n\n## Risks\n\n- People signed in today are signed out **once**.\n- The staging domain has no HTTPS." }],
    question: ["AskUserQuestion", { questions: [
      { question: "Which database should the app use?", header: "Database", multiSelect: false, options: [{ label: "Postgres (Recommended)", description: "Works with the current ORM, backups are included." }, { label: "SQLite on a volume", description: "One file, no server, but only one instance can write." }, { label: "Redis", description: "Fast, but you lose data on a crash unless AOF is on." }] },
      { question: "Which regions do you want?", header: "Regions", multiSelect: true, options: [{ label: "us-east-1", description: "Closest to most users." }, { label: "eu-west-1", description: "Needed for EU customers." }] }] }],
  };
  const told = (message, extra) => { out({ type: "assistant", session_id: sessionId, message, ...extra }); save({ type: "assistant", uuid: randomUUID(), message }); };
  const said = (content) => ({ id: "msg_ask_" + n, type: "message", role: "assistant", model, content });

  // The ask of a prompt, as fake-claude.mjs keeps it: { id, req, done(answer) }.
  function ask(text) {
    const kind = /\bask (\w+)\b/.exec(text)?.[1];
    if (!ASK[kind]) return null;
    const id = "toolu_ask_" + (++n) + "_" + Date.now(), req = "req_ask_" + n, [name, input] = ASK[kind];
    told(said([{ type: "text", text: "I need your answer before I go on." }, { type: "tool_use", id, name, input }]));
    out({ type: "control_request", request_id: req, request: { subtype: "can_use_tool", tool_name: name, input, tool_use_id: id } });
    return { id, req, name, done(answer) {
      const yes = answer.behavior === "allow", answers = answer.updatedInput?.answers;
      const words = answers ? "User has answered your questions: " + Object.entries(answers).map(([q, a]) => `"${q}"="${a}"`).join(", ") : "Done.";
      const result = { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: yes ? words : answer.message || "The user doesn't want to proceed with this tool use.", is_error: !yes }] };
      out({ type: "user", session_id: sessionId, message: result }); save({ type: "user", uuid: randomUUID(), message: result });
      const to = (answer.updatedPermissions || []).find((p) => p.type === "setMode")?.mode || (yes && kind === "plan" ? "default" : "");
      if (to) { setMode(to); out({ type: "system", subtype: "status", status: null, permissionMode: to, session_id: sessionId }); }
      if (!yes && answer.interrupt) return false;
      const rules = (answer.updatedPermissions || []).map((p) => p.type === "setMode" ? "mode " + p.mode : p.type + " " + (p.rules || []).map((r) => r.toolName + (r.ruleContent ? `(${r.ruleContent})` : "")).join(" ") + " for " + p.destination).join("; ");
      reply(`Heard ${yes ? "yes" : "no"}${rules ? " with " + rules : ""}${answers ? ": " + Object.values(answers).join(" / ") : ""}.`);
      return true;
    } };
  }

  const STEPS = [
    ["Read", { file_path: cwd() + "/src/auth/session.ts" }],
    ["Bash", { command: `cd ${cwd()} && npm test`, description: "Run the tests" }],
    ["Bash", { command: "for f in $(git diff --name-only main); do npx prettier --check \"$f\" || exit 1; done", description: "Check the format of the changed files and show the ones that fail" }],
    ["Bash", { command: `export API_TOKEN=key_never_shown; cd /tmp && curl -s "https://api.example.com/v1/items?token=key_never_shown" | head -c 300` }],
    ["mcp__browser__browser_open_page", { url: "https://lizard.build/docs" }],
    ["Write", { file_path: cwd() + "/notes.md", content: "Notes" }],
  ];
  async function oneByOne() {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const event = (e) => out({ type: "stream_event", session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), event: e });
    for (const [name, input] of STEPS) {
      const id = "toolu_step_" + (++n) + "_" + Date.now(), message = said([{ type: "tool_use", id, name, input }]);
      event({ type: "message_start", message: { ...message, content: [], usage: { input_tokens: 10, output_tokens: 0 } } });
      await wait(700);
      event({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } });
      if (name === "Write") await wait(700);
      told(message);
      event({ type: "content_block_stop", index: 0 });
      event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1240 } });
      event({ type: "message_stop" });
      await wait(900);
      const result = { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Done." }] };
      out({ type: "user", session_id: sessionId, message: result }); save({ type: "user", uuid: randomUUID(), message: result });
    }
    reply("All of it is done, " + "and here is what I found, ".repeat(8) + "one by one.", 60);
  }

  // True when the turn is over with this.
  function trouble(text) {
    if (/\bone by one\b/.test(text)) { oneByOne(); return true; }
    const limit = /\blimit (warn|hit)\b/.exec(text)?.[1];
    if (limit) out({ type: "rate_limit_event", session_id: sessionId, rate_limit_info: { status: limit === "hit" ? "rejected" : "allowed_warning", rateLimitType: "five_hour", utilization: limit === "hit" ? 1 : 0.87, resetsAt: Math.floor(Date.now() / 1000) + 5400 } });
    if (/\btodo list\b/.test(text)) {
      const id = "toolu_todo_" + (++n) + "_" + Date.now(), step = (content, status, activeForm) => ({ content, status, activeForm });
      told(said([{ type: "tool_use", id, name: "TodoWrite", input: { todos: [step("Find why sessions end", "completed", "Finding why"), step("Renew the cookie once a day", "in_progress", "Renewing the cookie"), step("Run the tests", "pending", "Running the tests")] } }]));
      const result = { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Todos have been modified successfully." }] };
      out({ type: "user", session_id: sessionId, message: result }); save({ type: "user", uuid: randomUUID(), message: result });
    }
    // A file cut in half: the API refuses it, the CLI takes it out and goes on.
    if (/\bbroken picture\b/.test(text)) told({ ...said([{ type: "text", text: "API Error: an image in the conversation could not be processed and was removed. Re-read the file with a different approach if you still need it." }]), model: "<synthetic>" }, { error: "invalid_request" });
    if (!/\bapi error\b/.test(text)) return false;
    n++;
    const words = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
    told({ ...said([{ type: "text", text: words }]), model: "<synthetic>" }, { error: "overloaded" });
    out({ type: "result", subtype: "success", is_error: true, duration_ms: 420, num_turns: 1, result: words, session_id: sessionId, usage: { input_tokens: 10, output_tokens: 12 } });
    return true;
  }
  return { ask, trouble };
}
