# Supported custom events

Choux listens for selected request events sent by applications running inside a Ptys session. Ptys injects `PTYS_EVENT_ENDPOINT` into each session; applications send an event to that endpoint and receive the user's response from the same HTTP request.

## `choux.question`

Use `choux.question` to ask the user to choose an option. Choux presents it immediately in a global dialog, even when the originating session is not focused.

The event must be a Ptys request event (`request: true`). Its `data` is:

```json
{
  "title": "Optional short title",
  "message": "May the agent modify package.json?",
  "options": [
    { "id": "allow-once", "label": "Allow once" },
    { "id": "deny", "label": "Deny", "description": "Do not change any files" }
  ],
  "notes": true,
  "blocks": [
    { "kind": "command", "command": "npm test -- --run", "cwd": "/home/you/project", "badges": ["sandbox disabled"] },
    { "kind": "fields", "title": "Read a file", "fields": [{ "label": "File", "value": "/home/you/project/src/app.ts" }] },
    { "kind": "diff", "path": "src/app.ts", "before": "const port = 3000", "after": "const port = 8080" }
  ]
}
```

`message` must be non-empty. Include at least one option, and give every option a unique, non-empty `id` and `label`. `title` and `description` are optional. Choux renders all fields as plain text.

### Blocks

`blocks` is optional structured detail, drawn between the message and the
options. Use it instead of pasting the same content into `message` - Choux gives
each block its own presentation.

| `kind` | Fields | Shown as |
| --- | --- | --- |
| `command` | `command` (required), `cwd`, `badges` | The command in a monospace panel, with the working directory and any badges in its header |
| `fields` | `fields` (required: `{ label, value }` entries), `title` | A labelled list - a URL and what is being asked of it, a path and a line range. Entries with an empty `label` or `value` are dropped; a block left with none is dropped whole |
| `diff` | `before`, `after` (at least one non-empty), `path`, `badges` | The change between the two texts, insertions and deletions marked inline. Leave `before` empty for content that is entirely new - the header then reads "New content" instead of "Change" |

Keep `message` a one-line summary when you send blocks; it is the sentence above
the panel, not a second copy of the payload.

A block whose `kind` this Choux build does not know, or that is missing its
required field, is dropped - the rest of the question is still shown. A sender
may therefore emit newer block kinds without checking the client version, but
must keep `message` meaningful on its own.

### Withdrawing a question the sender no longer needs

An agent may offer the same choice in two places at once - Claude Code shows a
diff in its IDE while its hook asks here. Whichever one is answered, the other
must stop waiting, and the sending process cannot always say so itself.

Send `origin` with the question to let Choux resolve that:

```json
{
  "agent": "opencode",
  "agentSessionId": "ses_01ABC",
  "tool": "Bash",
  "toolUseId": "call_01ABC",
  "permissionId": "per_01ABC",
  "pane": "%3",
  "tmuxServer": "/tmp/tmux-1000/default,302401",
  "at": 1785510777123
}
```

