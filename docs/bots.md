# Sections, bots, routines, the board: what the host and the panel tell each other

The host (`host/src/bots/`) owns everything here. An app shows it and asks for changes; each change
goes to every app. All frames travel on the same WebSocket as the chats.

## A bot

A bot is a record in `state/bots.json` and a folder, `/workspace/bots/<slug>/` (`$LIZARD_BOTS_DIR`
in tests):

    JOB.md        who it is and what it does (the user edits it in Details, the bot may too)
    MEMORY.md     what it remembers (the same)
    skills/<n>/   its skills; a shared one is a link into /workspace/bots/.shared/skills/<n>
    AGENTS.md     written by the host before each turn: the rules, JOB.md, MEMORY.md, USER.md.
                  CLAUDE.md and GEMINI.md link to it: every agent reads one of the three by itself
    bot           a command: `./bot routine add …`, `./bot tell Scout '…'`, `./bot notify '…'`

`/workspace/bots/.shared/USER.md` holds what every bot knows about the user.

A bot's chats are ordinary chats of the host with these ids (`<b>` is the bot's id, `[a-z0-9]{8}`):

    bot-<b>            the bot's own chat, which goes on for ever
    bot-<b>-r<rid>     a routine that runs in a chat of its own
    bot-<b>-g<room>    what the bot says in a group (no app shows this chat)
    bot-<b>-s<sid12>   a conversation from before "Start fresh", read again (the last 12 letters and
                       digits of its id)

For such an id the host puts the bot's agent, folder, model, effort and conversation in `start`
itself, whatever the app sent. Conversations in a bot's folder are in no `chatList`.

## Frames from the host

`bots`: on every connect (after `ready`), and to every app after each change:

    { type: "bots", root: "/workspace/bots", tz: "Europe/Sofia", alarm: "ok" | "off" | "none",
      alarmWhy, hookWhy: string | null,       // why there is no alarm, no address
      bots: [ {
        id, name, chat: "bot-<b>",
        look: { color: "#10b981", shape: "gecko" | "chameleon" | …, image: "data:image/…" | null },
        agent: "claude" | "codex" | "gemini" | "grok" | "pi", model: string | null, effort: string | null,
        folder, sid: string | null,          // the conversation its chat holds now
        pinned, hidden, primary, muted, order, createdAt,
        last: { text, at, from: "bot" | "you" | "routine" } | null,
        chats: [ { sid, agent, title, at } ], // conversations from before "Start fresh", newest first
        skills: [ names ],                    // the shared skills it has
        routines: [ {
          id, name, prompt, on, fresh,        // fresh: each run in a new chat
          trigger: { kind: "every", minutes } | { kind: "daily", at: "09:00", days: [1..7] } |
                   { kind: "cron", expr } | { kind: "once", at: ms } | { kind: "webhook" } |
                   { kind: "watch", url | command, minutes },
          tz, nextAt: ms | null, hook: url | null, hookState: "ok" | "making" | "off" | null,
          runs: [ { id, at, endedAt, status: "running" | "ok" | "quiet" | "failed" | "missed", note, sid } ] // newest first, 20
        } ] } ],
      rooms: [ { id, name, bots: [ids], busy: [ids], last: { text, at, from } | null, unread: bool } ],
      skills: [ { name, description } ], servers: [ { name, url | command, bots: "all" | [ids] } ] }

`board`: the same way: `{ type: "board", tasks: [ { id, text, agent, model, effort, bot: id | null, createdAt } ] }`,
newest first. These are the cards of "To do" only; a started task is a chat, and the other columns
are chats by their state.

`roomMessage {roomId, message}`; `message = { id, at, from: "you" | <bot id>, text, failed? }`.

## Frames from an app

Each may carry `reqId`; the answer is `{ type: "botDone", reqId, ok, error?, id? }`, to that app.

    botsGet {tz}                      the frame `bots` and the frame `board` again; tz = the user's zone
    botSave {bot}                     without id: a new one (name, look, agent, model, effort, job)
    botRemove {botId}                 the record, chats and routines; its folder goes to .shared/removed
    botFresh {botId}                  a new conversation; the old one goes to `chats`
    botOrder {ids}
    botDetail {botId, reqId}          → botDetail { reqId, botId, job, memory, user, usage: [ {day, turns, tokens} ], files: [ {path, size, at} ],
                                          own: [ {name, description} ] }   the skills it wrote itself
    botText {botId, which: "job" | "memory" | "user", text}
    routineSave {botId, routine}  routineRemove {botId, routineId}  routineRun {botId, routineId}
    botSkill {botId, name, on}  skillSave {name, description, text}  skillRemove {name}
    skillGet {name, reqId}            → skillGet { reqId, name, description, text }
    hookMake                          makes the webhooks' app after it failed; the frame `bots` tells how it went
    serverSave {server}  serverRemove {name}
    boardSave {task}  boardRemove {taskId}
    roomSave {room: {id?, name, bots}}  roomRemove {roomId}  roomSend {roomId, text}  roomStop {roomId}
    roomLog {roomId, reqId}           → roomLog { reqId, roomId, messages }
    roomSeen {roomId}

## Turns nobody typed

A routine's run and a message from another bot are prompts in the bot's chat. Their text is one
block, whose first line is JSON; the panel draws the block as a gray line, never as the user's words,
live (`promptElsewhere`) and from the transcript alike:

    <routine>{"id":"…","name":"Morning brief","at":1767085200000,"why":"schedule"}
    …the routine's prompt…</routine>

    <from-bot>{"id":"…","name":"Scout","reply":false}
    …its message…</from-bot>

    <group>{"id":"<room>","name":"Launch"}
    …what the others said since…</group>

    <bot-note>…</bot-note>            something the host tells the bot before the user's own words
                                      (after a block, when there is one)

A push for a group carries the chat `room-<id>`.

A run with nothing to tell answers `NO_REPLY` and nothing else: no unread mark, no push, and the
panel shows "Nothing new" in gray in place of the reply.

## Faces

A bot's face is one of six lizard heads in one flat color: gecko, chameleon, frilled, iguana,
bearded, horned. `Web/pwa/faces.js` draws and moves them in code, as SVG. A head is one outline of 72
points, each on a spring; a state only says where the points and the parts (crest, eyes, tongue,
tail) should be, so one state grows out of another without a cut.

- `working`: it curls into a ball and rolls, its tail flies round it. `typing`: it is the middle one of
  three dots while the answer is written. `alert`: it turns into a "!" and back while the bot waits
  for the user. `done`: it jumps out of the ball once.
- `listening`: in the New bot window, while the user types. The big face there also breathes, looks
  around and shows its tongue (`live`).
- Any other face blinks or looks aside now and then, one at a time, so a list at rest draws nothing.
  One clock moves all heads; those out of sight wait.
- `botFaceState` (bots.inc.js) gives a tile its state. A row drawn again has a new tile, which goes on
  where the old one was.
- With "reduce motion" on, none of them move.
