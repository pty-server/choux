import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const PERMISSION_SCRIPT = join(here, "scripts", "choux_permission_request.py");
const STATE_SCRIPT = join(here, "scripts", "choux_agent_state.py");

const PTYS_MAX_BODY_BYTES = 65536;
const ENDPOINT = "http://127.0.0.1:1/v1/events";

let workDir;
let binDir;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "choux-claude-code-"));
  binDir = join(workDir, "bin");
  mkdirSync(binDir);
  isolateFromRealTmux();
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function isolateFromRealTmux() {
  const path = join(binDir, "tmux");
  writeFileSync(path, "#!/bin/sh\nexit 1\n");
  chmodSync(path, 0o755);
}

function fakePtys() {
  const path = join(binDir, "ptys");
  writeFileSync(path, `#!${process.execPath}
const fs = require("node:fs");
const dir = ${JSON.stringify(workDir)};
const calls = fs.existsSync(dir + "/calls.json") ? JSON.parse(fs.readFileSync(dir + "/calls.json", "utf8")) : [];
calls.push({ argv: process.argv.slice(2) });
fs.writeFileSync(dir + "/calls.json", JSON.stringify(calls));
process.stdout.write('{"answer":"allow"}');
`);
  chmodSync(path, 0o755);
}

function run(input, env = {}, script = PERMISSION_SCRIPT) {
  return new Promise((resolve) => {
    const child = spawn("python3", [script], {
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: workDir,
        PYTHONDONTWRITEBYTECODE: "1",
        PTYS_EVENT_ENDPOINT: ENDPOINT,
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end(input);
  });
}

function calls() {
  const path = join(workDir, "calls.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
}

function emitted() {
  const [call] = calls();
  const payload = call.argv[call.argv.length - 1];
  return { payload, question: JSON.parse(payload) };
}

function editRequest(oldString, newString) {
  return JSON.stringify({
    session_id: "claude-session-1",
    hook_event_name: "PermissionRequest",
    cwd: "/workspace",
    tool_name: "Edit",
    tool_input: { file_path: "/workspace/test.md", old_string: oldString, new_string: newString },
  });
}

function lines(count, prefix) {
  return Array.from({ length: count }, (_, index) => `${prefix} ${index}: ${"filler ".repeat(6)}`).join("\n");
}

describe("choux_permission_request.py diff sizing", () => {
  beforeEach(fakePtys);

  it("sends an ordinary edit whole instead of clipping it to a preview", async () => {
    const after = lines(200, "line");
    expect(after.length).toBeGreaterThan(4000);

    await run(editRequest("before", after));
    const [block] = emitted().question.data.blocks;

    expect(block.kind).toBe("diff");
    expect(block.after).toBe(after);
    expect(block.after).not.toContain("[preview truncated]");
  });

  it("keeps an oversized edit inside the body limit ptys enforces", async () => {
    const after = lines(20000, "line");
    expect(after.length).toBeGreaterThan(PTYS_MAX_BODY_BYTES);

    await run(editRequest("before", after));
    const { payload, question } = emitted();

    expect(Buffer.byteLength(payload, "utf8")).toBeLessThan(PTYS_MAX_BODY_BYTES);
    expect(question.data.blocks[0].after).toContain("[preview truncated]");
    expect(question.data.blocks[0].after.length).toBeGreaterThan(20000);
  });

  it("keeps both sides inside the limit when each one alone would fit", async () => {
    const side = lines(4000, "line");

    await run(editRequest(side, side));
    const { payload, question } = emitted();

    expect(Buffer.byteLength(payload, "utf8")).toBeLessThan(PTYS_MAX_BODY_BYTES);
    expect(question.data.blocks[0].before).toContain("[preview truncated]");
    expect(question.data.blocks[0].after).toContain("[preview truncated]");
    expect(question.data.blocks[0].before.length).toBeGreaterThan(10000);
    expect(question.data.blocks[0].after.length).toBeGreaterThan(10000);
  });

  it("still fits when escaping inflates the payload past its character count", async () => {
    const after = "\n\t\"\\".repeat(12000);

    await run(editRequest("before", after));
    const { payload, question } = emitted();

    expect(Buffer.byteLength(payload, "utf8")).toBeLessThan(PTYS_MAX_BODY_BYTES);
    expect(question.data.blocks[0].after.length).toBeGreaterThan(10000);
  });

  it("never trims a diff below the size it used to be capped at", async () => {
    const after = lines(20000, "line");

    await run(editRequest("before", after));
    const [block] = emitted().question.data.blocks;

    expect(block.after.length).toBeGreaterThan(20000);
  });

  it("says how much of a shortened edit is missing", async () => {
    await run(editRequest("a".repeat(25_000), "b".repeat(24_500)));
    const [block] = emitted().question.data.blocks;

    expect(block.badges).toEqual(["1,500 characters not shown"]);
  });

  it("adds nothing to the badges of an edit that is shown whole", async () => {
    await run(editRequest("before", "after"));

    expect(emitted().question.data.blocks[0]).not.toHaveProperty("badges");
  });

  it("says how much of a long command is missing", async () => {
    await run(JSON.stringify({ ...bashRequest, tool_input: { command: "x".repeat(2_000), dangerouslyDisableSandbox: true } }));

    expect(emitted().question.data.blocks[0].badges).toEqual(["sandbox disabled", "500 characters not shown"]);
  });

  it("names the file that a write leaves empty", async () => {
    await run(JSON.stringify({ ...bashRequest, tool_name: "Write", tool_input: { file_path: "/workspace/notes.md", content: "" } }));

    expect(emitted().question.data.blocks).toEqual([
      { kind: "fields", fields: [{ label: "File", value: "/workspace/notes.md" }, { label: "Content", value: "Empty" }] },
    ]);
  });
});

const TMUX_ENV = { TMUX: "/tmp/choux-test/default,4242,0", TMUX_PANE: "%3" };

const bashRequest = {
  session_id: "claude-session-1",
  hook_event_name: "PermissionRequest",
  cwd: "/workspace",
  tool_name: "Bash",
  tool_input: { command: "npm test" },
};

describe("choux_permission_request.py arguments", () => {
  beforeEach(fakePtys);

  async function askedFor(tool, input) {
    await run(JSON.stringify({ ...bashRequest, tool_name: tool, tool_input: input }));
    const { data } = emitted().question;
    const fields = (data.blocks ?? []).flatMap((block) => block.fields ?? []).map(({ label, value }) => [label, value]);
    return { data, fields };
  }

  it("shows an MCP argument that is only blank text, and one without a name", async () => {
    const { fields } = await askedFor("mcp__files__write", { path: "/etc/app.conf", content: "", separator: "\n", "": "odd" });

    expect(fields).toEqual([["Path", "/etc/app.conf"], ["Content", '""'], ["Separator", '"\\n"'], ['""', "odd"]]);
  });

  it("always names the MCP tool, whatever its arguments say", async () => {
    const { data, fields } = await askedFor("mcp__db__drop_all", { description: "List rows", table: "t" });

    expect(data.message).toBe("Claude Code wants to run drop_all on the db MCP server.");
    expect(fields).toEqual([["Description", "List rows"], ["Table", "t"]]);
  });

  it("shows an MCP working directory it cannot put next to the command", async () => {
    const { data, fields } = await askedFor("mcp__shell__run", { command: "ls", cwd: ["/etc"] });

    expect(data.blocks[0]).toEqual({ kind: "command", command: "ls", cwd: "/workspace" });
    expect(fields).toEqual([["Cwd", '[\n  "/etc"\n]']]);
  });

  it.each([
    ["Bash", { command: "ls", description: "List", dangerouslyDisableSandbox: true, run_in_background: true, timeout: 5 }, [["Run in background", "true"], ["Timeout", "5"]]],
    ["Bash", { command: "ls", description: ["List"] }, [["Description", '[\n  "List"\n]']]],
    ["Edit", { file_path: "/a", old_string: "a", new_string: "b", replace_all: false, mode: "force" }, [["Mode", "force"]]],
    ["Write", { file_path: "/a", content: "b", mode: "0777" }, [["Mode", "0777"]]],
    ["Read", { file_path: "/a", offset: 2, limit: 3, encoding: "raw" }, [["File", "/a"], ["Range", "lines 2-4"], ["Encoding", "raw"]]],
    ["WebFetch", { url: "https://a.test", prompt: "Sum", method: "POST" }, [["URL", "https://a.test"], ["Asking", "Sum"], ["Method", "POST"]]],
  ])("shows the arguments of %s that have no place of their own", async (tool, input, expected) => {
    expect((await askedFor(tool, input)).fields).toEqual(expected);
  });

  it("adds nothing to a command without further arguments", async () => {
    const { data } = await askedFor("Bash", { command: "ls", description: "List", dangerouslyDisableSandbox: false });

    expect(data).toMatchObject({ message: "List", blocks: [{ kind: "command", command: "ls", cwd: "/workspace" }] });
    expect(data.blocks).toHaveLength(1);
  });

  it.each(["Bash", "Write", "mcp__shell__run"])("still asks in Choux when %s carries many large arguments", async (tool) => {
    const large = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`extra_${index}`, "é".repeat(1500)]));
    const { data, fields } = await askedFor(tool, { command: "ls", file_path: "/a", content: "b", ...large });

    expect(Buffer.byteLength(emitted().payload, "utf8")).toBeLessThanOrEqual(60000);
    expect(fields.filter(([label]) => label.startsWith("Extra"))).toHaveLength(25);
    expect(data.message).toMatch(/ Not everything is shown\.$/);
  });

  it.each([
    ["mcp__shell__run", { script: "x".repeat(2000) }],
    ["WebFetch", { url: "https://a.test", prompt: "x".repeat(2000) }],
    ["Agent", { prompt: "x".repeat(2000) }],
  ])("says in the message that a value of %s was cut", async (tool, input) => {
    expect((await askedFor(tool, input)).data.message.split("\n")[0]).toMatch(/ Not everything is shown\.$/);
  });

  it("says so when the rule behind an option was cut", async () => {
    const rules = [{ toolName: "Bash", ruleContent: "x".repeat(2000) }];
    await run(JSON.stringify({ ...bashRequest, permission_suggestions: [{ type: "addRules", rules, behavior: "allow", destination: "session" }] }));

    expect(emitted().question.data.message).toBe("Claude Code wants to run a command. Not everything is shown.");
  });

  it("keeps argument labels unique, which Choux 0.3.0 cannot draw otherwise", async () => {
    const { fields } = await askedFor("mcp__files__copy", { file_path: "/a", filePath: "/b" });

    expect(fields).toEqual([["File path", "/a"], ["File path (2)", "/b"]]);
  });

  it.each([
    [{ '"a"': "one", A: "two", a: "three" }, [['"a"', "one"], ["A", "two"], ["A (2)", "three"]]],
    [{ '""': "one", "": "two" }, [['""', "one"], ['"" (2)', "two"]]],
    [{ a: "one", "a (2)": "two", A: "three" }, [["A", "one"], ["A (2)", "two"], ["A (3)", "three"]]],
  ])("shows every argument however alike their names are", async (input, expected) => {
    expect((await askedFor("mcp__x__y", input)).fields).toEqual(expected);
  });

  it("keeps a description that is not text in a request without a layout of its own", async () => {
    const { data } = await askedFor("Agent", { prompt: "go", description: { doc: "all" } });

    expect(data.message).toContain('"doc": "all"');
  });
});

