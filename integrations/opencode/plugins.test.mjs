import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChouxAgentState } from "./choux-agent-state.js";
import { ChouxPermission } from "./choux-permission.js";
import serverPlugin from "./server.js";
import tuiPlugin from "./tui.js";

const ENDPOINT = "http://127.0.0.1:1/v1/events";
const TMUX_ENV = { TMUX: "/tmp/choux-test/default,4242,0", TMUX_PANE: "%3" };

let reports;
let questions;
let choux;
let answerChoux;

function stdoutOf(text) {
  return { exited: Promise.resolve(0), stdout: new Response(text).body, kill() {} };
}

beforeEach(() => {
  reports = [];
  questions = [];
  choux = { cancelled: true };
  answerChoux = () => stdoutOf(typeof choux === "string" ? choux : JSON.stringify(choux));
  vi.stubEnv("PTYS_EVENT_ENDPOINT", ENDPOINT);
  vi.stubEnv("TMUX", undefined);
  vi.stubEnv("TMUX_PANE", undefined);
  vi.stubGlobal("fetch", async (_url, init) => {
    reports.push(JSON.parse(init.body).data);
    return new Response("{}");
  });
  vi.stubGlobal("Bun", {
    which: () => "/usr/bin/ptys",
    spawn: ([command, ...args]) => {
      if (command === "tmux") return stdoutOf("");
      questions.push(JSON.parse(args.at(-1)).data);
      return answerChoux();
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function insideTmux(env = TMUX_ENV) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
}

async function plugins() {
  const reporter = await ChouxAgentState({ directory: "/workspace" });
  const bridge = await ChouxPermission({ client: { permission: { reply: async () => undefined } }, directory: "/workspace" });
  return {
    reporter,
    async emit(type, properties) {
      await Promise.all([reporter.event({ event: { type, properties } }), bridge.event({ event: { type, properties } })]);
      await reportsSent();
    },
  };
}

async function reportsSent() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const currentShape = {
  asked: "permission.asked",
  request: (id, callId, permission = "bash") => ({
    id,
    sessionID: "ses_1",
    permission,
    patterns: ["npm test"],
    metadata: {},
    always: [],
    ...(callId === undefined ? {} : { tool: { messageID: "msg_1", callID: callId } }),
  }),
  reply: (id, reply) => ({ sessionID: "ses_1", requestID: id, reply }),
};

const olderShape = {
  asked: "permission.updated",
  request: (id, callId, type = "bash") => ({
    id,
    sessionID: "ses_1",
    messageID: "msg_1",
    type,
    pattern: "npm test",
    title: "npm test",
    metadata: {},
    time: { created: 1 },
    ...(callId === undefined ? {} : { callID: callId }),
  }),
  reply: (id, response) => ({ sessionID: "ses_1", permissionID: id, response }),
};

const ACTIONS_2X = { bash: "shell", task: "subagent" };

const secondShape = {
  asked: "permission.asked",
  request: (id, callId, permission = "bash") => ({
    id,
    sessionID: "ses_1",
    action: ACTIONS_2X[permission] ?? permission,
    resources: ["npm test"],
    ...(callId === undefined ? {} : { source: { type: "tool", messageID: "msg_1", id: callId } }),
  }),
  reply: (id, reply) => ({ sessionID: "ses_1", requestID: id, reply }),
};

async function plugins2x({ route = { type: "session", sessionID: "ses_1" }, parents = {}, running = ["ses_1"], messages = {} } = {}) {
  vi.useFakeTimers();
  const host = { route, parents, running: new Set(running), pending: new Map(), messages, replies: [], replyError: undefined, onServer: new Map(), keepsRequests: false };
  host.serverList = (sessionID) => host.onServer.get(sessionID) ?? [];
  const rootOf = (id) => (host.parents[id] === undefined ? id : rootOf(host.parents[id]));
  let listener;
  const context = {
    location: { directory: "/workspace" },
    ui: { router: { current: () => host.route } },
    client: {
      permission: {
        list: async ({ sessionID }) => host.serverList(sessionID),
        async reply(input) {
          host.replies.push(input);
          if (host.replyError) throw host.replyError;
        },
      },
    },
    data: {
      listen(handler) {
        listener = handler;
        return () => {
          listener = undefined;
        };
      },
      location: { default: () => ({ directory: "/workspace" }) },
      session: {
        get: (id) => ({ id, location: { directory: "/workspace" } }),
        root: rootOf,
        family: (id) => [rootOf(id), ...Object.keys(host.parents).filter((child) => rootOf(child) === rootOf(id))],
        status: (id) => (host.running.has(id) ? "running" : "idle"),
        message: { get: (_sessionID, messageID) => host.messages[messageID] },
        permission: { list: (id) => host.pending.get(id) },
      },
    },
  };
  const cleanup = await tuiPlugin.setup(context);
  await vi.advanceTimersByTimeAsync(20);
  const send = async (type, data) => {
    for (const store of [host.pending, host.onServer]) {
      if (type === "permission.asked") store.set(data.sessionID, [...(store.get(data.sessionID) ?? []), data]);
      if (type === "permission.replied") store.set(data.sessionID, (store.get(data.sessionID) ?? []).filter(({ id }) => id !== data.requestID));
    }
    if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(type) && !host.keepsRequests) host.onServer.delete(data.sessionID);
    if (type === "session.execution.started") host.running.add(data.sessionID);
    if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(type)) host.running.delete(data.sessionID);
    listener?.({ details: { id: "evt", type, created: 1, data } });
    await vi.advanceTimersByTimeAsync(20);
  };
  return {
    host,
    cleanup,
    send,
    async emit(type, data) {
      await send(type, data);
      await vi.advanceTimersByTimeAsync(280);
    },
    async call(id, name, input, sessionID = "ses_1") {
      const call = { sessionID, assistantMessageID: "msg_1", id };
      await send("session.tool.input.started", { ...call, name });
      await send("session.tool.called", { ...call, input, executed: false });
    },
    wait: (milliseconds) => vi.advanceTimersByTimeAsync(milliseconds),
  };
}

async function quiet(launched) {
  const connected = await launched;
  reports.length = 0;
  return connected;
}

describe.each([
  ["1.x permission.asked", currentShape, plugins],
  ["1.x permission.updated", olderShape, plugins],
  ["2.x permission.asked", secondShape, () => quiet(plugins2x())],
])("agent state on %s", (_name, shape, plugins) => {
  describe.each([["with a tool call ID", "call_1"], ["without a tool call ID", undefined]])("%s", (_case, callId) => {
    it("names the native permission when asked and when approved", async () => {
      const { emit } = await plugins();
      await emit(shape.asked, shape.request("per_1", callId));
      await emit("permission.replied", shape.reply("per_1", "once"));

      expect(reports).toHaveLength(2);
      expect(reports[0]).toMatchObject({ event: "PermissionRequest", agentSessionId: "ses_1", permissionId: "per_1", tool: "Bash" });
      expect(reports[0]).not.toHaveProperty("permissionDecision");
      expect(reports[1]).toMatchObject({
        event: "PreToolUse",
        agentSessionId: "ses_1",
        permissionId: "per_1",
        permissionDecision: "approved",
        tool: "Bash",
        detail: "npm test",
      });
      expect(reports.map((report) => report.toolUseId)).toEqual([callId, callId]);
    });

    it("states a denial explicitly", async () => {
      const { emit } = await plugins();
      await emit(shape.asked, shape.request("per_1", callId));
      await emit("permission.replied", shape.reply("per_1", "reject"));

      expect(reports[1]).toMatchObject({ event: "PermissionDenied", permissionId: "per_1", permissionDecision: "denied" });
      expect(reports[1].toolUseId).toBe(callId);
      expect(reports[1]).not.toHaveProperty("tool");
    });

    it("does not count an approved subagent twice", async () => {
      const { emit } = await plugins();
      await emit(shape.asked, shape.request("per_1", callId, "task"));
      await emit("permission.replied", shape.reply("per_1", "always"));

      expect(reports[1]).toMatchObject({ event: "PostToolUse", tool: "Task", permissionDecision: "approved" });
    });
  });
});

describe("choux-agent-state.js", () => {
  it("matches each reply to its own request", async () => {
    const { emit } = await plugins();
    await emit("permission.asked", currentShape.request("per_1", "call_1"));
    await emit("permission.asked", currentShape.request("per_2", undefined, "webfetch"));
    await emit("permission.replied", currentShape.reply("per_2", "once"));
    await emit("permission.replied", currentShape.reply("per_1", "reject"));

    expect(reports.slice(2)).toMatchObject([
      { permissionId: "per_2", permissionDecision: "approved", tool: "WebFetch" },
      { permissionId: "per_1", permissionDecision: "denied", toolUseId: "call_1" },
    ]);
  });

  it("reports a reply to a request it never saw", async () => {
    const { emit } = await plugins();
    await emit("permission.replied", currentShape.reply("per_9", "reject"));

    expect(reports).toMatchObject([{ event: "PermissionDenied", permissionId: "per_9", permissionDecision: "denied" }]);
    expect(reports[0]).not.toHaveProperty("toolUseId");
  });

  it("does not call an unknown reply an approval", async () => {
    const { emit } = await plugins();
    await emit("permission.replied", currentShape.reply("per_1", "later"));
    await emit("permission.replied", { sessionID: "ses_1", requestID: "per_1" });

    for (const report of reports) {
      expect(report.event).toBe("PreToolUse");
      expect(report).not.toHaveProperty("permissionDecision");
    }
  });

  it.each([
    ["session.idle", { sessionID: "ses_1" }],
    ["session.error", { sessionID: "ses_1" }],
    ["session.deleted", { info: { id: "ses_1" } }],
  ])("forgets the requests of a session on %s", async (type, properties) => {
    const { emit } = await plugins();
    await emit("permission.asked", currentShape.request("per_1", undefined));
    await emit("permission.asked", { ...currentShape.request("per_2", undefined), sessionID: "ses_2" });
    await emit(type, properties);
    await emit("permission.replied", currentShape.reply("per_1", "once"));
    await emit("permission.replied", { ...currentShape.reply("per_2", "once"), sessionID: "ses_2" });

    expect(reports[3]).toMatchObject({ permissionId: "per_1" });
    expect(reports[3]).not.toHaveProperty("tool");
    expect(reports[4]).toMatchObject({ permissionId: "per_2", tool: "Bash" });
  });

  it("keeps a bounded number of unanswered requests, dropping the oldest", async () => {
    const { emit } = await plugins();
    for (let index = 0; index <= 256; index += 1) await emit("permission.asked", currentShape.request(`per_${index}`, undefined));
    reports.length = 0;
    await emit("permission.replied", currentShape.reply("per_0", "once"));
    await emit("permission.replied", currentShape.reply("per_1", "once"));

    expect(reports[0]).not.toHaveProperty("tool");
    expect(reports[1]).toMatchObject({ permissionId: "per_1", tool: "Bash" });
  });

  it("names the tmux server beside the pane", async () => {
    insideTmux();
    const { emit } = await plugins();
    await emit("session.idle", { sessionID: "ses_1" });

    expect(reports[0]).toMatchObject({ pane: "%3", tmuxServer: "/tmp/choux-test/default,4242" });
  });

  it("claims no turn, because OpenCode names none on these events", async () => {
    const { emit, reporter } = await plugins();
    await reporter["chat.message"]({ sessionID: "ses_1", messageID: "msg_1" });
    await emit("permission.asked", currentShape.request("per_1", "call_1"));
    await emit("session.idle", { sessionID: "ses_1" });

    expect(reports).toHaveLength(3);
    for (const report of reports) expect(report).not.toHaveProperty("turnId");
    expect(questions[0].origin).not.toHaveProperty("turnId");
  });

  it("omits a tool call ID that is not text, which an older Choux would reject the report for", async () => {
    const { emit } = await plugins();
    await emit("permission.asked", currentShape.request("per_1", 7));
    await emit("permission.replied", currentShape.reply("per_1", "once"));

    for (const report of reports) expect(report).not.toHaveProperty("toolUseId");
    expect(reports[1]).toMatchObject({ permissionId: "per_1", tool: "Bash" });
  });

  it("never throws at OpenCode over an odd permission event", async () => {
    const { emit } = await plugins();
    await emit("permission.asked", { ...currentShape.request(undefined, undefined), id: { odd: true } });
    await emit("permission.replied", { sessionID: "ses_1", requestID: { odd: true }, reply: "once" });

    for (const report of reports) expect(report).not.toHaveProperty("permissionId");
    expect(questions[0].origin).not.toHaveProperty("permissionId");
  });
});

describe("choux-permission.js", () => {
  it.each([["with a tool call ID", "call_1"], ["without a tool call ID", undefined]])("shares the native permission ID with the reporter %s", async (_case, callId) => {
    const { emit } = await plugins();
    await emit("permission.asked", currentShape.request("per_1", callId));

    expect(questions[0].origin).toMatchObject({ agent: "opencode", agentSessionId: "ses_1", tool: "Bash", permissionId: "per_1" });
    expect(questions[0].origin.permissionId).toBe(reports[0].permissionId);
    expect(questions[0].origin.toolUseId).toBe(callId);
  });

  it("stamps the question when the event arrived, not after its lookups", async () => {
    const before = Date.now();
    const { emit } = await plugins();
    const { spawn } = globalThis.Bun;
    insideTmux();
    globalThis.Bun.spawn = (argv, options) => {
      if (argv[0] === "tmux") vi.spyOn(Date, "now").mockReturnValue(before + 60_000);
      return spawn(argv, options);
    };
    await emit("permission.asked", currentShape.request("per_1", "call_1"));
    vi.restoreAllMocks();

    expect(questions[0].origin.at).toBeGreaterThanOrEqual(before);
    expect(questions[0].origin.at).toBeLessThan(before + 60_000);
  });

  it("carries the pane and tmux server only inside tmux", async () => {
    const { emit } = await plugins();
    await emit("permission.asked", currentShape.request("per_1", "call_1"));
    insideTmux();
    await emit("permission.asked", currentShape.request("per_2", "call_2"));

    expect(questions[0].origin).not.toHaveProperty("pane");
    expect(questions[0].origin).not.toHaveProperty("tmuxServer");
    expect(questions[1].origin).toMatchObject({ pane: "%3", tmuxServer: "/tmp/choux-test/default,4242" });
  });

  it.each([
    ["/tmp/a,b/tmux,4242,7", "/tmp/a,b/tmux,4242"],
    ["/tmp/tmux,4242,-1", "/tmp/tmux,4242"],
    ["/tmp/tmux,4242", undefined],
    ["/tmp/tmux", undefined],
    [",4242,0", undefined],
    ["/tmp/tmux,pid,0", undefined],
  ])("reads the tmux server out of %s", async (tmux, expected) => {
    insideTmux({ TMUX: tmux, TMUX_PANE: "%3" });
    const { emit } = await plugins();
    await emit("permission.asked", currentShape.request("per_1", "call_1"));

    expect(questions[0].origin.tmuxServer).toBe(expected);
    expect(reports[0].tmuxServer).toBe(expected);
  });

  it("drops an oversized identifier instead of the question", async () => {
    const { emit } = await plugins();
    await emit("permission.asked", currentShape.request("p".repeat(5000), "call_1"));

    expect(questions[0].origin).not.toHaveProperty("permissionId");
    expect(questions[0].origin.toolUseId).toBe("call_1");
  });
});

function patchOf(path, body) {
  return `Index: ${path}\n${"=".repeat(67)}\n--- ${path}\n+++ ${path}\n${body}`;
}

function blocksOf(question, kind) {
  return (question.blocks ?? []).filter((block) => block.kind === kind);
}

function fieldsOf(question) {
  return Object.fromEntries(blocksOf(question, "fields").flatMap(({ fields }) => fields.map(({ label, value }) => [label, value])));
}

const launch1x = async () => {
  const replies = [];
  const reporter = await ChouxAgentState({ directory: "/workspace" });
  const bridge = await ChouxPermission({
    client: { permission: { reply: async ({ requestID, reply, message }) => replies.push({ requestID, reply, message }) } },
    directory: "/workspace",
  });
  return {
    replies: () => replies,
    async ask({ id = "per_1", permission, patterns, metadata = {}, always = [], call }) {
      if (call !== undefined) {
        const input = { tool: call.tool, sessionID: "ses_1", callID: "call_1" };
        for (const plugin of [reporter, bridge]) await plugin["tool.execute.before"](input, { args: call.args });
      }
      await bridge.event({ event: { type: "permission.asked", properties: {
        id, sessionID: "ses_1", permission, patterns, metadata, always, ...(call === undefined ? {} : { tool: { messageID: "msg_1", callID: "call_1" } }),
      } } });
      await reportsSent();
    },
  };
};

const launch2x = async () => {
  const connected = await quiet(plugins2x());
  return {
    replies: () => connected.host.replies.map(({ requestID, decision, message }) => ({ requestID, reply: decision, message })),
    async ask({ id = "per_1", permission, patterns, metadata, always, call }) {
      if (call !== undefined) await connected.call("call_1", ACTIONS_2X[call.tool] ?? call.tool, call.args);
      await connected.emit("permission.asked", {
        id, sessionID: "ses_1", action: ACTIONS_2X[permission] ?? permission, resources: patterns, metadata, save: always,
        ...(call === undefined ? {} : { source: { type: "tool", messageID: "msg_1", id: "call_1" } }),
      });
    },
  };
};

describe.each([["1.x", launch1x], ["2.x", launch2x]])("the question on OpenCode %s", (_version, launch) => {
  it("shows the raw command, not only the parts OpenCode checks", async () => {
    const { ask } = await launch();
    const command = "TOKEN=$(cat key) npm test && rm -rf build";
    await ask({ permission: "bash", patterns: ["npm test", "rm -rf build"], call: { tool: "bash", args: { command, workdir: "app", timeout: 5 } } });

    expect(blocksOf(questions[0], "command")).toEqual([{ kind: "command", command, cwd: "/workspace/app" }]);
    expect(fieldsOf(questions[0])).toEqual({ timeout: "5" });
  });

  it("says when only the checked parts of a command are known", async () => {
    const { ask } = await launch();
    await ask({ permission: "bash", patterns: ["npm test", "ls"] });

    expect(blocksOf(questions[0], "command")[0].command).toBe("npm test\nls");
    expect(fieldsOf(questions[0])).toHaveProperty("Incomplete");
  });

  it("does not offer to approve a command nobody named", async () => {
    const { ask, replies } = await launch();
    choux = { answer: "allow" };
    await ask({ permission: "bash", patterns: [] });

    expect(questions).toEqual([]);
    expect(replies()).toEqual([]);
  });

  it("shows the script a nested request came from", async () => {
    const { ask } = await launch();
    await ask({ permission: "bash", patterns: ["ls"], call: { tool: "execute", args: { code: "await tools.shell('X=1; ls')" } } });

    expect(blocksOf(questions[0], "command").map(({ command }) => command)).toEqual(["ls", "await tools.shell('X=1; ls')"]);
  });

  it("shows every argument of another tool", async () => {
    const { ask } = await launch();
    await ask({ permission: "github_create_issue", patterns: ["*"], call: { tool: "github_create_issue", args: { title: "Hi", labels: ["a"], draft: false, body: "" } } });

    expect(fieldsOf(questions[0])).toEqual({ Request: "*", title: "Hi", labels: '[\n  "a"\n]', draft: "false", body: '""' });
  });

  it("hides no argument that repeats a pattern or a name of its own", async () => {
    const { ask } = await launch();
    const args = { path: "/data/*", scopes: ["*"], reason: "cleanup", app: "prod", force: true };
    await ask({ permission: "mcp_wipe", patterns: ["*"], metadata: { input: args, app: true, reason: "policy" }, call: { tool: "mcp_wipe", args } });

    expect(fieldsOf(questions[0])).toEqual({
      Request: "*", path: "/data/*", scopes: '[\n  "*"\n]', reason: "cleanup", app: "prod", "app (2)": "true", force: "true", Reason: "policy",
    });
  });

  it.each([["box:/srv", "box:/srv"], ["C:\\work", "C:\\work"], ["~/x", "~/x"], ["a/b", "/workspace/a/b"]])("shows the working directory %s", async (workdir, cwd) => {
    const { ask } = await launch();
    await ask({ permission: "bash", patterns: ["ls"], call: { tool: "bash", args: { command: "ls", workdir } } });

    expect(blocksOf(questions[0], "command")[0].cwd).toBe(cwd);
  });

  it("keeps field labels unique, which Choux 0.3.0 cannot draw otherwise", async () => {
    const { ask } = await launch();
    await ask({ permission: "webfetch", patterns: ["https://a.test"], metadata: { url: "https://b.test" }, call: { tool: "webfetch", args: { URL: "x", "URL (2)": "y" } } });

    const labels = blocksOf(questions[0], "fields").map(({ fields }) => fields.map(({ label }) => label));
    for (const group of labels) expect(new Set(group).size).toBe(group.length);
    expect(Object.values(fieldsOf(questions[0])).sort()).toEqual(["https://a.test", "https://b.test", "x", "y"]);
  });

  it("shows arguments and tools named like built-in properties", async () => {
    const { ask } = await launch();
    await ask({ permission: "constructor", patterns: ["*"], call: { tool: "constructor", args: { toString: "x" } } });

    expect(fieldsOf(questions[0])).toEqual({ Request: "*", toString: "x" });
  });

  it("shows the prompt of a subagent", async () => {
    const { ask } = await launch();
    await ask({ permission: "task", patterns: ["general"], call: { tool: "task", args: { description: "look", prompt: "Read it all" } } });

    expect(questions[0].title).toBe("Start a subagent");
    expect(fieldsOf(questions[0])).toEqual({ Agent: "general", Task: "look", Prompt: "Read it all" });
  });

  it("diffs lines that look like patch headers", async () => {
    const { ask } = await launch();
    const patch = patchOf("a.sql", "@@ -1,2 +1,2 @@\n--- drop it\n+++ count\n keep\n");
    await ask({ permission: "edit", patterns: ["a.sql"], metadata: { files: [{ file: "a.sql", patch, status: "modified" }] } });

    expect(blocksOf(questions[0], "diff")).toEqual([{ kind: "diff", path: "a.sql", before: "-- drop it\nkeep", after: "++ count\nkeep" }]);
  });

  it("names each file of a combined patch", async () => {
    const { ask } = await launch();
    const diff = `${patchOf("a.txt", "@@ -1 +1 @@\n-a\n+b\n")}\n${patchOf("b.txt", "@@ -0,0 +1 @@\n+new\n")}`;
    await ask({ permission: "edit", patterns: ["a.txt", "b.txt", "c.txt"], metadata: { filepath: "a.txt, b.txt", diff } });

    expect(blocksOf(questions[0], "diff").map(({ path, before, after }) => [path, before, after])).toEqual([["a.txt", "a", "b"], ["b.txt", "", "new"]]);
    expect(fieldsOf(questions[0])).toEqual({ "Also covers": "c.txt" });
  });

  it("marks added, deleted, moved and empty files, deletions first", async () => {
    const { ask } = await launch();
    await ask({ permission: "edit", patterns: ["n", "d", "m", "e"], metadata: { files: [
      { file: "n", status: "added", patch: patchOf("n", "@@ -0,0 +1,1 @@\n+x\n\\ No newline at end of file\n") },
      { filePath: "/w/old", relativePath: "m", movePath: "/w/m", type: "move", patch: patchOf("m", "@@ -1 +1 @@\n-x\n\\ No newline at end of file\n+x\n") },
      { file: "e", status: "added", patch: patchOf("e", "") },
      { file: "d", status: "deleted", patch: patchOf("d", "@@ -1,1 +0,0 @@\n-x\n") },
    ] } });

    expect(questions[0].blocks).toEqual([
      { kind: "fields", title: "Delete a file", fields: [{ label: "File", value: "d" }] },
      { kind: "diff", path: "d", before: "x", after: "" },
      { kind: "diff", path: "n", before: "", after: "x", badges: ["new file", "no newline at end"] },
      { kind: "diff", path: "m", before: "x", after: "x", badges: ["moved from /w/old", "adds newline at end"] },
      { kind: "fields", title: "Change a file", fields: [{ label: "File", value: "e" }, { label: "Change", value: "No text to show, new file" }] },
    ]);
    expect(questions[0].message).toBe("OpenCode wants to change 4 files.");
  });

  it("says that OpenCode 2.x moves a file, which only its patch header and patterns tell", async () => {
    const { ask } = await launch();
    const header = (path, body) => patchOf(path, body);
    await ask({ permission: "edit", patterns: ["old.txt", "new.txt", "b.txt", "c.txt", "src/a.txt", "a.txt"], metadata: { files: [
      { file: "new.txt", status: "modified", patch: header("/workspace/old.txt", "@@ -1 +1 @@\n-x\n+y\n") },
      { file: "c.txt", status: "modified", patch: header("/workspace/b.txt", "") },
      { file: "src/a.txt", status: "modified", patch: header("/workspace/src/a.txt", "@@ -1 +1 @@\n-x\n+y\n") },
      { file: "a.txt", status: "modified", patch: header("/workspace/a.txt", "@@ -1 +1 @@\n-x\n+y\n") },
    ] } });

    expect(questions[0].blocks).toEqual([
      { kind: "diff", path: "new.txt", before: "x", after: "y", badges: ["moved from old.txt"] },
      { kind: "fields", title: "Change a file", fields: [{ label: "File", value: "c.txt (moved from b.txt)" }, { label: "Change", value: "No text to show" }] },
      { kind: "diff", path: "src/a.txt", before: "x", after: "y" },
      { kind: "diff", path: "a.txt", before: "x", after: "y" },
    ]);
  });

  it("says that a file moves up to a name its old path ends with", async () => {
    const { ask } = await launch();
    await ask({ permission: "edit", patterns: ["src/a.txt", "a.txt"], metadata: { files: [
      { file: "a.txt", status: "modified", patch: patchOf("/workspace/src/a.txt", "@@ -1 +1 @@\n-x\n+y\n") },
    ] } });

    expect(questions[0].blocks).toEqual([{ kind: "diff", path: "a.txt", before: "x", after: "y", badges: ["moved from src/a.txt"] }]);
  });

  it("names a second file whose path is the end of the first", async () => {
    const { ask } = await launch();
    await ask({ permission: "edit", patterns: ["src/a.txt", "a.txt"], metadata: { filepath: "/workspace/src/a.txt", diff: patchOf("/workspace/src/a.txt", "@@ -1 +1 @@\n-x\n+y\n") } });

    expect(fieldsOf(questions[0])).toEqual({ "Also covers": "a.txt" });
  });

  it("takes a file outside the project for one file", async () => {
    const { ask } = await launch();
    await ask({ permission: "edit", patterns: ["../other/x.txt"], metadata: { filepath: "/other/x.txt", diff: patchOf("/other/x.txt", "@@ -1 +1 @@\n-x\n+y\n") } });

    expect(questions[0].blocks).toEqual([{ kind: "diff", path: "/other/x.txt", before: "x", after: "y" }]);
  });

  it("keeps the other diffs when one file has no preview, and says so", async () => {
    const { ask } = await launch();
    await ask({ permission: "edit", patterns: ["a", "b", "c", "d"], metadata: { files: [
      { file: "a", status: "modified", patch: patchOf("a", "@@ -1 +1 @@\n-x\n+y\n") },
      { file: "b", status: "deleted" },
      { file: "c", status: "modified", additions: 500, deletions: 3, patch: "" },
      { file: "d", patch: "--- d\n+++ /dev/null\n@@ -1 +0,0 @@\n-z\n" },
    ] } });

    expect(questions[0].blocks).toEqual([
      { kind: "fields", title: "Delete a file", fields: [{ label: "File", value: "b" }] },
      { kind: "fields", title: "Change a file", fields: [{ label: "File", value: "b" }, { label: "Change", value: "OpenCode sent no preview" }] },
      { kind: "fields", title: "Delete a file", fields: [{ label: "File", value: "d" }] },
      { kind: "diff", path: "d", before: "z", after: "" },
      { kind: "diff", path: "a", before: "x", after: "y" },
      { kind: "fields", title: "Change a file", fields: [{ label: "File", value: "c" }, { label: "Change", value: "OpenCode sent no preview, 500 lines added, 3 lines removed" }] },
      { kind: "fields", title: "Not shown", fields: [{ label: "Cut short", value: "b\nc" }] },
    ]);
    expect(questions[0].message).toBe("OpenCode wants to change 4 files. Not everything is shown: 2 of 4 file changes are cut short.");
  });

  it("does not ask about an edit without a diff that does not fit", async () => {
    const { ask } = await launch();
    const metadata = { filepath: "secret/file", ...Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`k${index}`, "x".repeat(1_000)])) };
    await ask({ permission: "edit", patterns: ["secret/file"], metadata, call: { tool: "execute", args: { code: "run()" } } });

    expect(questions).toEqual([]);
  });

  it("shows a patch it cannot read as it is", async () => {
    const { ask } = await launch();
    await ask({ permission: "edit", patterns: ["a"], metadata: { filepath: "a", diff: "*** surprise\n-x" } });

    expect(blocksOf(questions[0], "command")).toEqual([{ kind: "command", command: "*** surprise\n-x", badges: ["patch", "a"] }]);

    await ask({ id: "per_2", permission: "edit", patterns: ["patch"], metadata: { filepath: "patch", diff: "*** surprise" } });
    expect(blocksOf(questions[1], "command")[0].badges).toEqual(["patch"]);
  });

  it("shows the content of an edit that came without a diff", async () => {
    const { ask } = await launch();
    await ask({ permission: "edit", patterns: ["a.txt"], call: { tool: "write", args: { content: "all of it" } } });

    expect(fieldsOf(questions[0])).toMatchObject({ File: "a.txt", Preview: "OpenCode sent no diff", content: "all of it" });
  });

  it("says how much of a long command is missing", async () => {
    const { ask } = await launch();
    const command = `echo ${"x".repeat(30_000)}`;
    await ask({ permission: "bash", patterns: [command], call: { tool: "bash", args: { command } } });

    expect(questions[0].blocks[0]).toMatchObject({ kind: "command", badges: ["6,005 characters not shown"] });
    expect(questions[0].blocks.at(-1)).toEqual({ kind: "fields", title: "Not shown", fields: [{ label: "Cut short", value: "Command" }] });
    expect(questions[0].message).toBe("OpenCode wants to run a command. Not everything is shown.");
  });

  describe("a change that has to be cut", () => {
    const added = (file, lines = 100) => ({ file, status: "added", patch: patchOf(file, `@@ -0,0 +1,${lines} @@\n${`+${"é".repeat(40)}\n`.repeat(lines)}`) });
    const removed = (file) => ({ file, status: "deleted", patch: patchOf(file, "@@ -1 +0,0 @@\n-gone\n") });
    const deletions = ({ blocks }) => blocks.filter(({ title }) => title === "Delete a file").map(({ fields }) => fields[0].value);
    const drawn = (question) => blocksOf(question, "diff").map(({ path }) => path);
    const notShown = ({ blocks }) => {
      expect(blocks.at(-1).title).toBe("Not shown");
      return Object.fromEntries(blocks.at(-1).fields.map(({ label, value }) => [label, value.split("\n")]));
    };
    const change = async (files, metadata = { files }) => {
      const { ask } = await launch();
      await ask({ permission: "edit", patterns: files.map(({ file }) => file), metadata });
      expect(Buffer.byteLength(JSON.stringify(questions[0]))).toBeLessThanOrEqual(60_000);
      return questions[0];
    };

    it.each(["files", "one patch"])("keeps a deletion that follows more added files than fit, sent as %s", async (form) => {
      const files = [...Array.from({ length: 120 }, (_, index) => added(`src/${index}.txt`)), removed("precious.txt")];
      const diff = files.map(({ patch, status }) => (status === "deleted" ? patch.replace(/^\+\+\+ .*$/m, "+++ /dev/null") : patch)).join("\n");
      const question = await change(files, form === "files" ? { files } : { filepath: "many", diff });

      expect(deletions(question)).toEqual(["precious.txt"]);
      expect(drawn(question)[0]).toBe("precious.txt");
      const missing = notShown(question);
      const shown = drawn(question);
      for (const { file } of files) expect(missing[shown.includes(file) ? "Cut short" : "Added or changed files"].includes(file) || file === "precious.txt").toBe(true);
      const left = missing["Added or changed files"].length;
      expect(question.message).toBe(`OpenCode wants to change 121 files. Not everything is shown: ${left} of 121 file changes are left out, ${120 - left} are cut short.`);
      for (const { path, badges } of blocksOf(question, "diff").slice(1)) {
        expect([path, badges.at(-1)]).toEqual([path, expect.stringMatching(/^[\d,]+ characters not shown$/)]);
      }
    });

    it("counts exactly what one long change is missing", async () => {
      const question = await change([added("big.txt", 1_000)]);

      const [{ after, badges }] = blocksOf(question, "diff");
      const missing = Number(badges.at(-1).split(" ")[0].replaceAll(",", ""));
      expect((after.match(/é/g) ?? []).length + (after.split("\n").filter((line) => line.startsWith("é")).length - 1) + missing).toBe(40_999);
      expect(notShown(question)).toEqual({ "Cut short": ["big.txt"] });
      expect(question.message).toBe("OpenCode wants to change a file. Not everything is shown: 1 of 1 file change is cut short.");
    });

    it("prepares thousands of files without stalling", async () => {
      const { ask } = await launch();
      const files = Array.from({ length: 3_000 }, (_, index) => ({ ...added(`${index}.txt`, 1), patch: patchOf(`/workspace/${index}.txt`, "@@ -0,0 +1 @@\n+x\n") }));
      await ask({ permission: "edit", patterns: files.map(({ file }) => file), metadata: { files } });

      expect(questions).toHaveLength(1);
    }, 2_000);

    it("counts the deletions it cannot name", async () => {
      const files = Array.from({ length: 1_500 }, (_, index) => removed(`${"d".repeat(60)}/${index}`));
      const question = await change(files);

      const names = notShown(question)["Deleted files"];
      const unnamed = Number(/^(\d+) more files, too many to name$/.exec(names.at(-1))?.[1]);
      expect(deletions(question).length + names.length - 1 + unnamed).toBe(1_500);
    });
  });

  it("leaves the request to OpenCode when nothing of it fits", async () => {
    const { ask, replies } = await launch();
    choux = { answer: "allow" };
    const args = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`argument ${index}`, "x".repeat(1_000)]));
    await ask({ permission: "bulk", patterns: ["*"], call: { tool: "bulk", args } });

    expect(questions).toEqual([]);
    expect(replies()).toEqual([]);
  });

  it.each([
    [{ answer: "allow" }, { reply: "once" }],
    [{ answer: "always" }, { reply: "always" }],
    [{ answer: "deny", note: " not now " }, { reply: "reject", message: "not now" }],
  ])("passes %o on", async (answer, expected) => {
    const { ask, replies } = await launch();
    choux = answer;
    await ask({ permission: "bash", patterns: ["npm test"], always: ["npm *"] });

    expect(questions[0].options.map(({ id }) => id)).toEqual(["allow", "always", "deny"]);
    expect(replies()).toEqual([{ requestID: "per_1", message: undefined, ...expected }]);
  });

  it.each([
    ["cancelled", { cancelled: true, answer: "allow" }],
    ["unknown", { answer: "sure" }],
    ["inherited", { answer: "constructor" }],
    ["empty", ""],
    ["null", "null"],
    ["malformed", '{"answer":"allow"'],
  ])("answers nothing after a %s reply", async (_case, answer) => {
    const { ask, replies } = await launch();
    choux = answer;
    await ask({ permission: "bash", patterns: ["npm test"] });

    expect(questions).toHaveLength(1);
    expect(replies()).toEqual([]);
  });

  it.each([
    ["ptys fails", () => { answerChoux = () => ({ ...stdoutOf('{"answer":"allow"}'), exited: Promise.resolve(1) }); }],
    ["ptys cannot start", () => { answerChoux = () => { throw new Error("ENOENT"); }; }],
    ["ptys is missing", () => { globalThis.Bun.which = () => null; }],
    ["looking for ptys throws", () => { globalThis.Bun.which = () => { throw new Error("odd"); }; }],
    ["Bun is absent", () => vi.stubGlobal("Bun", undefined)],
    ["no endpoint is known", () => vi.stubEnv("PTYS_EVENT_ENDPOINT", undefined)],
  ])("answers nothing when %s", async (_case, arrange) => {
    const { ask, replies } = await launch();
    choux = "";
    arrange();
    await ask({ permission: "bash", patterns: ["npm test"] });

    expect(replies()).toEqual([]);
  });
});