`agent` is required, the rest optional. [Identity fields](#identity-fields)
describes each one and which agent supplies it. A field Choux cannot use, such as
a number where text belongs, is dropped on its own and the question is still
shown.

A question is withdrawn - answered with
`{ "cancelled": true }` - when a `choux.agent.state` event from the same
`agentSessionId` either

- reports `PostToolUse`, `PostToolUseFailure` or `PermissionDenied` carrying the
  question's own `toolUseId`: that one tool call was settled elsewhere, or
- reports `Stop`, `SessionEnd` or `SessionStart`: the run is over, so nothing it
  asked is still awaited.

If the user's own answer is already being sent at that moment, Choux lets it
finish and sends the cancelled reply only when that answer was not sent or its
delivery is unknown. Ptys accepts whichever reply reaches it first.

Nothing else withdraws a question. An agent asking about several tool calls at
once keeps every one of them queued, and each is answered in turn; a report that
the run merely moved on is not treated as an answer, because the run may be
starting the next of those calls. `turnId`, `permissionId`, `pane`, `tmuxServer`
and `at` are recorded with the question and withdraw nothing at present.
Questions without an `origin`, without a
`toolUseId`, and those from other agent runs, survive until answered or expired.

An agent whose permission request carries no tool-call identifier - neither
Codex's nor Claude Code's documented payload does - should still send `agentSessionId`, and must not invent a `toolUseId`: an
identifier that matches no real tool call withdraws nothing, and one guessed from
a tool name withdraws the wrong question. The run-end rule then does the work,
which is enough for an agent that asks about one call at a time.

`notes` controls the free-text note field. Send `false` to present the options alone, for a request where a note has nowhere to go. It defaults to `true`, so a request that omits it still offers the note.

### Send with the Ptys CLI

From a command running inside a Ptys session:

```bash
ptys event --request --timeout 60 '{
  "type": "choux.question",
  "data": {
    "title": "Permission needed",
    "message": "May the agent modify package.json?",
    "options": [
      { "id": "allow-once", "label": "Allow once" },
      { "id": "deny", "label": "Deny" }
    ]
  }
}'
```

`--timeout` is in seconds. Use `--timeout 0` to wait indefinitely. The CLI prints
the reply event's `data` alone - `{ "answer": … }` or `{ "cancelled": true }` -
not the envelope the HTTP endpoint returns. A finite timeout arrives as the
request's `ttl`, and the dialog counts it down; an unlimited request shows no
countdown.

### Send with `PTYS_EVENT_ENDPOINT`

On Unix, Ptys normally sets this to `http+unix:<socket>:/v1/events`.
That is a control-socket address, not a URL accepted by browser `fetch` or
`new URL`. Use `ptys event` (shown above), or an HTTP client that supports
Unix sockets and this address format. Do not send the endpoint to `fetch`.

Applications set `timeoutSeconds`; they do not send `ttl`. Ptys includes `ttl` only on the WebSocket request frame sent to clients. It is `0` for an unlimited request.

### Read the response

The HTTP endpoint returns the reply as an envelope; `ptys event --request` prints
only its `data`. A selected option returns:

```json
{
  "sessionId": "the-originating-session",
  "type": "choux.question.answer",
  "data": { "answer": "allow-once", "note": "Only for this change" }
}
```

`note` is optional and is supplied by the user. A request sent with `"notes": false` never carries one. Cancellation returns:

```json
{
  "sessionId": "the-originating-session",
  "type": "choux.question.answer",
  "data": { "cancelled": true, "note": "Ask again after tests pass" }
}
```

Check `data.cancelled === true` before reading `data.answer`.

Choux can be configured not to handle questions at all (Settings → Events →
"Handle question requests"). It then replies `{ "cancelled": true }` straight
away rather than staying silent, so senders are never left waiting on their
timeout. Always keep a local fallback for a cancelled reply.

The other two settings in that group decide what a question does to the app
window: "Bring Choux to the front" reveals and focuses it (on by default), and
"Follow sessions asking for input" additionally selects the session and
switches to its tmux window (off by default). Both also apply to an agent
reporting `waiting` through `choux.agent.state` below.

Choux's WebSocket reply contains only the reply `type` and `data`; Ptys restores the originating `sessionId` before returning this envelope to the application.

Ptys returns `409` if no event subscriber is connected or the session ends, and `504` if a finite request times out. When multiple clients are connected, Ptys accepts the first reply.

## `choux.agent.state`

Use `choux.agent.state` to report what an agent in the session is doing. Choux
shows it next to the session in the sidebar, and next to the individual tmux
window when the event carries a pane.

Unlike `choux.question`, this is a plain notification - send it **without**
`--request`. Ptys accepts it whether or not a client is listening, so a
reporting hook is safe to run when Choux is closed.

```json
{
  "agent": "claude-code",
  "event": "PreToolUse",
  "at": 1785510777123,
  "pane": "%3",
  "tmuxServer": "/tmp/tmux-1000/default,302401",
  "pid": 302457,
  "cwd": "/home/you/project",
  "agentSessionId": "0f3c…",
  "tool": "Bash",
  "turnId": "550e8400-e29b-41d4-a716-446655440000",
  "toolUseId": "toolu_01ABC…",
  "detail": "npm test",
  "message": "Claude needs your permission to use Bash"
}
```

`agent`, `event` and `at` (epoch milliseconds) are required; everything else is
optional. `at` also orders events - hooks are separate processes, so a payload
older than the state Choux already holds is dropped.

`pane` is the tmux pane id (`$TMUX_PANE`). One Ptys session hosting a tmux
client covers every window in that client, so without a pane Choux can only
attribute the state to the whole session. Pass it whenever the reporter knows
it, together with `tmuxServer`: two tmux servers can both have a pane `%3`.

`turnId`, `permissionId`, `tmuxServer` and `permissionDecision` are described
under [Identity fields](#identity-fields). Choux drops a value it cannot use and
keeps the report. A wrong type in any other field drops the whole report.

Choux understands these `event` names and ignores any other. They are hook names
Claude Code and Codex share; an agent with a different lifecycle should map onto
the closest of them rather than invent a name, which would simply be dropped.

| `event` | Shown as |
| --- | --- |
| `SessionStart` | Idle, with no subagents |
| `UserPromptSubmit`, `PostToolUse`, `PostCompact` | Working |
| `PreToolUse` | the `tool` name; a `Task` tool also counts a subagent |
| `PermissionRequest`, `Notification` | Awaiting approval |
| `SubagentStart` | one more subagent |
| `SubagentStop` | one fewer subagent |
| `PreCompact` | Compacting |
| `Stop` | Idle, with no subagents |
| `SessionEnd` | the entry is dropped |

An agent that reports subagents explicitly sends `SubagentStart`; Claude Code has
no such hook, so its `Task` tool call is counted instead. Do not send both for
one subagent.

Keep `detail` short - it is a one-line hint, not a payload. Do not send file
contents or diffs.

State that stops being refreshed expires after ten minutes. Choux also drops
state for a pane once tmux no longer lists it, and for a session once that
session exits, so an agent that is killed without reporting `SessionEnd` still
disappears.

`ptys` supplies `sessionId`; sending your own is an error.

### Reporting a permission reply

When the agent learns that its own permission request was answered, report it
with one of these event names and add `permissionDecision`:

| Reply | `event` | `permissionDecision` |
| --- | --- | --- |
| Approved | `PreToolUse` with the tool that now runs, or `PostToolUse` for a subagent tool that was already counted | `approved` |
| Denied | `PermissionDenied` | `denied` |

Those are the only two values. Leave the field out when the reply is anything
else, or when an event only suggests an approval - a tool that starts running
says nothing about who allowed it. Do not invent an event name for the reply: a
Choux that does not know the name ignores the event.

`PermissionDenied` is not a state of its own. It withdraws the question for the
same `toolUseId`, and leaves the status as it was until the next event.

## Identity fields

These optional fields say which turn, request, pane and moment an event belongs
to. They mean the same on a question's `origin` and on `choux.agent.state` data,
where every field sits at the top level.

| Field | Meaning |
| --- | --- |
| `agentSessionId` | The agent's own session or run ID |
| `turnId` | The agent's ID for the turn, or for the user prompt that started it |
| `toolUseId` | The agent's ID for one tool call |
| `permissionId` | The agent's own ID for one permission request. It is neither the `requestId` Ptys gives the question nor a `toolUseId` |
| `pane` | The tmux pane ID, from `$TMUX_PANE` |
| `tmuxServer` | The tmux server that owns `pane`, as `<socket path>,<server pid>` |
| `at` | Epoch milliseconds when the sender saw the event. Required on `choux.agent.state`, optional on `origin` |

Copy an ID exactly as the agent gives it, and leave out any the agent does not
supply. Never derive one from a tool name, a message ID or the time. The bundled
integrations also leave out a `turnId`, `permissionId` or `tmuxServer` longer
than 512 characters.

### Which agent supplies which ID

| | Claude Code | Codex | OpenCode 1.x |
| --- | --- | --- | --- |
| `agentSessionId` | `session_id` | `session_id` | `sessionID` |
| `turnId` | `prompt_id`, absent until the first prompt | `turn_id`, absent on `SessionStart` and `SessionEnd` | Not supplied. The `messageID` on a permission is one assistant message, not a turn |
| `toolUseId` on tool events | `tool_use_id` | `tool_use_id` | `callID` |
| `toolUseId` on a permission request | Not in the documented payload. Passed on if a payload has it | Not supplied | `callID`, only when a tool call asked |
| `permissionId` | Not supplied | Not supplied | `id` when asked, `requestID` or the older `permissionID` when answered |
| `permissionDecision` | Not reported | Not reported | From the reply: `once` and `always` are `approved`, `reject` is `denied` |

The bundled integrations take `pane`, `tmuxServer` and `at` from their own
environment and clock for all three agents.

### `tmuxServer`

tmux sets `$TMUX` to `<socket path>,<server pid>,<session index>`. Drop the
session index and send the rest unchanged. Split from the right, because a socket
path may contain a comma. Do not resolve symlinks: tmux reports the path as the
server was started with it, and the value equals the output of

```bash
tmux display-message -p '#{socket_path},#{pid}'
```

Run that command with `tmux -u` or a UTF-8 locale. In another locale tmux prints
`_` for each non-ASCII character of the path, while `$TMUX` keeps it. Leave
`tmuxServer` out when `$TMUX` is unset or has another form.

### `at`

`at` is the wall clock of the machine and process that send the event, read when
the event is seen and before any lookup or network call. Values are comparable
only between events from the same source, for example a question and a later
`Stop` from the same agent run. The agent may be on another machine, so a client
must not compare `at` with its own clock or with the time it received the event.
A wall clock can be set back, and two events can carry the same value.