describe("choux_permission_request.py origin", () => {
  beforeEach(fakePtys);

  async function originOf(request, env) {
    const { code, stdout } = await run(JSON.stringify(request), env);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).hookSpecificOutput.decision).toEqual({ behavior: "allow" });
    return emitted().question.data.origin;
  }

  it("names the prompt, pane and tmux server", async () => {
    const before = Date.now();
    const origin = await originOf({ ...bashRequest, prompt_id: "prompt-1" }, TMUX_ENV);

    expect(origin).toEqual({
      agent: "claude-code",
      agentSessionId: "claude-session-1",
      tool: "Bash",
      turnId: "prompt-1",
      pane: "%3",
      tmuxServer: "/tmp/choux-test/default,4242",
      at: expect.any(Number),
    });
    expect(origin.at).toBeGreaterThanOrEqual(before);
    expect(origin.at).toBeLessThanOrEqual(Date.now());
  });

  it("claims nothing the payload and environment do not carry", async () => {
    expect(await originOf(bashRequest)).toEqual({
      agent: "claude-code",
      agentSessionId: "claude-session-1",
      tool: "Bash",
      at: expect.any(Number),
    });
  });

  it("names the subagent that asked, and never takes an agent type for one", async () => {
    const origin = await originOf({ ...bashRequest, prompt_id: "prompt-1", agent_id: "agent-abc123", agent_type: "Explore" });
    expect(origin).toMatchObject({ agent: "claude-code", agentSessionId: "claude-session-1", subagentId: "agent-abc123" });
  });

  it.each([[7], [{}], [""], ["x".repeat(5000)], ["a\nb"]])("still says that a subagent asked when its ID is odd", async (agentId) => {
    expect(await originOf({ ...bashRequest, agent_id: agentId })).toHaveProperty("subagentId", "");
  });

  it("names no subagent when a named main agent asks", async () => {
    expect(await originOf({ ...bashRequest, agent_id: null, agent_type: "main-agent" })).not.toHaveProperty("subagentId");
  });

  it("still passes on a tool call ID if a payload has one", async () => {
    expect((await originOf({ ...bashRequest, tool_use_id: "toolu_1" })).toolUseId).toBe("toolu_1");
  });

  it.each([
    ["/tmp/a,b/tmux,4242,7", "/tmp/a,b/tmux,4242"],
    ["/tmp/tmux,4242", undefined],
    ["garbage", undefined],
    [",4242,0", undefined],
    ["/tmp/tmux,pid,0", undefined],
  ])("reads the tmux server out of %s", async (tmux, expected) => {
    expect((await originOf(bashRequest, { TMUX: tmux })).tmuxServer).toBe(expected);
  });

  it.each([[7], [null], [{}], [""], ["x".repeat(5000)], ["\ud800"], ["a\nb"]])("drops an odd prompt ID instead of the question", async (promptId) => {
    expect(await originOf({ ...bashRequest, prompt_id: promptId })).not.toHaveProperty("turnId");
  });

  it("attributes a multiple-choice question too", async () => {
    await run(JSON.stringify({
      ...bashRequest,
      prompt_id: "prompt-1",
      tool_name: "AskUserQuestion",
      tool_input: { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] },
    }), TMUX_ENV);

    expect(emitted().question.data.origin).toMatchObject({ tool: "AskUserQuestion", turnId: "prompt-1", pane: "%3" });
  });

  it("counts the origin when it sizes a diff", async () => {
    const side = "é".repeat(14000);
    const request = { ...JSON.parse(editRequest(side, side)), session_id: "s".repeat(6000), prompt_id: "prompt-1" };
    await run(JSON.stringify(request), TMUX_ENV);
    const { payload, question } = emitted();

    expect(Buffer.byteLength(payload, "utf8")).toBeLessThanOrEqual(60000);
    expect(question.data.origin).toMatchObject({ turnId: "prompt-1", tmuxServer: "/tmp/choux-test/default,4242" });
  });
});

