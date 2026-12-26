import { describe, expect, it } from "vitest";
import type { AgentState } from "../../registry/types";
import { AGENT_ACTIVE_STALE_MS, AGENT_STATE_TTL_MS, AGENT_WAITING_STALE_MS, isAgentStateData, isAgentStateStale, parseAgentStateData, reduceAgentState, sweepAgentStates } from "./agentState";

function event(name: string, at: number, extra: Record<string, unknown> = {}) {
  return { agent: "claude-code", event: name, at, ...extra } as never;
}

function reduce(previous: AgentState | undefined, name: string, at: number, extra: Record<string, unknown> = {}) {
  return reduceAgentState(previous, "session-1", event(name, at, extra));
}

describe("isAgentStateData", () => {
  it("accepts the minimum envelope", () => {
    expect(isAgentStateData({ agent: "claude-code", event: "Stop", at: 1 })).toBe(true);
  });

  it("rejects a missing or empty required field", () => {
    expect(isAgentStateData({ event: "Stop", at: 1 })).toBe(false);
    expect(isAgentStateData({ agent: "", event: "Stop", at: 1 })).toBe(false);
    expect(isAgentStateData({ agent: "claude-code", event: "Stop" })).toBe(false);
    expect(isAgentStateData({ agent: "claude-code", event: "Stop", at: "1" })).toBe(false);
  });

  it("rejects a non-string optional field", () => {
    expect(isAgentStateData({ agent: "claude-code", event: "Stop", at: 1, pane: 3 })).toBe(false);
  });

  it("rejects anything that is not an object", () => {
    expect(isAgentStateData(null)).toBe(false);
    expect(isAgentStateData("Stop")).toBe(false);
  });
});

describe("parseAgentStateData", () => {
  const withIdentity = {
    agent: "opencode",
    event: "PermissionDenied",
    at: 1,
    turnId: "turn_1",
    permissionId: "per_1",
    tmuxServer: "/tmp/tmux-1000/default,4242",
    subagentId: "sub_1",
    permissionDecision: "denied",
  };

  it("keeps the identity fields and the decision", () => {
    expect(parseAgentStateData(withIdentity)).toEqual(withIdentity);
    expect(parseAgentStateData({ ...withIdentity, permissionDecision: "approved" })?.permissionDecision).toBe("approved");
  });

  it("reads a report from hooks that predate the identity fields", () => {
    const report = { agent: "claude-code", event: "PreToolUse", at: 1, pane: "%3", tool: "Bash", toolUseId: "call-1" };

    expect(parseAgentStateData(report)).toEqual(report);
  });

  it.each(["turnId", "permissionId", "tmuxServer", "permissionDecision"])("drops only a malformed %s", (field) => {
    for (const malformed of ["", 7, null, {}]) {
      expect(parseAgentStateData({ ...withIdentity, [field]: malformed })).toEqual({ ...withIdentity, [field]: undefined });
    }
  });

  it("remembers that a subagent reported when its ID is unusable", () => {
    expect(parseAgentStateData({ ...withIdentity, subagentId: 7 })).toEqual({ ...withIdentity, subagentId: undefined, fromUnidentifiedSubagent: true });
  });

  it("does not read an unknown decision as an approval", () => {
    expect(parseAgentStateData({ ...withIdentity, permissionDecision: "allow" })?.permissionDecision).toBeUndefined();
  });

  it("still rejects a report that was malformed before", () => {
    expect(parseAgentStateData({ ...withIdentity, pane: 3 })).toBeUndefined();
    expect(parseAgentStateData({ ...withIdentity, agent: "" })).toBeUndefined();
  });
});

