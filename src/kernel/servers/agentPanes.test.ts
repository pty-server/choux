import { describe, expect, it } from "vitest";
import type { AgentPlacement } from "../../registry/agentPlacement";
import { agentStateKey } from "../../registry/agentStateKey";
import type { AgentState, TmuxPaneListing, TmuxView } from "../../registry/types";
import { applyAgentReport, forgetPanesOutsideTmux, reconcileWithListing, releaseExitedSession } from "./agentPanes";

const A = "/tmp/tmux-1000/default,100";
const B = "/tmp/tmux-1000/work,200";
const CLAUDE = ["claude-code", "claude"];

function state(sessionId: string, overrides: Partial<AgentState> = {}): AgentState {
  return { agent: "claude-code", activity: "waiting", sessionId, pane: "%1", subagents: 0, updatedAt: 10, ...overrides };
}

function view(tmuxServer: string, panes: string[] = ["%1"], agents: TmuxView["agents"] = { "%1": CLAUDE }): TmuxView {
  return { tmuxServer, panes, agents };
}

function placement(states: AgentState[], tmuxViews: AgentPlacement["tmuxViews"] = {}): AgentPlacement {
  return { agentStates: Object.fromEntries(states.map((each) => [agentStateKey(each), each])), tmuxViews };
}

function listing(overrides: Partial<TmuxPaneListing> = {}): TmuxPaneListing {
  return { sessionId: "s1", tmuxServer: A, panes: ["%1"], attachedPanes: ["%1"], agents: { "%1": CLAUDE }, ...overrides };
}

function states(result: Pick<AgentPlacement, "agentStates">): AgentState[] {
  return Object.values(result.agentStates);
}

describe("applyAgentReport", () => {
  const report = { agent: "claude-code", event: "Stop", at: 20, pane: "%1" };

  it("moves a pane to the session that reports it now, in place", () => {
    const before = placement([state("s1", { tmuxServer: A }), state("s1", { tmuxServer: A, pane: "%2" })]);
    const { previous, agentStates } = applyAgentReport(before, "s2", { ...report, tmuxServer: A });

    expect(previous?.sessionId).toBe("s1");
    expect(states({ agentStates })).toMatchObject([{ sessionId: "s2", pane: "%1", activity: "idle" }, { sessionId: "s1", pane: "%2" }]);
  });

  it("ignores a late report from the pane's former session", () => {
    const before = placement([state("s2", { tmuxServer: A, updatedAt: 30 })]);
    expect(applyAgentReport(before, "s1", { ...report, tmuxServer: A }).agentStates).toBe(before.agentStates);
  });

  it("replaces the state an older hook left for the same pane", () => {
    const { agentStates } = applyAgentReport(placement([state("s1")]), "s1", { ...report, tmuxServer: A });
    expect(states({ agentStates })).toMatchObject([{ tmuxServer: A, activity: "idle" }]);
  });

  it("ends the state an older hook left for the same pane", () => {
    expect(applyAgentReport(placement([state("s1")]), "s1", { ...report, event: "SessionEnd", tmuxServer: A }).agentStates).toEqual({});
  });

  it("leaves an older hook's state alone when the session shows another server", () => {
    const { agentStates } = applyAgentReport(placement([state("s1")], { s1: view(B) }), "s1", { ...report, tmuxServer: A });
    expect(states({ agentStates })).toMatchObject([{ activity: "waiting" }, { tmuxServer: A, activity: "idle" }]);
  });

  it("follows an older hook's pane to another session of the same server", () => {
    const before = placement([state("s1")], { s1: view(A), s2: view(A) });
    expect(states(applyAgentReport(before, "s2", report))).toMatchObject([{ sessionId: "s2", activity: "idle" }]);
  });

  it("keeps an older hook's panes apart when the servers are not known to be one", () => {
    const before = placement([state("s1")], { s2: view(A) });
    expect(states(applyAgentReport(before, "s2", report))).toHaveLength(2);
  });
});