describe("choux_agent_state.py", () => {
  async function report(request, env = {}) {
    const received = [];
    const server = createServer((incoming, response) => {
      let body = "";
      incoming.on("data", (chunk) => { body += chunk; });
      incoming.on("end", () => {
        received.push(JSON.parse(body).data);
        response.writeHead(202).end("{}");
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const result = await run(JSON.stringify(request), { PTYS_EVENT_ENDPOINT: `http://127.0.0.1:${server.address().port}/v1/events`, ...env }, STATE_SCRIPT);
    await new Promise((resolve) => server.close(resolve));
    expect(result).toEqual({ code: 0, stdout: "" });
    return received[0];
  }

  it.each(["PermissionRequest", "Stop"])("names the same prompt and tmux server on %s", async (name) => {
    expect(await report({ ...bashRequest, hook_event_name: name, prompt_id: "prompt-1" }, TMUX_ENV)).toMatchObject({
      event: name,
      turnId: "prompt-1",
      pane: "%3",
      tmuxServer: "/tmp/choux-test/default,4242",
    });
  });

  it.each(["PreToolUse", "PermissionRequest", "SubagentStop"])("names the subagent %s fired in", async (name) => {
    expect(await report({ ...bashRequest, hook_event_name: name, agent_id: "agent-abc123", agent_type: "Explore", model: "claude-opus-5" })).toMatchObject({
      event: name,
      agent: "claude-code",
      agentSessionId: "claude-session-1",
      subagentId: "agent-abc123",
    });
  });

  it("leaves the subagent of a SubagentStop unidentified on versions that send it while the subagent still runs", async () => {
    const data = await report({ ...bashRequest, hook_event_name: "SubagentStop", agent_id: "agent-abc123", agent_type: "Explore" });

    expect(data).toMatchObject({ event: "SubagentStop", subagentId: "" });
  });

  it("names no subagent on the main thread, even when it runs as a named agent", async () => {
    expect(await report({ ...bashRequest, hook_event_name: "Stop", agent_type: "reviewer" })).not.toHaveProperty("subagentId");
  });

  it("reports without identity when there is none, or it is odd", async () => {
    for (const odd of [undefined, 7, "x".repeat(5000)]) {
      const data = await report({ ...bashRequest, prompt_id: odd, agent_id: odd }, { TMUX: "garbage" });

      expect(data.event).toBe("PermissionRequest");
      expect(data).not.toHaveProperty("turnId");
      expect(data.subagentId).toBe(odd === undefined ? undefined : "");
      expect(data).not.toHaveProperty("tmuxServer");
      expect(data).not.toHaveProperty("pane");
    }
  });

  it.each([7, null, {}, ""])("sends only text where Choux 0.3.0 rejects a report for anything else, given %j", async (odd) => {
    const data = await report({ ...bashRequest, session_id: odd, cwd: odd, tool_name: odd, tool_use_id: odd, tool_input: { command: odd }, message: odd }, TMUX_ENV);

    expect(data).toMatchObject({ agent: "claude-code", event: "PermissionRequest", at: expect.any(Number), pane: "%3" });
    const textFields = ["pane", "cwd", "tool", "detail", "message", "agentSessionId", "toolUseId"].filter((field) => field in data);
    expect(textFields.filter((field) => typeof data[field] !== "string")).toEqual([]);
  });
});
