import { describe, expect, it } from "vitest";
import { identifiedPaneState, sharesTmuxSocket, tmuxServerOf, unidentifiedPaneState, type AgentPlacement } from "./agentPlacement";
import { agentStateKey } from "./agentStateKey";
import type { AgentState } from "./types";

const A = "/tmp/tmux-1000/default,100";
const B = "/tmp/tmux-1000/work,200";

function state(sessionId: string, overrides: Partial<AgentState> = {}): AgentState {
  return { agent: "claude-code", activity: "idle", sessionId, pane: "%1", subagents: 0, updatedAt: 1, ...overrides };
}

function placement(states: AgentState[], views: Record<string, string> = {}): AgentPlacement {
  return {
    agentStates: Object.fromEntries(states.map((each) => [agentStateKey(each), each])),
    tmuxViews: Object.fromEntries(Object.entries(views).map(([id, tmuxServer]) => [id, { tmuxServer, panes: [], agents: {} }])),
  };
}

describe("tmuxServerOf", () => {
  it("takes the reported server over any other evidence", () => {
    const reported = state("s1", { tmuxServer: B });
    expect(tmuxServerOf(reported, placement([reported], { s1: A }))).toBe(B);
  });

  it("infers the only server known for the session", () => {
    const old = state("s1");
    expect(tmuxServerOf(old, placement([old], { s1: A }))).toBe(A);
    expect(tmuxServerOf(old, placement([old, state("s1", { pane: "%2", tmuxServer: A })]))).toBe(A);
  });

  it("leaves out a server that the viewed one replaced on its socket", () => {
    const old = state("s1");
    const former = state("s1", { pane: "%2", tmuxServer: "/tmp/tmux-1000/default,99" });
    expect(tmuxServerOf(old, placement([old, former], { s1: A }))).toBe(A);
  });

  it("infers nothing from no server, two servers or another session", () => {
    const old = state("s1");
    expect(tmuxServerOf(old, placement([old]))).toBeUndefined();
    expect(tmuxServerOf(old, placement([old, state("s1", { pane: "%2", tmuxServer: B })], { s1: A }))).toBeUndefined();
    expect(tmuxServerOf(old, placement([old, state("s2", { tmuxServer: A })], { s2: A }))).toBeUndefined();
  });
});

describe("identifiedPaneState", () => {
  it("finds a pane by its server, not by the session that reported it", () => {
    const onA = state("s1", { tmuxServer: A });
    const onB = state("s2", { tmuxServer: B, activity: "waiting" });
    const both = placement([onA, onB]);

    expect(identifiedPaneState(A, "%1", both)).toBe(onA);
    expect(identifiedPaneState(B, "%1", both)).toBe(onB);
    expect(identifiedPaneState(B, "%2", both)).toBeUndefined();
  });
});

describe("unidentifiedPaneState", () => {
  it("matches a pane of the session's only server", () => {
    const old = state("s1");
    expect(unidentifiedPaneState(A, "%1", placement([old], { s1: A }))).toBe(old);
    expect(unidentifiedPaneState(A, "%2", placement([old], { s1: A }))).toBeUndefined();
    expect(unidentifiedPaneState(B, "%1", placement([old], { s1: A }))).toBeUndefined();
  });

  it("matches nothing while another session's same pane id could be the same pane", () => {
    expect(unidentifiedPaneState(A, "%1", placement([state("s1"), state("s2")], { s1: A }))).toBeUndefined();
  });

  it("ignores another session's same pane id on another server", () => {
    const old = state("s1");
    expect(unidentifiedPaneState(A, "%1", placement([old, state("s2")], { s1: A, s2: B }))).toBe(old);
  });

  it("takes the newest report of one pane seen through two sessions of one server", () => {
    const newer = state("s2", { updatedAt: 5 });
    expect(unidentifiedPaneState(A, "%1", placement([newer, state("s1")], { s1: A, s2: A }))).toBe(newer);
  });
});

describe("sharesTmuxSocket", () => {
  it("compares the socket path and ignores the server pid", () => {
    expect(sharesTmuxSocket("/tmp/a,1", "/tmp/a,2")).toBe(true);
    expect(sharesTmuxSocket("/tmp/a,1,1", "/tmp/a,2,1")).toBe(false);
    expect(sharesTmuxSocket(A, B)).toBe(false);
  });
});
