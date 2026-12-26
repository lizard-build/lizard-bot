// Asks Lizard Crew's host before every tool call (host/src/pi/mod.rs decides or asks the user),
// and gives the model the note that comes with a refusal.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    const ask = JSON.stringify({ id: event.toolCallId, name: event.toolName, input: event.input });
    let said: { allow?: boolean; message?: string } = {};
    try { said = JSON.parse((await ctx.ui.input("lizard-bot-tool", ask, { signal: ctx.signal })) ?? "{}"); } catch {}
    if (said.allow !== true) return { block: true, reason: said.message || "The user denied this tool use." };
  });
  // How many messages a compaction leaves word for word, for the chat's history.
  pi.on("session_before_compact", (event, ctx) => {
    const from = event.branchEntries.findIndex((e) => e.id === event.preparation.firstKeptEntryId);
    const kept = from < 0 ? 0 : event.branchEntries.slice(from)
      .filter((e) => e.type === "message" && ["user", "assistant", "toolResult"].includes(e.message.role)).length;
    ctx.ui.notify("lizard-bot-kept " + kept);
  });
}
