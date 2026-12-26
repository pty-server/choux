import { describe, expect, it } from "vitest";
import type { AgentPlacement } from "../../registry/agentPlacement";
import { agentStateKey } from "../../registry/agentStateKey";
import type { AgentActivity, AgentState } from "../../registry/types";
import type { TmuxListingSnapshot } from "./tmuxWindows";
import { agentInWindow, agentOutsideWindows } from "./windowAgents";

const A = "/tmp/tmux-1000/default,100";
const B = "/tmp/tmux-1000/work,200";

function state(pane: string | undefined, overrides: Partial<AgentState> = {}): AgentState {
  return { agent: "claude-code", activity: "idle", sessionId: "s1", pane, tmuxServer: pane && A, subagents: 0, updatedAt: 1, ...overrides };
}

function placement(states: AgentState[], servers: Record<string, string> = { s1: A }): AgentPlacement {
  return {
    agentStates: Object.fromEntries(states.map((each) => [agentStateKey(each), each])),
    tmuxViews: Object.fromEntries(Object.entries(servers).map(([id, tmuxServer]) => [id, { tmuxServer, panes: [], agents: {} }])),
  };
}

function snapshot(overrides: Partial<TmuxListingSnapshot> = {}): TmuxListingSnapshot {
  return {
    tty: "pts/5",
    tmuxServer: A,
    windows: [{ id: "@1", index: "0", name: "main", active: true, command: "zsh", paneTitle: "" }],
    panes: ["%1", "%2"].map((id) => ({ id, windowId: "@1", command: "zsh", pid: id.slice(1) })),
    paneAgents: { "%1": ["claude"], "%2": ["codex"] },
    reportTimes: {},
    ...overrides,
  };
}

const activities: AgentActivity[] = ["waiting", "busy", "tool", "compacting", "idle"];
const variants: Pick<AgentState, "activity" | "stale">[] = [
  ...activities.map((activity) => ({ activity })),
  ...activities.filter((activity) => activity !== "idle").map((activity) => ({ activity, stale: true })),
];

function expectedRank({ activity, stale }: Pick<AgentState, "activity" | "stale">): number {
  const rank = activity === "waiting" ? 0 : activity === "idle" ? 2 : 1;
  return stale ? rank + 3 : rank;
}

describe("agentInWindow", () => {
  const pairs = variants.flatMap((one) => variants.map((other) => [one, other] as const));

  it.each(pairs)("takes name and state from the same pane for %j beside %j", (one, other) => {
    const first = state("%1", one);
    const second = state("%2", { ...other, agent: "codex" });
    const shown = agentInWindow("@1", snapshot(), placement([second, first]));

    expect(shown).toEqual(expectedRank(other) < expectedRank(one) ? { agent: "Codex", state: second } : { agent: "Claude Code", state: first });
  });

  it("names the detected process when nothing has reported", () => {
    expect(agentInWindow("@1", snapshot(), placement([]))).toEqual({ agent: "Claude Code" });
    expect(agentInWindow("@1", snapshot({ paneAgents: {} }), placement([]))).toBeUndefined();
    expect(agentInWindow("@2", snapshot(), placement([state("%1")]))).toBeUndefined();
  });

  it("prefers a pane with a state to one with only a process", () => {
    const codex = state("%2", { agent: "codex", activity: "waiting", stale: true });
    expect(agentInWindow("@1", snapshot(), placement([codex]))).toEqual({ agent: "Codex", state: codex });
  });

  it("trusts the process when the pane's state names another agent and has not changed since the listing", () => {
    const former = state("%1", { activity: "waiting" });
    const listed = snapshot({ paneAgents: { "%1": ["codex"] }, reportTimes: { [agentStateKey(former)]: former.updatedAt } });

    expect(agentInWindow("@1", listed, placement([former]))).toEqual({ agent: "Codex" });
    expect(agentOutsideWindows("s1", listed, placement([former]))?.state).toBe(former);
  });

  it("trusts a state that is newer than the listing", () => {
    const listed = { paneAgents: { "%1": ["claude" as const] } };
    const started = state("%1", { agent: "codex", activity: "waiting", updatedAt: 5 });

    expect(agentInWindow("@1", snapshot(listed), placement([started]))).toEqual({ agent: "Codex", state: started });
    expect(agentInWindow("@1", snapshot({ ...listed, reportTimes: { [agentStateKey(started)]: 4 } }), placement([started]))?.state).toBe(started);
  });

  it("trusts the state when its agent runs below another one in the pane", () => {
    const nested = state("%1", { agent: "codex", activity: "waiting" });
    expect(agentInWindow("@1", snapshot({ paneAgents: { "%1": ["claude", "codex"] } }), placement([nested]))).toEqual({ agent: "Codex", state: nested });
  });

  it("keeps the state of an agent whose process it cannot recognize", () => {
    const waiting = state("%1", { agent: "gemini", activity: "waiting" });
    expect(agentInWindow("@1", snapshot({ paneAgents: { "%1": ["codex"] } }), placement([waiting]))).toEqual({ agent: "gemini", state: waiting });
  });

  it.each([5, 15])("takes the newer of two running agents in one pane when the one without a tmux server is from %i", (updatedAt) => {
    const claude = state("%1", { activity: "tool", updatedAt: 10 });
    const codex = state("%1", { agent: "codex", activity: "waiting", tmuxServer: undefined, updatedAt });
    const nested = snapshot({ paneAgents: { "%1": ["claude", "codex"] } });
    const both = placement([claude, codex]);

    expect(agentInWindow("@1", nested, both)?.state).toBe(updatedAt > 10 ? codex : claude);
    expect(agentOutsideWindows("s1", nested, both)?.state).toBe(updatedAt > 10 ? claude : codex);
  });

  it("shows a reported state before its process is detected", () => {
    const started = state("%1", { activity: "busy" });
    const other = state("%1", { agent: "gemini" });
    expect(agentInWindow("@1", snapshot({ paneAgents: {} }), placement([started]))).toEqual({ agent: "Claude Code", state: started });
    expect(agentInWindow("@1", snapshot({ paneAgents: {} }), placement([other]))).toEqual({ agent: "gemini", state: other });
  });

  it("ignores the same pane id on another tmux server", () => {
    expect(agentInWindow("@1", snapshot(), placement([state("%1", { tmuxServer: B, activity: "waiting" })]))).toEqual({ agent: "Claude Code" });
    expect(agentInWindow("@1", snapshot({ tmuxServer: undefined }), placement([state("%1")]))).toEqual({ agent: "Claude Code" });
  });

  it("shows one pane alike in every session attached to its server", () => {
    const shared = state("%1", { sessionId: "s2", activity: "waiting" });
    expect(agentInWindow("@1", snapshot(), placement([shared], { s1: A, s2: A }))?.state).toBe(shared);
  });

  it("places a state without a tmux server only when a known server and process confirm it", () => {
    const old = state("%1", { tmuxServer: undefined, activity: "waiting" });

    expect(agentInWindow("@1", snapshot(), placement([old]))).toEqual({ agent: "Claude Code", state: old });
    expect(agentInWindow("@1", snapshot(), placement([old], {}))).toEqual({ agent: "Claude Code" });
    expect(agentInWindow("@1", snapshot(), placement([old, state("%7", { tmuxServer: B })]))).toEqual({ agent: "Claude Code" });
    expect(agentInWindow("@1", snapshot(), placement([old, { ...old, sessionId: "s2" }]))).toEqual({ agent: "Claude Code" });
    expect(agentInWindow("@1", snapshot({ paneAgents: {} }), placement([old]))).toBeUndefined();
  });

  it("survives a pane id that names an object member", () => {
    const hostile = state("__proto__", { tmuxServer: undefined });
    expect(agentOutsideWindows("s1", snapshot(), placement([hostile]))?.state).toBe(hostile);
  });
});