describe("reconcileWithListing", () => {
  it("drops a missing or agentless pane of the listed server only", () => {
    const kept = [state("s1", { tmuxServer: A }), state("s2", { tmuxServer: B, pane: "%8" }), state("s1", { pane: undefined })];
    const gone = [state("s1", { tmuxServer: A, pane: "%2" }), state("s2", { tmuxServer: A, pane: "%9" })];
    const result = reconcileWithListing(placement([...gone, ...kept]), listing({ panes: ["%1", "%2"] }));

    expect(states(result)).toEqual(kept);
  });

  it("keeps a state that was reported after the listing began", () => {
    const pane = state("s1", { tmuxServer: A, updatedAt: 10 });
    const before = placement([pane]);
    const empty = { panes: ["%2"], agents: {} };

    expect(states(reconcileWithListing(before, listing({ ...empty, reportTimes: {} })))).toEqual([pane]);
    expect(states(reconcileWithListing(before, listing({ ...empty, reportTimes: { [agentStateKey(pane)]: 9 } })))).toEqual([pane]);
    expect(states(reconcileWithListing(before, listing({ ...empty, reportTimes: { [agentStateKey(pane)]: 10 } })))).toEqual([]);
  });

  it("does not take a restarted server on the same socket for the listed one", () => {
    const former = placement([state("s1", { tmuxServer: "/tmp/tmux-1000/default,99", pane: "%9" })]);
    expect(reconcileWithListing(former, listing()).agentStates).toBe(former.agentStates);
  });

  it("falls back to pane presence when the processes are unknown", () => {
    const before = placement([state("s1", { tmuxServer: A }), state("s1", { tmuxServer: A, pane: "%9" })]);
    expect(states(reconcileWithListing(before, listing({ agents: undefined })))).toMatchObject([{ pane: "%1" }]);
  });

  it("drops an unidentified state once the agent it named is seen to leave the listed server", () => {
    const seen = reconcileWithListing(placement([state("s1")]), listing());
    expect(states(seen)).toHaveLength(1);

    expect(states(reconcileWithListing(seen, listing({ agents: {} })))).toEqual([]);
    expect(states(reconcileWithListing(seen, listing({ agents: { "%1": ["codex"] } })))).toEqual([]);
    expect(states(reconcileWithListing(seen, listing({ panes: ["%2"], attachedPanes: ["%2"], agents: undefined })))).toEqual([]);
  });

  it("drops an identified state once its own agent is seen to give way to another in the pane", () => {
    const wrapped = placement([state("s1", { tmuxServer: A })]);
    const replaced = listing({ agents: { "%1": ["codex"] } });

    expect(states(reconcileWithListing(wrapped, replaced))).toHaveLength(1);
    expect(states(reconcileWithListing(reconcileWithListing(wrapped, listing()), replaced))).toEqual([]);
  });

  it("still judges a state at the next listing after it changed during one", () => {
    const seen = reconcileWithListing(placement([state("s1")]), listing());
    const during = reconcileWithListing(seen, listing({ agents: {}, reportTimes: {} }));
    expect(states(during)).toHaveLength(1);
    expect(states(reconcileWithListing(during, listing({ agents: {} })))).toEqual([]);
  });

  it("remembers the agents it saw while the processes are unknown", () => {
    const seen = reconcileWithListing(placement([state("s1")]), listing());
    const unknown = reconcileWithListing(seen, listing({ agents: undefined }));
    expect(states(unknown)).toHaveLength(1);
    expect(states(reconcileWithListing(unknown, listing({ agents: {} })))).toEqual([]);
  });

  it.each([
    ["was never seen there", {}, []],
    ["belongs to a session on another server", { s1: view(B) }, []],
    ["belongs to a session with no known server", {}, []],
    ["was seen running another agent", { s1: view(A, ["%1"], { "%1": ["codex"] }) }, []],
    ["belongs to a session that also uses another server", { s1: view(A) }, [state("s1", { pane: "%5", tmuxServer: B })]],
  ])("keeps an unidentified state that %s", (_, views, others) => {
    const before = placement([state("s1"), ...others], views);
    const result = reconcileWithListing(before, listing({ sessionId: "s3", panes: ["%7"], attachedPanes: ["%7"], agents: {} }));
    expect(result.agentStates).toBe(before.agentStates);
  });

  it("records what a session shows and forgets it when the session leaves the server", () => {
    const attached = reconcileWithListing(placement([], { s2: view(B) }), listing());
    expect(attached.tmuxViews).toEqual({ s1: view(A), s2: view(B) });
    expect(reconcileWithListing(attached, listing({ attachedPanes: undefined })).tmuxViews).toEqual({ s2: view(B) });
  });
});