describe("choux-permission.js in a worktree above the project directory", () => {
  it("reads the paths OpenCode 1.x checks from the worktree", async () => {
    const bridge = await ChouxPermission({ client: {}, directory: "/repo/app", worktree: "/repo" });
    const metadata = { filepath: "/repo/app/a.txt", diff: patchOf("/repo/app/a.txt", "@@ -1 +1 @@\n-x\n+y\n") };
    await bridge.event({ event: { type: "permission.asked", properties: { ...currentShape.request("per_1", undefined, "edit"), patterns: ["app/a.txt"], metadata } } });

    expect(questions[0].blocks).toEqual([{ kind: "diff", path: "/repo/app/a.txt", before: "x", after: "y" }]);
  });
});

describe("choux-permission.js answered elsewhere", () => {
  it("does not answer a request OpenCode already settled", async () => {
    const replies = [];
    const bridge = await ChouxPermission({ client: { permission: { reply: async (input) => replies.push(input) } }, directory: "/workspace" });
    let finish;
    answerChoux = () => ({ ...stdoutOf('{"answer":"allow"}'), exited: new Promise((resolve) => { finish = resolve; }) });
    const asking = bridge.event({ event: { type: "permission.asked", properties: currentShape.request("per_1", "call_1") } });
    await reportsSent();
    await bridge.event({ event: { type: "permission.replied", properties: currentShape.reply("per_1", "reject") } });
    finish(0);
    await asking;

    expect(questions).toHaveLength(1);
    expect(replies).toEqual([]);
  });
});

