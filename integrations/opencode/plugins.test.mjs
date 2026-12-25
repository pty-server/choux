import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChouxAgentState } from "./choux-agent-state.js";
import { ChouxPermission } from "./choux-permission.js";

const ENDPOINT = "http://127.0.0.1:1/v1/events";
const TMUX_ENV = { TMUX: "/tmp/choux-test/default,4242,0", TMUX_PANE: "%3" };

let reports;
let questions;
let choux;

function stdoutOf(text) {
  return { exited: Promise.resolve(0), stdout: new Response(text).body, kill() {} };
}

beforeEach(() => {
  reports = [];
  questions = [];
  choux = { cancelled: true };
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
      return stdoutOf(JSON.stringify(choux));
    },
  });
});

afterEach(() => {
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

describe.each([["permission.asked", currentShape], ["permission.updated", olderShape]])("choux-agent-state.js on %s", (_name, shape) => {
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
