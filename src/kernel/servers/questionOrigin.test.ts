import { describe, expect, it } from "vitest";
import { questionOrigin } from "./questionOrigin";

const complete = {
  agent: "opencode",
  agentSessionId: "ses_1",
  tool: "Bash",
  toolUseId: "call_1",
  turnId: "turn_1",
  permissionId: "per_1",
  pane: "%3",
  tmuxServer: "/tmp/tmux-1000/default,4242",
  subagentId: "sub_1",
  at: 1785510777123,
};

describe("questionOrigin", () => {
  it("keeps every field a current sender supplies", () => {
    expect(questionOrigin(complete)).toEqual(complete);
  });

  it("reads an origin from hooks that predate the identity fields", () => {
    const origin = { agent: "claude-code", agentSessionId: "run-1", tool: "Write", toolUseId: "call-1" };

    expect(questionOrigin(origin)).toEqual(origin);
  });

  it("needs only the agent", () => {
    expect(questionOrigin({ agent: "codex" })).toEqual({ agent: "codex" });
  });

  it.each([undefined, null, "codex", [], {}, { agent: "" }, { agent: 7 }])("rejects %j as an origin", (value) => {
    expect(questionOrigin(value)).toBeUndefined();
  });

  it.each(["agentSessionId", "tool", "toolUseId", "turnId", "permissionId", "pane", "tmuxServer"])("drops only a malformed %s", (field) => {
    for (const malformed of ["", 7, null, {}, ["x"]]) {
      expect(questionOrigin({ ...complete, [field]: malformed })).toEqual({ ...complete, [field]: undefined });
    }
  });

  it("remembers that a subagent asked when its ID is unusable", () => {
    for (const malformed of ["", 7, {}, ["x"]]) {
      expect(questionOrigin({ ...complete, subagentId: malformed })).toEqual({ ...complete, subagentId: undefined, fromUnidentifiedSubagent: true });
    }
    expect(questionOrigin({ ...complete, subagentId: null })).toEqual({ ...complete, subagentId: undefined });
  });

  it("drops only a malformed timestamp", () => {
    for (const malformed of ["1785510777123", null, Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(questionOrigin({ ...complete, at: malformed })).toEqual({ ...complete, at: undefined });
    }
  });

  it("does not store fields it does not know", () => {
    expect(questionOrigin({ ...complete, futureField: "x" })).toEqual(complete);
  });
});