describe("reduceAgentState", () => {
  it("records the tmux server beside the pane", () => {
    expect(reduce(undefined, "Stop", 10, { pane: "%3", tmuxServer: "/tmp/a,1" })).toMatchObject({ pane: "%3", tmuxServer: "/tmp/a,1" });
  });

  it.each([["with an explicit decision", { permissionDecision: "denied", permissionId: "per_1" }], ["from older hooks", {}]])("returns to work after a denial %s", (_case, decision) => {
    const waiting = reduce(undefined, "PermissionRequest", 10, { tool: "Bash", detail: "npm test", message: "Allow?" });

    expect(reduce(waiting, "PermissionDenied", 20, decision)).toMatchObject({
      activity: "busy",
      tool: undefined,
      detail: undefined,
      message: undefined,
      updatedAt: 20,
    });
  });

  it("ends a wait when the tool that asked fails", () => {
    const waiting = reduce(undefined, "PermissionRequest", 10, { tool: "Bash", detail: "npm test", message: "Allow?" });

    expect(reduce(waiting, "PostToolUseFailure", 20)).toMatchObject({ activity: "busy", waitingSince: undefined, tool: undefined, message: undefined });
  });

  it("resumes the approved tool", () => {
    const waiting = reduce(undefined, "PermissionRequest", 10, { tool: "Bash", detail: "npm test", message: "Allow?" });
    const resumed = reduce(waiting, "PreToolUse", 20, { tool: "Bash", detail: "npm test", permissionDecision: "approved", permissionId: "per_1" });

    expect(resumed).toMatchObject({ activity: "tool", tool: "Bash", detail: "npm test", message: undefined });
  });

  it("resumes an approved subagent without counting it again", () => {
    const started = reduce(undefined, "PreToolUse", 10, { tool: "Task" });
    const waiting = reduce(started, "PermissionRequest", 20, { tool: "Task", message: "Allow?" });

    expect(reduce(waiting, "PostToolUse", 30, { tool: "Task", permissionDecision: "approved" })).toMatchObject({ activity: "busy", subagents: 1 });
  });

  it.each([["PermissionDenied", "denied"], ["PreToolUse", "approved"]])("does not let a %s from before the current wait clear it", (name, permissionDecision) => {
    const waiting = reduce(undefined, "PermissionRequest", 30, { tool: "Bash" });

    expect(reduce(waiting, name, 20, { permissionDecision })).toBe(waiting);
  });

  it("starts idle and records the reporting pane", () => {
    const state = reduce(undefined, "SessionStart", 10, { pane: "%3", cwd: "/repo" });

    expect(state).toMatchObject({ activity: "idle", sessionId: "session-1", pane: "%3", cwd: "/repo", subagents: 0 });
  });

  it("walks a turn from prompt through tool to idle", () => {
    let state = reduce(undefined, "SessionStart", 10);
    state = reduce(state, "UserPromptSubmit", 20);
    expect(state?.activity).toBe("busy");

    state = reduce(state, "PreToolUse", 30, { tool: "Bash", detail: "npm test" });
    expect(state).toMatchObject({ activity: "tool", tool: "Bash", detail: "npm test" });

    state = reduce(state, "PostToolUse", 40);
    expect(state).toMatchObject({ activity: "busy", tool: undefined, detail: undefined });

    state = reduce(state, "Stop", 50);
    expect(state?.activity).toBe("idle");
  });

  it("carries the message and asked-about tool while waiting, and clears them on the next turn", () => {
    let state = reduce(undefined, "PermissionRequest", 10, { message: "Allow Bash?", tool: "Bash", detail: "rm -rf build" });
    expect(state).toMatchObject({ activity: "waiting", message: "Allow Bash?", tool: "Bash", detail: "rm -rf build" });

    state = reduce(state, "Stop", 20);
    expect(state).toMatchObject({ message: undefined, tool: undefined, detail: undefined });
  });

  it("dates a wait from its first event until the agent moves on", () => {
    const waiting = reduce(undefined, "PermissionRequest", 10, { agentSessionId: "run-a" });
    const reminded = reduce(waiting, "Notification", 11, { agentSessionId: "run-a" });
    const withSubagent = reduce(reminded, "SubagentStart", 12);
    expect([waiting, reminded, withSubagent].map((state) => state?.waitingSince)).toEqual([10, 10, 10]);
    expect(waiting?.agentSessionId).toBe("run-a");

    const working = reduce(withSubagent, "PostToolUse", 13);
    expect(working?.waitingSince).toBeUndefined();
    expect(reduce(working, "PermissionRequest", 14)?.waitingSince).toBe(14);
  });

  it("keeps naming the run that asked while other runs of the pane report", () => {
    const asked = reduce(undefined, "PermissionRequest", 10, { agentSessionId: "child-a" });
    const reminded = reduce(reduce(asked, "SubagentStop", 11, { agentSessionId: "parent" }), "Notification", 12, { agentSessionId: "parent" });
    expect(reminded?.agentSessionId).toBe("child-a");
    expect(reduce(reminded, "PermissionRequest", 13, { agentSessionId: "child-b" })?.agentSessionId).toBe("child-b");
    expect(reduce(reminded, "PostToolUse", 13, { agentSessionId: "parent" })?.agentSessionId).toBe("parent");
  });

  it("starts a new wait when an answered agent asks again, and forgets the outcome once it works", () => {
    const answered: AgentState = { ...reduce(undefined, "PermissionRequest", 10) as AgentState, promptOutcome: "answered" };
    expect(reduce(answered, "SubagentStart", 11)).toMatchObject({ promptOutcome: "answered", waitingSince: 10 });
    expect(reduce(answered, "PermissionRequest", 11)).toMatchObject({ promptOutcome: undefined, waitingSince: 11 });
    expect(reduce(answered, "PostToolUse", 11)?.promptOutcome).toBeUndefined();

    const inTerminal: AgentState = { ...answered, promptOutcome: "left-to-terminal" };
    expect(reduce(inTerminal, "Notification", 11)).toMatchObject({ promptOutcome: "left-to-terminal", waitingSince: 10 });
  });

  it("keeps an idle session idle when Claude Code nags about an empty prompt", () => {
    let state = reduce(undefined, "Stop", 10);
    state = reduce(state, "Notification", 20, { message: "Claude is waiting for your input" });

    expect(state).toMatchObject({ activity: "idle", updatedAt: 20 });
  });

  it("raises a Notification to waiting while a turn is still running", () => {
    let state = reduce(undefined, "PreToolUse", 10, { tool: "Bash", detail: "npm test" });
    state = reduce(state, "Notification", 20, { message: "Claude needs your permission to use Bash" });

    expect(state).toMatchObject({ activity: "waiting", tool: "Bash", message: "Claude needs your permission to use Bash" });
  });

  it("counts a Task tool as a subagent and stops at zero", () => {
    let state = reduce(undefined, "PreToolUse", 10, { tool: "Task" });
    state = reduce(state, "PreToolUse", 20, { tool: "Task" });
    expect(state?.subagents).toBe(2);

    state = reduce(state, "SubagentStop", 30);
    expect(state?.subagents).toBe(1);

    state = reduce(state, "SubagentStop", 40);
    state = reduce(state, "SubagentStop", 50);
    expect(state?.subagents).toBe(0);
  });

  it("keeps the activity across a SubagentStop", () => {
    const previous = reduce(undefined, "PreToolUse", 10, { tool: "Task" });

    expect(reduce(previous, "SubagentStop", 20)?.activity).toBe("tool");
  });

  it("drops the entry on SessionEnd", () => {
    const previous = reduce(undefined, "UserPromptSubmit", 10);

    expect(reduce(previous, "SessionEnd", 20)).toBeUndefined();
  });

  it("reports compaction and returns to work when it finishes", () => {
    const compacting = reduce(undefined, "PreCompact", 10);
    expect(compacting?.activity).toBe("compacting");

    expect(reduce(compacting, "PostCompact", 20)?.activity).toBe("busy");
  });

  it("counts a reported subagent start without disturbing the current activity", () => {
    let state = reduce(undefined, "PreToolUse", 10, { agent: "codex", tool: "Bash", detail: "npm test" });
    state = reduce(state, "SubagentStart", 20);

    expect(state).toMatchObject({ subagents: 1, activity: "tool", tool: "Bash", detail: "npm test" });
  });

  it("counts nested subagent starts and never falls below zero", () => {
    let state = reduce(undefined, "SubagentStart", 10, { agent: "codex" });
    state = reduce(state, "SubagentStart", 20, { agent: "codex" });
    expect(state?.subagents).toBe(2);

    state = reduce(state, "SubagentStop", 30, { agent: "codex" });
    state = reduce(state, "SubagentStop", 40, { agent: "codex" });
    state = reduce(state, "SubagentStop", 50, { agent: "codex" });
    expect(state?.subagents).toBe(0);
  });

  it("clears transient state and subagents when a Codex run stops", () => {
    let state = reduce(undefined, "PermissionRequest", 10, { agent: "codex", tool: "Bash", detail: "rm -rf build", message: "Approve?" });
    state = reduce(state, "SubagentStart", 20, { agent: "codex" });
    state = reduce(state, "Stop", 30, { agent: "codex" });

    expect(state).toMatchObject({ activity: "idle", tool: undefined, detail: undefined, message: undefined, subagents: 0 });
  });

  it("waits on a Codex permission request without losing the tool it names", () => {
    let state = reduce(undefined, "PreToolUse", 10, { agent: "codex", tool: "apply_patch", detail: "*** Begin Patch" });
    state = reduce(state, "PermissionRequest", 20, { agent: "codex", message: "Codex needs your approval to use apply_patch" });

    expect(state).toMatchObject({
      activity: "waiting",
      tool: "apply_patch",
      detail: "*** Begin Patch",
      message: "Codex needs your approval to use apply_patch",
    });
  });

  it("drops a Codex entry on SessionEnd", () => {
    const previous = reduce(undefined, "UserPromptSubmit", 10, { agent: "codex" });

    expect(reduce(previous, "SessionEnd", 20, { agent: "codex" })).toBeUndefined();
  });

  it("ignores a Codex event that arrives out of order", () => {
    const previous = reduce(undefined, "Stop", 50, { agent: "codex" });

    expect(reduce(previous, "SubagentStart", 20, { agent: "codex" })).toBe(previous);
  });

  it("keeps an unknown event alive without changing the activity", () => {
    const previous = reduce(undefined, "UserPromptSubmit", 10);
    const state = reduce(previous, "SomethingNew", 20);

    expect(state).toMatchObject({ activity: "busy", updatedAt: 20 });
  });

  it("ignores an event that arrives out of order", () => {
    const previous = reduce(undefined, "Stop", 50);

    expect(reduce(previous, "UserPromptSubmit", 20)).toBe(previous);
  });

  it("does not resurrect an ended agent with a late event", () => {
    const previous = reduce(undefined, "PreToolUse", 50, { tool: "Bash" });
    const ended = reduce(previous, "SessionEnd", 60);

    expect(ended).toBeUndefined();
  });
});