describe("agentOutsideWindows", () => {
  it("shows a state that names no pane", () => {
    const paneless = state(undefined, { activity: "busy" });
    expect(agentOutsideWindows("s1", snapshot(), placement([paneless]))).toEqual({ agent: "Claude Code", state: paneless });
    expect(agentOutsideWindows("s2", snapshot(), placement([paneless]))).toBeUndefined();
  });

  it("leaves out panes in the session's windows, and panes of the server that the listed one replaced", () => {
    const former = state("%1", { tmuxServer: "/tmp/tmux-1000/default,99" });
    const listed = snapshot({ reportTimes: { [agentStateKey(former)]: former.updatedAt } });
    expect(agentOutsideWindows("s1", listed, placement([state("%1"), former]))).toBeUndefined();
  });

  it("shows a pane of a server that replaced the listed one after the listing", () => {
    const restarted = state("%0", { tmuxServer: "/tmp/tmux-1000/default,200", activity: "waiting" });
    expect(agentOutsideWindows("s1", snapshot(), placement([restarted]))?.state).toBe(restarted);
  });

  it("shows a pane of the listed server that the session's windows do not include", () => {
    const detached = state("%9", { activity: "waiting" });

    expect(agentOutsideWindows("s1", snapshot(), placement([detached]))?.state).toBe(detached);
    expect(agentOutsideWindows("s1", snapshot({ windows: [] }), placement([detached]))?.state).toBe(detached);
  });

  it("shows a pane of a server that lost its socket while the session is still attached to it", () => {
    const orphaned = state("%1", { tmuxServer: "/tmp/tmux-1000/default,99" });
    expect(agentOutsideWindows("s1", snapshot({ windows: [] }), placement([orphaned]))?.state).toBe(orphaned);
  });

  it("shows a pane of a server that was not listed", () => {
    const elsewhere = state("%1", { tmuxServer: B });
    expect(agentOutsideWindows("s1", snapshot(), placement([state("%1"), elsewhere]))?.state).toBe(elsewhere);
  });

  it("shows a state without a tmux server until a pane is confirmed", () => {
    const old = state("%1", { tmuxServer: undefined });
    expect(agentOutsideWindows("s1", snapshot(), placement([old]))).toBeUndefined();
    expect(agentOutsideWindows("s1", snapshot(), placement([old], {}))?.state).toBe(old);
    expect(agentOutsideWindows("s1", snapshot({ paneAgents: {} }), placement([old]))?.state).toBe(old);
  });

  it("shows the most urgent state when no listing is available", () => {
    const waiting = state("%2", { activity: "waiting" });
    expect(agentOutsideWindows("s1", undefined, placement([state("%1"), waiting]))?.state).toBe(waiting);
  });
});