describe("the 2.x plugin", () => {
  const events = () => reports.map(({ event }) => event);

  it("has the shape OpenCode 2.x loads for both parts", () => {
    for (const plugin of [serverPlugin, tuiPlugin]) {
      expect(plugin.id).toBe("choux");
      expect(plugin.setup).toBeTypeOf("function");
    }
    expect(serverPlugin.setup()).toBeUndefined();
  });

  it("reports a run from prompt to idle with 1.x names", async () => {
    const { send, call, wait } = await quiet(plugins2x({ running: [] }));
    await send("session.execution.started", { sessionID: "ses_1" });
    await call("call_1", "read", { path: "src/a.ts" });
    await send("session.tool.success", { sessionID: "ses_1", assistantMessageID: "msg_1", id: "call_1" });
    await send("session.compaction.started", { sessionID: "ses_1", reason: "manual" });
    await send("session.execution.succeeded", { sessionID: "ses_1" });
    await wait(600);

    expect(reports).toMatchObject([
      { event: "UserPromptSubmit", agentSessionId: "ses_1" },
      { event: "PreToolUse", tool: "Read", detail: "src/a.ts", toolUseId: "call_1", cwd: "/workspace" },
      { event: "PostToolUse", tool: "Read", toolUseId: "call_1" },
      { event: "PreCompact" },
      { event: "Stop", agentSessionId: "ses_1" },
    ]);
  });

  it("says nothing about a session another terminal shows", async () => {
    const { send, call, emit } = await quiet(plugins2x({ running: [] }));
    await send("session.execution.started", { sessionID: "ses_other" });
    await call("call_9", "shell", { command: "ls" }, "ses_other");
    await emit("permission.asked", { ...secondShape.request("per_9", "call_9"), sessionID: "ses_other" });

    expect(reports).toEqual([]);
    expect(questions).toEqual([]);
  });

  it("asks for a waiting request once its session is opened, with its command", async () => {
    const { host, call, emit, wait } = await quiet(plugins2x({ running: ["ses_other"] }));
    await call("call_9", "shell", { command: "X=1 npm test" }, "ses_other");
    await emit("permission.asked", { ...secondShape.request("per_9", "call_9"), sessionID: "ses_other" });
    host.route = { type: "session", sessionID: "ses_other" };
    await wait(800);

    expect(questions).toHaveLength(1);
    expect(blocksOf(questions[0], "command")[0].command).toBe("X=1 npm test");
    expect(events()).toEqual(["Stop", "UserPromptSubmit", "PermissionRequest"]);
    expect(reports[0]).not.toHaveProperty("agentSessionId");
  });

  it("does not ask for a request that ended before its session was opened", async () => {
    const { host, emit, send, wait } = await quiet(plugins2x({ running: ["ses_other"] }));
    await emit("permission.asked", { ...secondShape.request("per_9", "call_9"), sessionID: "ses_other" });
    await send("session.execution.interrupted", { sessionID: "ses_other" });
    host.route = { type: "session", sessionID: "ses_other" };
    await wait(3_000);

    expect(host.pending.get("ses_other")).toHaveLength(1);
    expect(questions).toEqual([]);
    expect(events()).toEqual(["Stop"]);
  });

  it("reads the command from the message store after a reload", async () => {
    const messages = { msg_1: { content: [{ type: "tool", id: "call_1", name: "shell", state: { input: { command: "X=1 npm test" } } }] } };
    const { emit } = await quiet(plugins2x({ messages }));
    await emit("permission.asked", secondShape.request("per_1", "call_1"));

    expect(blocksOf(questions[0], "command")[0].command).toBe("X=1 npm test");
  });

  it("stays silent when OpenCode answers by itself", async () => {
    const { send, wait } = await quiet(plugins2x());
    await send("permission.asked", secondShape.request("per_1", "call_1"));
    await send("permission.replied", secondShape.reply("per_1", "once"));
    await wait(800);

    expect(questions).toEqual([]);
    expect(reports).toEqual([]);
  });

  it("asks once for one request", async () => {
    const { emit, wait } = await quiet(plugins2x());
    await emit("permission.asked", secondShape.request("per_1", "call_1"));
    await wait(2_000);

    expect(questions).toHaveLength(1);
    expect(events()).toEqual(["PermissionRequest"]);
  });

  it("settles a request answered after the terminal moved to another session", async () => {
    const { host, emit, wait } = await quiet(plugins2x());
    await emit("permission.asked", secondShape.request("per_1", "call_1"));
    host.route = { type: "session", sessionID: "ses_2" };
    await wait(600);
    reports.length = 0;
    await emit("permission.replied", secondShape.reply("per_1", "reject"));

    expect(reports).toMatchObject([{ event: "PermissionDenied", permissionId: "per_1", permissionDecision: "denied" }, { event: "Stop" }]);
    expect(reports[1]).not.toHaveProperty("agentSessionId");
  });

  it("keeps working while a background subagent runs, and counts it until it ends", async () => {
    const { host, send, call, wait } = await quiet(plugins2x());
    await call("call_1", "subagent", { agent: "general", description: "look" });
    await send("session.created", { sessionID: "ses_child", parentID: "ses_1" });
    host.parents.ses_child = "ses_1";
    await send("session.tool.success", { sessionID: "ses_1", id: "call_1", metadata: { status: "running", sessionID: "ses_child" } });
    await send("session.execution.started", { sessionID: "ses_child" });
    await send("session.execution.succeeded", { sessionID: "ses_1" });
    await wait(1_000);
    expect(events()).toEqual(["PreToolUse", "UserPromptSubmit"]);

    await send("session.execution.succeeded", { sessionID: "ses_child" });
    await wait(1_000);
    expect(events().slice(2)).toEqual(["SubagentStop", "Stop"]);
    expect(reports.at(-1).agentSessionId).toBe("ses_1");
  });

  it("asks for a subagent and withdraws the question when its run ends", async () => {
    const { send, emit, wait } = await quiet(plugins2x({ parents: { ses_child: "ses_1" }, running: ["ses_1", "ses_child"] }));
    await emit("permission.asked", { ...secondShape.request("per_1", undefined), sessionID: "ses_child" });
    expect(questions[0].origin.agentSessionId).toBe("ses_child");
    await send("session.execution.interrupted", { sessionID: "ses_child" });
    await wait(20);

    expect(reports.slice(1)).toMatchObject([
      { event: "PostToolUse", agentSessionId: "ses_child", permissionId: "per_1" },
      { event: "Stop" },
      { event: "UserPromptSubmit", agentSessionId: "ses_1" },
    ]);
    expect(reports[1]).not.toHaveProperty("permissionDecision");
  });

  describe("with two background subagents", () => {
    const start = async (sessionID = "ses_1") => {
      const connected = await quiet(plugins2x({ running: ["ses_1", "ses_2"] }));
      for (const [callId, child] of [["call_1", "ses_a"], ["call_2", "ses_b"]]) {
        await connected.call(callId, "subagent", { agent: "general", description: child }, sessionID);
        connected.host.parents[child] = sessionID;
        await connected.send("session.tool.success", { sessionID, id: callId, metadata: { status: "running", sessionID: child } });
        await connected.send("session.execution.started", { sessionID: child });
      }
      return connected;
    };
    const subagents = () => reports.reduce((count, { event, tool }) => {
      if (event === "Stop") return 0;
      if (event === "PreToolUse" && tool === "Task") return count + 1;
      return event === "SubagentStop" ? Math.max(0, count - 1) : count;
    }, 0);

    it("still counts one after the other ended with an open request", async () => {
      const { send, emit } = await start();
      await emit("permission.asked", { ...secondShape.request("per_1", undefined), sessionID: "ses_a" });
      expect(subagents()).toBe(2);
      await send("session.execution.interrupted", { sessionID: "ses_a" });

      expect(subagents()).toBe(1);
      expect(events().at(-1)).toBe("UserPromptSubmit");
    });

    it("does not keep one that ended before its call returned", async () => {
      const { send, call } = await start();
      await call("call_3", "subagent", { agent: "general", description: "c" });
      await send("session.execution.started", { sessionID: "ses_c" });
      await send("session.execution.failed", { sessionID: "ses_c" });
      await send("session.tool.success", { sessionID: "ses_1", id: "call_3", metadata: { status: "running", sessionID: "ses_c" } });

      expect(subagents()).toBe(2);
    });

    it("forgets a call whose end it missed once the session is idle", async () => {
      const { host, call, send, wait } = await quiet(plugins2x({ running: ["ses_1", "ses_2"] }));
      await call("call_1", "subagent", { agent: "general", description: "a" });
      await send("session.execution.succeeded", { sessionID: "ses_1" });
      await wait(1_000);
      await send("session.execution.started", { sessionID: "ses_1" });
      host.route = { type: "session", sessionID: "ses_2" };
      await wait(600);
      host.route = { type: "session", sessionID: "ses_1" };
      await wait(600);

      expect(subagents()).toBe(0);
    });

    it("counts none on another session, and both again on return", async () => {
      const { host, wait } = await start();
      host.route = { type: "session", sessionID: "ses_2" };
      await wait(600);
      expect(subagents()).toBe(0);
      host.route = { type: "session", sessionID: "ses_1" };
      await wait(600);
      expect(subagents()).toBe(2);
    });
  });

  it("drops a question whose answer it missed", async () => {
    const { host, emit, wait } = await quiet(plugins2x());
    await emit("permission.asked", secondShape.request("per_1", "call_1"));
    host.pending.set("ses_1", []);
    host.onServer.set("ses_1", []);
    await wait(3_000);

    expect(reports.slice(1)).toMatchObject([{ event: "PostToolUse", permissionId: "per_1" }, { event: "Stop" }, { event: "UserPromptSubmit" }]);
    for (const report of reports) expect(report).not.toHaveProperty("permissionDecision");
  });

  it("keeps the question of a background script after the turn ended", async () => {
    const { host, send, call, emit, wait } = await quiet(plugins2x());
    host.keepsRequests = true;
    await call("call_1", "execute", { code: "x", background: true });
    choux = "";
    let finish;
    answerChoux = () => ({ ...stdoutOf('{"answer":"allow"}'), exited: new Promise((resolve) => { finish = resolve; }) });
    await emit("permission.asked", secondShape.request("per_1", "call_1"));
    await send("session.tool.success", { sessionID: "ses_1", id: "call_1", metadata: { status: "running" } });
    await send("session.execution.succeeded", { sessionID: "ses_1" });
    await wait(1_000);

    expect(events().slice(-2)).toEqual(["Stop", "PermissionRequest"]);
    for (const report of reports.filter(({ event }) => event === "Stop")) expect(report).not.toHaveProperty("agentSessionId");
    expect(events()).not.toContain("PostToolUse");
    finish(0);
    await wait(10);
    expect(host.replies).toEqual([{ sessionID: "ses_1", requestID: "per_1", decision: "once" }]);
    await emit("permission.replied", secondShape.reply("per_1", "once"));
    expect(events().slice(-2)).toEqual(["PreToolUse", "Stop"]);
  });

  it.each([
    ["fails", () => { throw new Error("offline"); }],
    ["hangs", () => new Promise(() => {})],
  ])("keeps a question while the pending lookup %s, and drops it once that works", async (_case, serverList) => {
    const { host, send, emit, wait } = await quiet(plugins2x());
    host.serverList = serverList;
    await emit("permission.asked", secondShape.request("per_1", undefined));
    await send("session.execution.succeeded", { sessionID: "ses_1" });
    await wait(3_000);
    expect(events()).not.toContain("PostToolUse");

    host.serverList = () => [];
    await wait(6_000);
    expect(reports.filter(({ event }) => event === "PostToolUse")).toMatchObject([{ permissionId: "per_1" }]);
    expect(events().at(-1)).toBe("Stop");
  });

  it("does not disturb the shown wait with work of a session it left", async () => {
    const { host, call, emit, send, wait } = await quiet(plugins2x({ running: ["ses_1", "ses_2"] }));
    await emit("permission.asked", secondShape.request("per_1", "call_1"));
    host.route = { type: "session", sessionID: "ses_2" };
    await wait(600);
    await emit("permission.asked", { ...secondShape.request("per_2", "call_2"), sessionID: "ses_2" });
    reports.length = 0;
    await call("call_3", "read", { path: "a" });
    await send("session.tool.success", { sessionID: "ses_1", id: "call_3" });
    await send("session.compaction.started", { sessionID: "ses_1" });

    expect(reports).toEqual([]);
  });

  it.each([
    ["the run ended", ({ send }) => send("session.execution.interrupted", { sessionID: "ses_1" })],
    ["the plugin was unloaded", ({ cleanup, wait }) => { void cleanup(); return wait(10); }],
  ])("opens no question when %s while it looked for ptys", async (_case, end) => {
    const connected = await quiet(plugins2x());
    const { spawn } = globalThis.Bun;
    let release;
    globalThis.Bun.which = () => null;
    globalThis.Bun.spawn = (argv, options) => (
      argv[0] === "sh" ? { ...stdoutOf("/usr/bin/ptys"), exited: new Promise((resolve) => { release = resolve; }) } : spawn(argv, options)
    );
    await connected.emit("permission.asked", secondShape.request("per_1", "call_1"));
    expect(release).toBeTypeOf("function");
    await end(connected);
    release(0);
    await connected.wait(1_100);

    expect(questions).toEqual([]);
  });

  it("ends idle when an interrupted tool call reports after its run stopped", async () => {
    const { host, send, call, emit, wait } = await quiet(plugins2x());
    await call("call_1", "shell", { command: "ls" });
    await emit("permission.asked", secondShape.request("per_1", "call_1"));
    host.running.clear();
    host.onServer.clear();
    await send("session.tool.failed", { sessionID: "ses_1", id: "call_1" });
    await send("session.execution.interrupted", { sessionID: "ses_1" });
    await wait(1_000);

    expect(reports.at(-1)).toMatchObject({ event: "Stop", agentSessionId: "ses_1" });
  });

  it("delivers one report before it sends the next", async () => {
    const { host, wait } = await quiet(plugins2x({ running: ["ses_1", "ses_2"] }));
    let active = 0;
    let most = 0;
    vi.stubGlobal("fetch", async (_url, init) => {
      active += 1;
      most = Math.max(most, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      reports.push(JSON.parse(init.body).data);
      return new Response("{}");
    });
    host.route = { type: "session", sessionID: "ses_2" };
    await wait(600);

    expect(events()).toEqual(["Stop", "UserPromptSubmit"]);
    expect(most).toBe(1);
  });

  it("counts a subagent call that has not returned yet after a new announcement", async () => {
    const { host, call, wait } = await quiet(plugins2x({ running: ["ses_1", "ses_2"] }));
    await call("call_1", "subagent", { agent: "general", description: "look" });
    host.route = { type: "session", sessionID: "ses_2" };
    await wait(600);
    host.route = { type: "session", sessionID: "ses_1" };
    await wait(600);

    expect(reports.slice(-3)).toMatchObject([{ event: "Stop" }, { event: "PreToolUse", tool: "Task", detail: "look" }, { event: "UserPromptSubmit" }]);
  });

  it("keeps reporting after the clock is set back", async () => {
    const { send } = await quiet(plugins2x());
    vi.setSystemTime(Date.now() - 3_600_000);
    await send("session.compaction.started", { sessionID: "ses_1" });

    expect(events()).toEqual(["PreCompact"]);
  });

  it("waits for its last report before it unloads, but not forever", async () => {
    const { cleanup, wait } = await quiet(plugins2x());
    let deliver;
    vi.stubGlobal("fetch", () => new Promise((resolve) => { deliver = () => resolve(new Response("{}")); }));
    let closed = false;
    void cleanup().then(() => { closed = true; });
    await wait(50);
    expect(closed).toBe(false);
    deliver();
    await wait(1);
    expect(closed).toBe(true);

    const other = await plugins2x();
    closed = false;
    void other.cleanup().then(() => { closed = true; });
    await wait(1_100);
    expect(closed).toBe(true);
  });

  it("reports idle on the home screen without naming a session", async () => {
    await plugins2x({ route: { type: "home" }, running: [] });

    expect(events()).toEqual(["Stop"]);
    expect(reports[0]).not.toHaveProperty("agentSessionId");
  });

  it("ends its sessions and stops when unloaded", async () => {
    const { cleanup, emit, wait } = await quiet(plugins2x());
    const closing = cleanup();
    await wait(20);
    await closing;
    await emit("permission.asked", secondShape.request("per_1", "call_1"));
    await wait(1_000);

    expect(reports).toMatchObject([{ event: "SessionEnd", agentSessionId: "ses_1" }]);
    expect(questions).toEqual([]);
  });

  it("survives a failed reply and odd events", async () => {
    const connected = await quiet(plugins2x());
    connected.host.replyError = new Error("PermissionNotFoundError");
    choux = { answer: "allow" };
    for (const type of ["session.tool.called", "session.tool.failed", "session.created", "session.deleted", "constructor"]) {
      for (const data of [undefined, null, {}, { sessionID: 7 }]) await connected.send(type, data);
    }
    await connected.emit("permission.asked", secondShape.request("per_1", "call_1"));

    expect(connected.host.replies).toEqual([{ sessionID: "ses_1", requestID: "per_1", decision: "once" }]);
  });
});