describe("forgetPanesOutsideTmux", () => {
  const inTmux = (sessionId: string) => sessionId === "s2";

  it("keeps the server of a session that left tmux, so that its panes are recognized in another session", () => {
    const left = forgetPanesOutsideTmux(placement([state("s1")], { s1: view(A), s2: view(A) }), inTmux);
    expect(left).toEqual({ s1: view(A, []), s2: view(A) });

    const report = { agent: "claude-code", event: "Stop", at: 20, pane: "%1" };
    expect(states(applyAgentReport({ ...placement([state("s1")]), tmuxViews: left }, "s2", report))).toMatchObject([{ sessionId: "s2" }]);
  });

  it("drops the view of a session that left tmux and has no state", () => {
    expect(forgetPanesOutsideTmux(placement([], { s1: view(A), s2: view(A) }), inTmux)).toEqual({ s2: view(A) });
  });

  it("changes nothing while every session is in tmux", () => {
    const before = placement([], { s2: view(A) });
    expect(forgetPanesOutsideTmux(before, inTmux)).toBe(before.tmuxViews);
  });
});

describe("releaseExitedSession", () => {
  const showingTmux = () => true;

  it("drops everything of a session whose panes nobody else shows", () => {
    const other = state("s2", { tmuxServer: B });
    const before = placement([state("s1", { tmuxServer: A }), state("s1", { pane: "%2" }), state("s1", { pane: undefined }), other], { s1: view(A), s2: view(B) });
    expect(releaseExitedSession(before, "s1", showingTmux)).toEqual(placement([other], { s2: view(B) }));
  });

  it("hands a shown pane over, whether or not the hook named its server", () => {
    const before = placement([state("s1", { tmuxServer: A }), state("s1", { pane: "%2" })], { s1: view(A), s2: view(A, ["%1", "%2"]) });
    expect(states(releaseExitedSession(before, "s1", showingTmux))).toMatchObject([
      { sessionId: "s2", tmuxServer: A, pane: "%1", activity: "waiting" },
      { sessionId: "s2", pane: "%2", activity: "waiting" },
    ]);
  });

  it("does not hand a pane to a session that left tmux, another server or a session that shows other panes", () => {
    const pane = state("s1", { tmuxServer: A });
    expect(states(releaseExitedSession(placement([pane], { s2: view(A) }), "s1", () => false))).toEqual([]);
    expect(states(releaseExitedSession(placement([pane], { s2: view(B) }), "s1", showingTmux))).toEqual([]);
    expect(states(releaseExitedSession(placement([pane], { s2: view(A, ["%2"]) }), "s1", showingTmux))).toEqual([]);
  });

  it.each([5, 15])("keeps the newer of two unidentified states of one pane when the heir's is from %i", (updatedAt) => {
    const before = placement([state("s1"), state("s2", { updatedAt, activity: "idle" })], { s1: view(A), s2: view(A) });
    expect(states(releaseExitedSession(before, "s1", showingTmux))).toMatchObject([
      { sessionId: "s2", updatedAt: Math.max(10, updatedAt), activity: updatedAt > 10 ? "idle" : "waiting" },
    ]);
  });
});
