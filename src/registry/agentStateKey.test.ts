import { describe, expect, it } from "vitest";
import { agentStateKey, sessionStateKey, tmuxPaneKey, unidentifiedPaneKey, type AgentLocation } from "./agentStateKey";

describe("agentStateKey", () => {
  it("uses the session alone when there is no pane", () => {
    expect(agentStateKey({ sessionId: "s1" })).toBe(sessionStateKey("s1"));
    expect(agentStateKey({ sessionId: "s1", pane: "" })).toBe(sessionStateKey("s1"));
    expect(agentStateKey({ sessionId: "s1", tmuxServer: "/tmp/a,1" })).toBe(sessionStateKey("s1"));
  });

  it("gives one pane of one tmux server one key, whichever session reports it", () => {
    const pane = { tmuxServer: "/tmp/a,1", pane: "%1" };
    expect(agentStateKey({ sessionId: "s1", ...pane })).toBe(tmuxPaneKey("/tmp/a,1", "%1"));
    expect(agentStateKey({ sessionId: "s2", ...pane })).toBe(tmuxPaneKey("/tmp/a,1", "%1"));
  });

  it("scopes a pane without a tmux server to its session", () => {
    expect(agentStateKey({ sessionId: "s1", pane: "%1" })).toBe(unidentifiedPaneKey("s1", "%1"));
    expect(agentStateKey({ sessionId: "s2", pane: "%1" })).not.toBe(unidentifiedPaneKey("s1", "%1"));
  });

  it("never collides, whatever characters the parts hold", () => {
    const parts = ["a", "%1", "a,1", "a:%1", "a\",\"%1", "a\\", "\\\",\"", "a\n%1", "a\t%1", "a\u0000", "[\"a\"]", "session", "pane", "tmux", "ż", "\ud800", "\udc00"];
    const locations: AgentLocation[] = parts.flatMap((one) => [
      { sessionId: one },
      ...parts.flatMap((other) => [
        { sessionId: one, pane: other },
        { sessionId: "any", tmuxServer: one, pane: other },
      ]),
    ]);

    expect(new Set(locations.map(agentStateKey)).size).toBe(locations.length);
  });
});