describe("sweepAgentStates", () => {
  const fresh = reduce(undefined, "Stop", 1_000_000) as AgentState;
  const stale = reduce(undefined, "Stop", 1) as AgentState;

  it("returns undefined when nothing expired, so callers can skip the write", () => {
    expect(sweepAgentStates({ "pane:%3": fresh }, 1_000_000)).toBeUndefined();
  });

  it("drops entries past the TTL", () => {
    const swept = sweepAgentStates({ "pane:%3": fresh, "pane:%4": stale }, 1_000_000 + AGENT_STATE_TTL_MS - 1);

    expect(swept).toEqual({ "pane:%3": fresh });
  });

  it("flags an active state that stopped reporting", () => {
    const running = reduce(undefined, "PreToolUse", 1_000_000, { tool: "Bash" }) as AgentState;
    const swept = sweepAgentStates({ "pane:%3": running }, 1_000_000 + AGENT_ACTIVE_STALE_MS);

    expect(swept?.["pane:%3"]).toEqual({ ...running, stale: true });
  });

  it("keeps the reported activity when it goes stale", () => {
    const running = reduce(undefined, "PreToolUse", 1_000_000, { tool: "Bash" }) as AgentState;
    const swept = sweepAgentStates({ "pane:%3": running }, 1_000_000 + AGENT_ACTIVE_STALE_MS);

    expect(swept?.["pane:%3"]?.activity).toBe("tool");
    expect(swept?.["pane:%3"]?.tool).toBe("Bash");
  });

  it("clears the flag once the agent reports again", () => {
    const flagged = { ...(reduce(undefined, "PreToolUse", 1_000_000, { tool: "Bash" }) as AgentState), stale: true };
    const swept = sweepAgentStates({ "pane:%3": flagged }, 1_000_000 + 1);

    expect(swept?.["pane:%3"]?.stale).toBe(false);
  });

  it("leaves an idle state alone", () => {
    expect(sweepAgentStates({ "pane:%3": fresh }, 1_000_000 + AGENT_ACTIVE_STALE_MS)).toBeUndefined();
  });
});

describe("isAgentStateStale", () => {
  const at = 1_000_000;
  const waiting = reduce(undefined, "PermissionRequest", at, { message: "Allow?" }) as AgentState;
  const busy = reduce(undefined, "UserPromptSubmit", at) as AgentState;

  it("gives a waiting state a longer grace than an active one", () => {
    expect(isAgentStateStale(busy, at + AGENT_ACTIVE_STALE_MS)).toBe(true);
    expect(isAgentStateStale(waiting, at + AGENT_ACTIVE_STALE_MS)).toBe(false);
    expect(isAgentStateStale(waiting, at + AGENT_WAITING_STALE_MS)).toBe(true);
  });

  it("never calls an idle state stale", () => {
    const idle = reduce(undefined, "Stop", at) as AgentState;

    expect(isAgentStateStale(idle, at + AGENT_STATE_TTL_MS)).toBe(false);
  });
});
