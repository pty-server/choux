# Choux agent integrations

These integrations forward agent permission requests to Choux through a Ptys
`choux.question` event. Answer it in Choux to answer the agent. If Ptys is
unavailable, the dialog is cancelled, or an integration fails, the agent falls
back to its own normal permission prompt.

Each agent also reports what it is doing as a `choux.agent.state` event, so Choux
can show a live status next to the right session - and, in tmux, next to the right
window. Claude Code's plugin and OpenCode 2.x carry both halves; for Codex and
OpenCode 1.x the reporter is a second, optional install.

Questions and reports also carry the turn, subagent, permission, pane and tmux
server they belong to, as far as each agent supplies them. See
[Identity fields](../docs/supported-events.md#identity-fields).

## Requirements

- Ptys and Choux are running, with Choux connected to the originating Ptys
  server.
- Start the agent inside a Ptys session, so `PTYS_EVENT_ENDPOINT` is set.
- `ptys` must be discoverable from the agent process. The OpenCode permission
  plugin also checks the login shell's PATH, because OpenCode can inherit a PATH
  that the terminal only extends once its login shell starts.

When using tmux, propagate the endpoint before starting a fresh agent process:

```tmux
set -ga update-environment " PTYS_EVENT_ENDPOINT"
```

Detach and attach tmux from a Ptys session, then create a new window or pane.
Existing processes do not receive a newly added environment variable.

`update-environment` also keeps the tmux-tracked value current after a server
restart. All three integrations read it in preference to their own environment,
because a pane outlives the server that spawned it and keeps a token that is no
longer valid. Without the setting the tmux value is as stale as the inherited
one, so it is load-bearing for panes that are already running, not only for
fresh ones.

A stale token is rejected by the server rather than reported as an error, so
nothing appears in Choux and nothing is written anywhere. To check an endpoint:

```bash
curl -si -X POST "$PTYS_EVENT_ENDPOINT" \
  -H 'content-type: application/json' \
  -d '{"type":"choux.agent.state","data":{"agent":"probe"},"request":false}' | head -1
```

`202` means the token is live; `401 unauthorized` means it is stale. Running
`ptys event-listener` while the agent uses a tool is the other check - a healthy
install emits `choux.agent.state` events.

## Codex

Copy both scripts and merge the contents of `codex/hooks.json` into
`~/.codex/hooks.json`:

```bash
mkdir -p ~/.codex/hooks
cp integrations/codex/choux_permission_request.py ~/.codex/hooks/
cp integrations/codex/choux_agent_state.py ~/.codex/hooks/
```

The commands in the hook configuration assume this destination. Merge rather than
replace: keep any unrelated hooks you already have, and where `PermissionRequest`
already exists keep both Choux handlers in that group's `hooks` array. Codex
launches every matching command hook for an event concurrently, so their order in
that array decides nothing - what matters is that both are there. The reporter
posts the waiting state while the bridge sits on the question, and returns no
decision of its own, so it cannot affect the outcome. Start a new Codex session
afterwards and enable/trust the hooks if Codex asks.

Upgrading from an earlier copy of this integration means recopying
`choux_permission_request.py`. An installed script that emits `ptys.question`
rather than `choux.question` predates the rename and Choux ignores it.

A `Bash` request is sent as a `command` block. For `apply_patch`, the bridge
splits Codex's patch envelope by file and converts each change to the same native
`diff` block used by the Claude Code integration. New and updated files therefore
use Choux's inline diff display; delete-only sections use a labelled file field,
and an unrecognised patch falls back to a clipped raw preview. A patch too large
to send whole is first cut per file, then files are left out, added and changed
ones before deletions. The message counts both, a cut file says how many
characters are missing, and files left out are named under **Not shown**, up to a
limit past which the rest are counted. The command block
does not claim a working directory - Codex reports the turn's `cwd`, which is not
necessarily where the command runs. Every other tool, including MCP and extension
tools under their own canonical names, is sent as a `fields` block built from an
allowlist of useful arguments, falling back to a clipped preview. Arguments of any
request outside that list are named under **Not shown**, without their values. A
note left on **Deny** becomes the reason Codex is given.

The dialog offers **Allow** and **Deny** only. Codex's `PermissionRequest` hook
accepts nothing else - a persistent rule or a changed permission mode would be
rejected outright - so there is deliberately no "don't ask again" here.

The question carries `origin.agentSessionId`, Codex's `turn_id` as
`origin.turnId` and the time it was asked, so the end of that turn or of the run
withdraws it. Inside a subagent it also carries `agent_id` as `origin.subagentId`,
and then the end of that subagent withdraws it instead of the main agent's `Stop`.
It carries no `origin.toolUseId`: Codex's permission payload has no tool-call
identifier, and a fabricated one would withdraw the wrong question. A Codex
question therefore stays up until it is answered, its turn or run ends, or the
request times out.

Copies of `choux_permission_request.py` installed before `origin.turnId` and
`origin.at` were added give Choux no proof of which turn asked. Their questions stay
up when the run stops, until they are answered or time out. Recopy both scripts to
get the withdrawal back.

The bridge waits 60 seconds for an answer, under the 65-second hook timeout.
`CHOUX_QUESTION_TIMEOUT_SECONDS` overrides that; raise the hook's own `timeout`
alongside it, or Codex gives up first.

### Agent status

`choux_agent_state.py` is wired to every Codex lifecycle hook, so Choux shows the
run as idle, working, waiting, compacting, or on a named tool, and counts its
subagents. It posts directly to the Ptys control socket - no `ptys` process per
event - and always exits 0 without writing to stdout, so it cannot disturb Codex.

Codex does not emit `PreToolUse`/`PostToolUse` for every internal tool, so the
coarse working/idle state comes from `UserPromptSubmit` and `Stop`; tool events
sharpen it when they arrive. There is also no failed-tool event, so a tool that
fails can stay on screen until the next lifecycle event or the stale-state sweep.

Inside tmux the reporter tags each event with `$TMUX_PANE`, which is what lets
Choux attribute status to a single window instead of the whole session.

## Claude Code

Install the plugin from this repository's marketplace:

```bash
claude plugin marketplace add pty-server/choux
claude plugin install choux@pty-server
```

That wires the permission bridge and the agent status reporter together, without
touching the `hooks` object in `~/.claude/settings.json`. Start a new Claude Code
session afterwards. There is no version to bump and no script to recopy: the
marketplace tracks this repository, so an updated hook arrives on its own.
`claude plugin list` shows what is installed, and `claude plugin uninstall
choux@pty-server` removes it.

The plugin also carries a `ptys` skill, `claude-code/skills/ptys/SKILL.md`. It tells
Claude Code to run dev servers, watchers and other long-running commands as ptys
sessions, so you can see them in Choux, and how to wait for them, read their output
and stop them. Claude picks it up on its own when it fits, or you can type
`/choux:ptys`. `ptys read` and `ptys wait` need ptys 0.5.0 or newer; with an older
version the rest of the skill still works.

Upgrading from the manual install means removing it. The old copy and the plugin
both fire otherwise, and one permission request opens two Choux dialogs:

```bash
rm -f ~/.claude/hooks/choux_permission_request.py ~/.claude/hooks/choux_agent_state.py
```

Then delete the `choux_*` entries from the `hooks` object in
`~/.claude/settings.json`.

The `PermissionRequest` hook runs only when Claude Code is about to display a
native permission dialog.

A `Bash` request is sent as a `command` block, so Choux shows the command in a
monospace panel with its working directory and a badge when the sandbox is off.
`Read` and `WebFetch` are sent as a `fields` block - path and line range, URL
and what is being asked of it. `Edit` and `Write` are sent as a `diff` block:
`Edit` diffs its replaced text against the replacement, `Write` shows its
content as entirely new. Long content is cut, and a badge says how many
characters are not shown. Arguments of these tools with no place of their own are
listed under **Other arguments**. An MCP tool is always named together with its
server, and all its arguments are listed. Every other tool keeps the plain text
rendering.

Answers keep Claude Code's own yes/no wording rather than an allow/deny one of
their own. Beyond **Yes** and **No**, the dialog offers whatever Claude Code
suggested in the request's `permission_suggestions` - the same extra choices its
native prompt would show. An `addRules` suggestion becomes **Yes, don't ask
again**, described with the rules it writes and where (`Adds Bash(git commit *)
for this project`); a `setMode` suggestion becomes **Yes, all edits for this
session**. The chosen suggestion is returned verbatim as `updatedPermissions`,
so a compound command is covered per segment rather than by a prefix guessed
here. Identical suggestions - Claude repeats a group per segment - collapse into
one option. A request without suggestions simply offers yes and no.

A note left on **No** is passed back as the reason Claude Code is given.

Claude Code keeps its own approval open next to this one - the IDE integration
shows a diff for `Edit` and `Write` - and it does not stop the hook when that
one is answered, so the hook would sit on a dead request for its full minute.
The question therefore carries `origin.agentSessionId`, Claude Code's `prompt_id`
as `origin.turnId` and the time it was asked. When Claude Code reports that this
turn or the session ended, Choux answers the question as cancelled and the hook
exits at once. The state reporter sends those reports, and the plugin installs it
alongside the bridge. A report about another turn withdraws nothing. Claude Code
sends no `Stop` for a turn you interrupt, so a question from such a turn stays up
until the session ends or the request times out.

A subagent shares the session and prompt of the main agent, so both scripts pass on
`agent_id` as `subagentId`. A background subagent's question stays up when the
main agent stops, and ends with that subagent's own `SubagentStop`. That last part
needs Claude Code 2.1.345 or later. Versions before 2.1.311 also send
`SubagentStop` while the subagent still runs, and the payload names no version, so
on anything older than 2.1.345 the hook does not say which subagent stopped. The
question then stays up until the session ends or the request times out.

Claude Code's documented `PermissionRequest` payload has no `tool_use_id`, so a
question normally cannot name the tool call it guards, and one answered in the
IDE stays up until its turn or the session ends, or the request times out. The
hook passes `tool_use_id` on as `origin.toolUseId` if a payload has it, and then
the report of that same tool call finishing withdraws the question too.

### Agent status

`choux_agent_state.py` is wired to every Claude Code hook event, so it runs on
every tool call and Choux can show a live status next to the right session. It
posts directly to the Ptys control socket - no `ptys` process per event - and
always exits 0 without writing to stdout, so it cannot disturb the agent.

Inside tmux the reporter tags each event with `$TMUX_PANE`, which is what lets
Choux attribute status to a single window instead of the whole session. Panes
that started before `update-environment` was set have no endpoint and report
nothing - see the requirements above.

Like the permission hook, it prefers the tmux-tracked endpoint over its own
environment and falls back to the inherited one, treating any non-2xx answer as
a failed delivery.

## OpenCode

OpenCode 1.x and 2.x load plugins in different ways, so the files go to different
places. `opencode --version` shows which one you have. Checked with 1.19.6 and
2.5.1. Both use the same two source files, so a request looks the same in Choux.

### Install on OpenCode 1.x

```bash
mkdir -p ~/.config/opencode/plugins
cp integrations/opencode/choux-permission.js ~/.config/opencode/plugins/
cp integrations/opencode/choux-agent-state.js ~/.config/opencode/plugins/
```

`choux-permission.js` asks for approval in Choux. `choux-agent-state.js` shows
OpenCode's activity in the session list, and withdraws a question that was
answered in OpenCode. Restart OpenCode afterwards.

### Install on OpenCode 2.x

All four files go into one directory:

```bash
mkdir -p ~/.config/opencode/plugins/choux
cp integrations/opencode/{choux-agent-state,choux-permission,server,tui}.js ~/.config/opencode/plugins/choux/
```

Then restart the background service and OpenCode:

```bash
opencode service restart
```

`tui.js` does the work. It runs in the terminal that shows the session, so it knows
the right pane and Ptys session. A 2.x server plugin does not: one background
service is shared by every terminal and keeps the environment of the terminal that
started it. `server.js` does nothing, but without it the service reports the
directory as a failed plugin.

### Ask for approval

Merge `opencode/opencode.json` into `~/.config/opencode/opencode.json`. Its
`permission` entries make Bash and file edits ask for approval; without them
OpenCode normally allows most actions without a prompt. OpenCode 2.x reads this 1.x
form too. If your configuration already uses the 2.x `permissions` list, add these
rules there instead:

```json
{
  "permissions": [
    { "action": "shell", "resource": "*", "effect": "ask" },
    { "action": "edit", "resource": "*", "effect": "ask" }
  ]
}
```

### Upgrade

From 1.x to 2.x: remove the two single files, which 2.x lists as failed plugins,
and then follow the 2.x install above.

```bash
rm -f ~/.config/opencode/plugins/choux-permission.js ~/.config/opencode/plugins/choux-agent-state.js
```

If you still run 1.x as well, keep them. 1.x does not look into the `choux`
directory, and in 2.x the two failed entries do no harm.

To a newer version of this integration: copy all files for your OpenCode version
again and restart. Always update them together. A permission plugin from before
`permissionId` sends questions that a reply no longer matches: they stay up until
the tool call finishes, or until the timeout when the request was denied.

### What the question shows

A `bash` or `shell` request is sent as a `command` block with the whole command and
its working directory. If OpenCode names only the parts it checks, the question
says so. An `edit` request is sent as one `diff` block per file, with badges for new
and moved files. Deletions come first, each named under **Delete a file**. A patch
that the plugin cannot split is shown as it is.
Every other request is sent as a `fields` block with all arguments of the tool call.
A request that comes from inside another call, such as a script, also shows that
call.

Long content is cut to fit the Ptys limit, and a badge says how many characters are
missing. A change to many files is first cut per file, then files are left out,
added and changed ones before deletions. The message counts both. Everything cut or
left out is named under **Not shown**, up to a size, and the rest is counted there.
If OpenCode names no command, or the arguments of a call do not fit, the plugin does
not ask in Choux and OpenCode's own prompt decides.

Beyond **Yes** and **No**, the dialog offers **Yes, don't ask again** whenever
OpenCode says the request can be remembered - it answers `always`, which is
OpenCode's own persistent approval, so the rule it writes is the one OpenCode
would have written itself. **Yes** grants a single approval only.

A note left on **No** is passed back as the reason OpenCode is given.

OpenCode's own prompt stays open next to the question and either one can answer.
The plugin answers only after a clear choice in Choux. When Ptys or Choux is
missing, the time runs out, or the reply is cancelled or malformed, it answers
nothing and OpenCode's prompt keeps waiting. OpenCode applies its `deny` rules
before it asks, so an answer from Choux cannot override them.

### Agent status

The reporter sends every prompt, tool call, permission request and idle turn,
mapped onto the same event names the Claude Code reporter sends, so the session
list and the tmux window list treat both agents alike. Like that reporter it posts
directly to the Ptys control socket - no `ptys` process per event - prefers the
tmux-tracked endpoint, tags each event with `$TMUX_PANE`, and swallows its own
failures so it cannot disturb the agent.

The question carries `origin.agentSessionId` and OpenCode's own permission ID as
`origin.permissionId`, and the reporter sends both with each reply as
`permissionDecision`, so a request answered in OpenCode withdraws its Choux dialog
at once, and only that one. This also works for a request that no tool call made. On
1.x the permission plugin alone still works, but a request answered in OpenCode then
leaves its Choux dialog up until the timeout.

On 2.x:

- A terminal reports the session it shows and that session's subagents. A request
  from another session is sent once you open that session.
- A session counts as working until its background subagents have finished too.
- A request is sent about a quarter of a second after OpenCode asks, so that
  automatic approval in OpenCode opens no question.
- Two terminals that show the same session each open a question. Answering one
  withdraws the other.
- `opencode run`, `opencode mini`, the web and desktop apps and editors load no
  terminal plugins, so they send nothing to Choux.

## Files

- `codex/` — Codex `PermissionRequest` hook, the `choux.agent.state` reporter,
  their hook configuration, and the tests covering both scripts.
- `claude-code/` — the Claude Code plugin: its manifest, the hook configuration
  wiring both scripts, and the `PermissionRequest` bridge and `choux.agent.state`
  reporter themselves under `scripts/`, plus the `ptys` skill under `skills/`.
  Published through `.claude-plugin/marketplace.json` at the repository root.
- `opencode/` - the OpenCode permission plugin, the `choux.agent.state` reporter,
  the `tui.js` and `server.js` entry points for OpenCode 2.x, permission settings,
  and the tests covering all of them.
