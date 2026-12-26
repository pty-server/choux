import { describe, expect, it } from "vitest";
import { agentsAskingInTerminal, askedByAgent, attentionCounts, isSameWait } from "./agentWaits";
import { agentStateKey } from "./agentStateKey";
import type { AgentState, PendingQuestion } from "./types";

const A = "/tmp/tmux-1000/default,100";
const B = "/tmp/tmux-1000/work,200";

function wait(overrides: Partial<AgentState> = {}): AgentState {
  return {
    agent: "claude-code", activity: "waiting", sessionId: "s1", pane: "%1", tmuxServer: A, agentSessionId: "run-a",
    subagents: 0, updatedAt: 5, waitingSince: 5, ...overrides,
  };
}

function question(overrides: Partial<PendingQuestion> = {}): PendingQuestion {
  return {
    id: "server:q", status: "pending", serverId: "server", serverLabel: "Server", sessionId: "s1", sessionLabel: "Agent",
    message: "Allow?", options: [{ id: "allow", label: "Allow" }], notes: true, blocks: [],
    origin: { agent: "claude-code", agentSessionId: "run-a", pane: "%1", tmuxServer: A }, ...overrides,
  };
}

const host = (...states: AgentState[]) => ({
  config: { id: "server" },
  agentStates: Object.fromEntries(states.map((state) => [agentStateKey(state), state])),
});

describe("askedByAgent", () => {
  it.each<[string, Partial<AgentState>, boolean]>([
    ["the same run in the same pane", {}, true],
    ["a report without a run or tmux server", { agentSessionId: undefined, tmuxServer: undefined }, true],
    ["the same pane seen through another session", { sessionId: "s2" }, true],
    ["another agent", { agent: "codex" }, false],
    ["another run", { agentSessionId: "run-b" }, false],
    ["another pane", { pane: "%2" }, false],
    ["the same pane id on another tmux server", { tmuxServer: B }, false],
    ["an unidentified pane of another session", { sessionId: "s2", tmuxServer: undefined }, false],
  ])("compares %s", (_, overrides, expected) => {
    expect(askedByAgent(question(), wait(overrides))).toBe(expected);
  });

  it("matches nobody for a question without an origin", () => {
    expect(askedByAgent(question({ origin: undefined }), wait())).toBe(false);
  });
});

describe("isSameWait", () => {
  it("follows a wait to another session and to its tmux identity, but not to the next wait or another pane", () => {
    expect(isSameWait(wait(), wait({ sessionId: "s2", updatedAt: 9 }))).toBe(true);
    expect(isSameWait(wait({ tmuxServer: undefined }), wait())).toBe(true);
    expect(isSameWait(wait(), wait({ waitingSince: 6 }))).toBe(false);
    expect(isSameWait(wait(), wait({ pane: "%2" }))).toBe(false);
    expect(isSameWait(wait(), wait({ tmuxServer: B }))).toBe(false);
    expect(isSameWait(wait(), wait({ pane: undefined, tmuxServer: undefined }))).toBe(false);
  });
});

describe("attentionCounts", () => {
  it("counts a request and its waiting agent once, apart from an agent waiting in its terminal", () => {
    const other = wait({ agent: "codex", agentSessionId: "run-b", pane: "%2" });
    expect(attentionCounts("s1", host(wait(), other), [question()])).toEqual({ requests: 1, waitingInTerminal: 1 });
  });

  it("counts every waiting agent as waiting in its terminal without requests", () => {
    expect(attentionCounts("s1", host(wait(), wait({ pane: "%2", promptOutcome: "left-to-terminal" }), wait({ pane: "%3", sessionId: "s2" })), [])).toEqual({ requests: 0, waitingInTerminal: 2 });
  });

  it("counts neither an answer under way nor an agent that was answered or works", () => {
    const sending = question({ status: "sending" });
    const quiet = [wait({ pane: "%2", promptOutcome: "answered" }), wait({ pane: "%4", activity: "tool" })];
    expect(attentionCounts("s1", host(wait(), ...quiet), [sending])).toEqual({ requests: 0, waitingInTerminal: 0 });
  });

  it("still counts an agent that has waited long enough to go stale", () => {
    expect(attentionCounts("s1", host(wait({ stale: true })), [])).toEqual({ requests: 0, waitingInTerminal: 1 });
  });

  it("counts a prompt left to the terminal beside another request of the same agent", () => {
    expect(attentionCounts("s1", host(wait({ promptOutcome: "left-to-terminal" })), [question()])).toEqual({ requests: 1, waitingInTerminal: 1 });
  });

  it("sends the user to the terminal of an agent whose answer may not have arrived", () => {
    expect(attentionCounts("s1", host(wait()), [question({ status: "uncertain" })])).toEqual({ requests: 0, waitingInTerminal: 1 });
  });

  it("hides no agent behind a question that several of them could have asked", () => {
    const vague = question({ origin: { agent: "claude-code" } });
    expect(attentionCounts("s1", host(wait(), wait({ pane: "%2", agentSessionId: "run-b" })), [vague])).toEqual({ requests: 1, waitingInTerminal: 2 });
    expect(attentionCounts("s1", host(wait()), [vague])).toEqual({ requests: 1, waitingInTerminal: 0 });
  });

  it("does not let a question of another server cover a waiting agent", () => {
    expect(agentsAskingInTerminal(host(wait()), [question({ serverId: "elsewhere" })])).toHaveLength(1);
    expect(attentionCounts("s1", host(), [question({ serverId: "elsewhere" }), question({ sessionId: "s2" })])).toEqual({ requests: 0, waitingInTerminal: 0 });
  });
});
