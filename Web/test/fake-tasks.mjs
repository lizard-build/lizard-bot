// Background work as the real CLI reports it (recorded from claude 2.1.346, stream-json): agents,
// commands that fail, commands moved to the background by their timeout, and stop_task. No text
// says in the stream that a job ended, only system events; the session file gets a
// <task-notification>, as a queued_command attachment when it came in the middle of a turn.
//   "start two agents"   one ends after 4 s, the other works until it is stopped
//   "ask an agent"       the reply waits for this one
//   "failing command"    a background command that exits with 7 after 1.5 s
//   "long command"       a foreground command its timeout moves to the background; it ends 5 s later
//   "watch the site"     a real process in the background: it prints, works and listens on a port
//   "work in <folder>"   goes to that folder and changes a.txt there
//   "replay <file>"      sends a recorded stream, line by line
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export function fakeTasks({ out, save, reply, init, file, sessionId, model, busy, cwd, setCwd }) {
  const jobs = new Map(); // running background jobs, by task id
  let n = 0;
  const id = (p) => p + (Date.now() % 1e6).toString(36) + (++n);
  const sys = (subtype, o) => out({ type: "system", subtype, ...o, written_at: new Date().toISOString(), session_id: sessionId, uuid: randomUUID() });
  const list = () => sys("background_tasks_changed", { tasks: [...jobs.values()].map((j) => ({ task_id: j.id, task_type: j.type, description: j.description, start_time: j.at,
    ...(j.type === "local_agent" ? { subagent_type: "general-purpose", accepts_messages: true } : {}) })) });
  const say = (o) => { out({ type: o.role, session_id: sessionId, parent_tool_use_id: null, message: o }); save({ type: o.role, uuid: randomUUID(), message: o }); };
  const use = (name, input) => {
    const tool = id("toolu_");
    say({ role: "assistant", id: id("msg_"), type: "message", model, content: [{ type: "tool_use", id: tool, name, input }], usage: { input_tokens: 10, output_tokens: 20 } });
    return tool;
  };
  const answer = (tool, content, is_error = false) => say({ role: "user", content: [{ type: "tool_result", tool_use_id: tool, content, ...(is_error ? { is_error } : {}) }] });
  // What a background command prints goes to a file, and claude writes there how it ended.
  const outputs = join(process.env.CLAUDE_CODE_TMPDIR || tmpdir(), "claude-" + process.getuid(), cwd().replace(/[^a-zA-Z0-9]/g, "-"), sessionId, "tasks");
  const output = (job) => join(outputs, job.id + ".output");
  const print = (job, text) => { mkdirSync(outputs, { recursive: true }); appendFileSync(output(job), text); };
  function start(job) {
    job.at = Date.now(); jobs.set(job.id, job); list();
    sys("task_started", { task_id: job.id, tool_use_id: job.tool, description: job.description, is_backgrounded: true, task_type: job.type,
      ...(job.type === "local_agent" ? { subagent_type: "general-purpose", spawn_depth: 1, prompt: job.prompt } : {}) });
  }
  // status: completed, failed or stopped. `wake`: what claude says in the turn it starts by itself.
  function end(job, status, summary, wake) {
    if (!jobs.delete(job.id)) return;
    clearInterval(job.timer);
    const output_file = output(job);
    job.child?.kill("SIGKILL");
    if (job.type === "local_bash") print(job, status === "stopped" ? "\n[killed]\n" : `\n[exited with code ${/exit code (\d+)/.exec(summary)?.[1] || 0}]\n`);
    sys("task_updated", { task_id: job.id, patch: { status: status === "stopped" ? "killed" : status, end_time: Date.now() } });
    sys("task_notification", { task_id: job.id, tool_use_id: job.tool, status, output_file, summary, duration_ms: Date.now() - job.at, ...(job.usage ? { usage: job.usage } : {}) });
    list();
    const note = `<task-notification>\n<task-id>${job.id}</task-id>\n<tool-use-id>${job.tool}</tool-use-id>\n<output-file>${output_file}</output-file>\n<status>${status}</status>\n<summary>${summary}</summary>${job.usage ? `\n<usage><subagent_tokens>${job.usage.total_tokens}</subagent_tokens><tool_uses>${job.usage.tool_uses}</tool_uses></usage>` : ""}\n</task-notification>`;
    if (busy()) save({ type: "attachment", uuid: randomUUID(), attachment: { type: "queued_command", prompt: note, commandMode: "task-notification" } });
    else {
      save({ type: "user", uuid: randomUUID(), origin: { kind: "task-notification" }, message: { role: "user", content: note } });
      if (wake) { init(); reply(wake); }
    }
  }
  const own = join(dirname(file), sessionId, "subagents");
  function agent(description, prompt, everyMs) {
    const input = { description, prompt, subagent_type: "general-purpose" }, tool = use("Agent", input);
    const job = { id: id("a"), type: "local_agent", tool, description, prompt };
    start(job);
    answer(tool, [{ type: "text", text: `Async agent launched successfully. (This tool result is internal metadata.)\nagentId: ${job.id} (internal ID - do not mention to user.)\nThe agent is working in the background. You will be notified automatically when it completes.` }]);
    mkdirSync(own, { recursive: true });
    const log = (type, message) => {
      out({ type, session_id: sessionId, parent_tool_use_id: tool, subagent_type: "general-purpose", task_description: description, message });
      appendFileSync(join(own, `agent-${job.id}.jsonl`), JSON.stringify({ type, isSidechain: true, agentId: job.id, sessionId, uuid: randomUUID(), timestamp: new Date().toISOString(), message }) + "\n");
    };
    appendFileSync(join(own, `agent-${job.id}.jsonl`), JSON.stringify({ type: "user", isSidechain: true, agentId: job.id, sessionId, message: { role: "user", content: prompt } }) + "\n");
    let step = 0;
    job.timer = setInterval(() => {
      const t = id("toolu_"), m = id("msg_"), what = "step " + ++step;
      // One message, its blocks one event each.
      log("assistant", { role: "assistant", id: m, type: "message", model, content: [{ type: "text", text: `Now I print ${what}.` }], usage: { input_tokens: 900, output_tokens: 30 } });
      log("assistant", { role: "assistant", id: m, type: "message", model, content: [{ type: "tool_use", id: t, name: "Bash", input: { command: `echo ${what}`, description: `Print ${what}` } }], usage: { input_tokens: 900, output_tokens: 30 } });
      job.usage = { total_tokens: 10000 + step * 700, tool_uses: step, duration_ms: Date.now() - job.at };
      sys("task_progress", { task_id: job.id, tool_use_id: tool, description: `Running Print ${what}`, subagent_type: "general-purpose", usage: job.usage, last_tool_name: "Bash" });
      log("user", { role: "user", content: [{ type: "tool_result", tool_use_id: t, content: what + " printed" }] });
    }, everyMs);
    job.report = (text) => log("assistant", { role: "assistant", id: id("msg_"), type: "message", model, content: [{ type: "text", text }], usage: { input_tokens: 900, output_tokens: 30 } });
    return job;
  }
  return {
    // The user's Stop on one job: claude ends it and tells itself.
    stop(taskId) { const job = jobs.get(taskId); if (!job) return false; end(job, "stopped", job.description, job.type === "local_agent" && "I see that one agent was stopped."); return true; },
    // Stop on the turn ends the agents too; commands go on.
    interrupt() { for (const job of [...jobs.values()]) if (job.type === "local_agent") end(job, "stopped", job.description); },
    prompt(text) {
      if (/\bstart two agents\b/i.test(text)) {
        const a = agent("Count the lines", "Count the lines of every file and report the number.", 700);
        agent("Read the docs", "Read the docs and say what is missing.", 700);
        reply("Both agents work now.");
        setTimeout(() => { a.report("There are 42 lines."); end(a, "completed", "There are 42 lines.", "The first agent counted 42 lines."); }, 4000);
        return true;
      }
      if (/\bask an agent\b/i.test(text)) {
        const tool = use("Agent", { description: "Answer at once", prompt: "Say hi.", subagent_type: "general-purpose" }), task_id = id("a");
        sys("task_started", { task_id, tool_use_id: tool, description: "Answer at once", is_backgrounded: false, task_type: "local_agent", subagent_type: "general-purpose" });
        setTimeout(() => {
          sys("task_notification", { task_id, tool_use_id: tool, status: "completed", summary: "hi", usage: { total_tokens: 12290, tool_uses: 0 } });
          answer(tool, [{ type: "text", text: `hi\nagentId: ${task_id} (use SendMessage with to: '${task_id}' to continue this agent)\n<usage>subagent_tokens: 12290\ntool_uses: 0\nduration_ms: 700</usage>` }]);
          reply("The agent said hi.");
        }, 700);
        return true;
      }
      if (/\bfailing command\b/i.test(text)) {
        const tool = use("Bash", { command: "cd /tmp && npm start && sleep 2; exit 7", description: "Run the checks", run_in_background: true });
        const job = { id: id("b"), type: "local_bash", tool, description: "Run the checks" };
        start(job);
        answer(tool, `Command running in background with ID: ${job.id}. Output is being written to: ${output(job)}. You will be notified when it completes.`);
        print(job, "3 checks\n\x1b[31mFAIL\x1b[0m the header is cut\n");
        reply("The checks run in the background.");
        setTimeout(() => end(job, "failed", 'Background command "Run the checks" failed with exit code 7', "The checks failed."), 1500);
        return true;
      }
      if (/\blong command\b/i.test(text)) {
        const tool = use("Bash", { command: "make everything", description: "Build everything", timeout: 2000 });
        const job = { id: id("b"), type: "local_bash", tool, description: "Build everything" };
        setTimeout(() => {
          start(job);
          answer(tool, `Command did not complete within its 2s timeout and was moved to the background (ID: ${job.id}). Output is being written to: ${output(job)}. You will be notified when it completes.`);
          print(job, "");
          reply("The build goes on in the background.");
          setTimeout(() => end(job, "completed", 'Background command "Build everything" completed (exit code 0)', "The build is ready."), 5000);
        }, 700);
        return true;
      }
      if (/\bwatch the site\b/i.test(text)) {
        const command = "npm run site", tool = use("Bash", { command, description: "Watch the site", run_in_background: true });
        const job = { id: id("b"), type: "local_bash", tool, description: "Watch the site" };
        print(job, "");
        const file = openSync(output(job), "a"), own = process.pid;
        job.child = spawn(process.execPath, ["-e", `require("http").createServer().listen(0, "127.0.0.1"); let n = 0;
          setInterval(() => { if (process.ppid !== ${own}) process.exit(); console.log("\x1b[32mGET\x1b[0m /page-" + ++n + " 200"); }, 700);
          setInterval(() => { const t = Date.now(); while (Date.now() - t < 150); }, 200);`], { stdio: ["ignore", file, file] });
        start(job);
        answer(tool, `Command running in background with ID: ${job.id}. Output is being written to: ${output(job)}. You will be notified when it completes.`);
        reply("The site is being watched.");
        return true;
      }
      const tape = /\breplay (\S+)/i.exec(text);
      if (tape) {
        const lines = readFileSync(tape[1], "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type !== "control_response" && l.type !== "control_request");
        const next = () => { const l = lines.shift(); if (!l) return; out({ ...l, session_id: sessionId }); if (l.message && !l.parent_tool_use_id) save({ type: l.type, uuid: randomUUID(), message: l.message }); setTimeout(next, 15); };
        next();
        return true;
      }
      const go = /\bwork in (\S+)/i.exec(text);
      if (go) {
        const to = resolve(cwd(), go[1]), tool = use("Bash", { command: `cd ${to} && echo more >> a.txt`, description: "Change a.txt in " + basename(to) });
        appendFileSync(join(to, "a.txt"), "more\n");
        answer(tool, "");
        const edit = use("Edit", { file_path: join(to, "b.txt"), old_string: "x", new_string: "y" });
        writeFileSync(join(to, "b.txt"), "y\n");
        answer(edit, "The file has been updated.");
        reply("Changed two files there.");
        setCwd(to);
        return true;
      }
      return false;
    },
  };
}
