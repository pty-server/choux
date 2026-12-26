import { describe, expect, it } from "vitest";
import type { QuestionOrigin } from "../../registry/types";
import type { AgentStateData } from "./agentState";
import { createSettledRequests, SETTLED_REQUEST_LIMIT, withdrawsQuestion, type AgentReport } from "./questionSettlement";
import type { AskedQuestion } from "../../registry/agentWaits";

function asked(origin: Partial<QuestionOrigin> = {}, place: Partial<AskedQuestion> = {}): AskedQuestion {
  return { serverId: "server-1", sessionId: "session-1", origin: { agent: "opencode", agentSessionId: "run-1", ...origin }, ...place };
}

function report(event: string, data: Partial<AgentStateData> = {}, place: Partial<AgentReport> = {}): AgentReport {
  return { serverId: "server-1", sessionId: "session-1", data: { agent: "opencode", agentSessionId: "run-1", event, at: 100, ...data }, ...place };
}

const approved = { permissionDecision: "approved" } as const;
const denied = { permissionDecision: "denied" } as const;

const ELSEWHERE: [string, AskedQuestion][] = [
  ["another server", asked({ toolUseId: "call-1", permissionId: "per-1", turnId: "turn-1", at: 50 }, { serverId: "server-2" })],
  ["another Ptys session", asked({ toolUseId: "call-1", permissionId: "per-1", turnId: "turn-1", at: 50 }, { sessionId: "session-2" })],
  ["another agent", asked({ agent: "codex", toolUseId: "call-1", permissionId: "per-1", turnId: "turn-1", at: 50 })],
  ["another run", asked({ agentSessionId: "run-2", toolUseId: "call-1", permissionId: "per-1", turnId: "turn-1", at: 50 })],
  ["an unnamed run", asked({ agentSessionId: undefined, toolUseId: "call-1", permissionId: "per-1", turnId: "turn-1", at: 50 })],
  ["no origin", asked({}, { origin: undefined })],
];

describe("withdrawsQuestion scope", () => {
  it.each(ELSEWHERE)("leaves the same IDs on %s alone", (_place, question) => {
    expect(withdrawsQuestion(report("PostToolUse", { toolUseId: "call-1" }), question)).toBe(false);
    expect(withdrawsQuestion(report("PermissionDenied", { permissionId: "per-1", ...denied }), question)).toBe(false);
    expect(withdrawsQuestion(report("Stop", { turnId: "turn-1" }), question)).toBe(false);
    expect(withdrawsQuestion(report("SessionEnd"), question)).toBe(false);
  });

  it("does not take two unnamed runs for the same one", () => {
    const unnamed = { agentSessionId: undefined };

    expect(withdrawsQuestion(report("PostToolUse", { ...unnamed, toolUseId: "call-1" }), asked({ ...unnamed, toolUseId: "call-1" }))).toBe(false);
  });
});

describe("withdrawsQuestion exact settlement", () => {
  it.each(["PostToolUse", "PostToolUseFailure", "PermissionDenied"])("settles the tool call named by %s and no other", (event) => {
    expect(withdrawsQuestion(report(event, { toolUseId: "call-1" }), asked({ toolUseId: "call-1" }))).toBe(true);
    expect(withdrawsQuestion(report(event, { toolUseId: "call-1" }), asked({ toolUseId: "call-1", permissionId: "per-1" }))).toBe(true);
    expect(withdrawsQuestion(report(event, { toolUseId: "call-1" }), asked({ toolUseId: "call-2" }))).toBe(false);
    expect(withdrawsQuestion(report(event), asked())).toBe(false);
  });

  it.each(["PreToolUse", "PermissionRequest", "Notification", "UserPromptSubmit", "SubagentStart", "PreCompact", "PostCompact", "SomethingNew"])("takes a generic %s for no settlement", (event) => {
    expect(withdrawsQuestion(report(event, { toolUseId: "call-1", permissionId: "per-1" }), asked({ toolUseId: "call-1", permissionId: "per-1", at: 50 }))).toBe(false);
  });

  it.each([["PreToolUse", approved], ["PostToolUse", approved], ["PermissionDenied", denied], ["SomethingNew", denied]])("settles only the permission a decision on %s names", (event, decision) => {
    const reply = report(event, { ...decision, permissionId: "per-1", toolUseId: "call-1" });

    expect(withdrawsQuestion(reply, asked({ permissionId: "per-1", toolUseId: "call-1" }))).toBe(true);
    expect(withdrawsQuestion(reply, asked({ permissionId: "per-1" }))).toBe(true);
    expect(withdrawsQuestion(reply, asked({ permissionId: "per-2", toolUseId: "call-1" }))).toBe(false);
    expect(withdrawsQuestion(reply, asked({ toolUseId: "call-1" }))).toBe(false);
  });

  it("treats two different permission IDs as no match even for one tool call", () => {
    const finished = report("PostToolUse", { permissionId: "per-1", toolUseId: "call-1" });

    expect(withdrawsQuestion(finished, asked({ permissionId: "per-2", toolUseId: "call-1" }))).toBe(false);
    expect(withdrawsQuestion(finished, asked({ toolUseId: "call-1" }))).toBe(true);
  });

  it("applies a decision that names only the tool call, unless an approval leaves open which permission it means", () => {
    const approval = report("PreToolUse", { ...approved, toolUseId: "call-1" });
    const denial = report("PermissionDenied", { ...denied, toolUseId: "call-1" });

    expect(withdrawsQuestion(approval, asked({ toolUseId: "call-1" }))).toBe(true);
    expect(withdrawsQuestion(approval, asked({ toolUseId: "call-1", permissionId: "per-1" }))).toBe(false);
    expect(withdrawsQuestion(denial, asked({ toolUseId: "call-1", permissionId: "per-1" }))).toBe(true);
  });

  it("does not let a finished call settle a later question that reuses its call ID", () => {
    const finished = report("PostToolUse", { toolUseId: "call-1" });

    expect(withdrawsQuestion(finished, asked({ toolUseId: "call-1", at: 101 }))).toBe(false);
    expect(withdrawsQuestion(finished, asked({ toolUseId: "call-1", at: 100 }))).toBe(true);
    expect(withdrawsQuestion(finished, asked({ toolUseId: "call-1", at: 99 }))).toBe(true);
  });
});

describe("withdrawsQuestion run boundaries", () => {
  it.each<[string, Partial<QuestionOrigin>, Partial<AgentStateData>, boolean]>([
    ["a strictly later Stop without turns", { at: 99 }, {}, true],
    ["a tied Stop without turns", { at: 100 }, {}, false],
    ["an earlier Stop without turns", { at: 101 }, {}, false],
    ["a question without a timestamp or turn", {}, {}, false],
    ["a question without a timestamp when only the Stop names a turn", {}, { turnId: "turn-1" }, false],
    ["a later Stop when only the question names a turn", { turnId: "turn-1", at: 99 }, {}, true],
    ["a later Stop when only the Stop names a turn", { at: 99 }, { turnId: "turn-1" }, true],
    ["a tied Stop when only one side names a turn", { turnId: "turn-1", at: 100 }, {}, false],
    ["the same turn without a timestamp", { turnId: "turn-1" }, { turnId: "turn-1" }, true],
    ["the same turn at the same moment", { turnId: "turn-1", at: 100 }, { turnId: "turn-1" }, true],
    ["the same turn that went on after an earlier Stop", { turnId: "turn-1", at: 101 }, { turnId: "turn-1" }, false],
    ["a delayed Stop of an earlier turn", { turnId: "turn-2", at: 101 }, { turnId: "turn-1" }, false],
    ["another turn's Stop with a later timestamp", { turnId: "turn-2", at: 1 }, { turnId: "turn-1" }, false],
    ["another turn's Stop when the question has no timestamp", { turnId: "turn-2" }, { turnId: "turn-1" }, false],
  ])("decides on %s", (_case, origin, data, withdrawn) => {
    expect(withdrawsQuestion(report("Stop", data), asked(origin))).toBe(withdrawn);
  });

  it("keeps a subagent's question through the main Stop, even in the same turn", () => {
    const question = asked({ subagentId: "sub-1", turnId: "turn-1", at: 50 });

    expect(withdrawsQuestion(report("Stop", { turnId: "turn-1" }), question)).toBe(false);
    expect(withdrawsQuestion(report("Stop"), question)).toBe(false);
  });

  it("ends a subagent's questions with that subagent, under the same turn and time rule", () => {
    const stop = report("SubagentStop", { subagentId: "sub-1", turnId: "turn-1" });

    expect(withdrawsQuestion(stop, asked({ subagentId: "sub-1", turnId: "turn-1" }))).toBe(true);
    expect(withdrawsQuestion(stop, asked({ subagentId: "sub-1", at: 99 }))).toBe(true);
    expect(withdrawsQuestion(stop, asked({ subagentId: "sub-1", at: 100 }))).toBe(false);
    expect(withdrawsQuestion(stop, asked({ subagentId: "sub-1", turnId: "turn-2", at: 1 }))).toBe(false);
    expect(withdrawsQuestion(stop, asked({ subagentId: "sub-2", turnId: "turn-1", at: 1 }))).toBe(false);
    expect(withdrawsQuestion(stop, asked({ turnId: "turn-1", at: 1 }))).toBe(false);
  });

  it("does not take a subagent it cannot identify for the main agent", () => {
    const unidentified = { fromUnidentifiedSubagent: true } as const;
    const inTurn = { turnId: "turn-1", at: 50 };

    expect(withdrawsQuestion(report("Stop", { turnId: "turn-1" }), asked({ ...inTurn, ...unidentified }))).toBe(false);
    expect(withdrawsQuestion(report("Stop", { turnId: "turn-1", ...unidentified }), asked(inTurn))).toBe(false);
    expect(withdrawsQuestion(report("SubagentStop", { turnId: "turn-1", ...unidentified }), asked({ ...inTurn, ...unidentified }))).toBe(false);
    expect(withdrawsQuestion(report("SessionEnd"), asked({ ...inTurn, ...unidentified }))).toBe(true);
  });

  it("ends no subagent's question on a Stop, even one that names the subagent", () => {
    const stop = report("Stop", { subagentId: "sub-1", turnId: "turn-1" });

    expect(withdrawsQuestion(stop, asked({ subagentId: "sub-1", turnId: "turn-1", at: 1 }))).toBe(false);
    expect(withdrawsQuestion(stop, asked({ turnId: "turn-1", at: 1 }))).toBe(false);
  });

  it("ends nothing on a SubagentStop that names no subagent", () => {
    expect(withdrawsQuestion(report("SubagentStop", { turnId: "turn-1" }), asked({ turnId: "turn-1", at: 1 }))).toBe(false);
  });

  it("covers every turn and subagent of the run on SessionEnd", () => {
    const end = report("SessionEnd", { turnId: "turn-9" });

    expect(withdrawsQuestion(end, asked({ turnId: "turn-1", at: 99 }))).toBe(true);
    expect(withdrawsQuestion(end, asked({ subagentId: "sub-1", turnId: "turn-1", at: 99 }))).toBe(true);
    expect(withdrawsQuestion(end, asked({ turnId: "turn-9" }))).toBe(true);
  });

  it.each<[string, Partial<QuestionOrigin>]>([
    ["asked after it, in a resumed run", { at: 101 }],
    ["asked after it in the same turn", { turnId: "turn-9", at: 101 }],
    ["asked at the same moment", { at: 100 }],
    ["without a timestamp", {}],
    ["of another turn without a timestamp", { turnId: "turn-1" }],
  ])("keeps a question %s through a SessionEnd", (_case, origin) => {
    expect(withdrawsQuestion(report("SessionEnd", { turnId: "turn-9" }), asked(origin))).toBe(false);
  });

  it("takes no SessionStart for a boundary, because it also follows a compaction and a second resume", () => {
    expect(withdrawsQuestion(report("SessionStart", { turnId: "turn-1" }), asked({ turnId: "turn-1", at: 1 }))).toBe(false);
    expect(withdrawsQuestion(report("SessionStart"), asked({ at: 1 }))).toBe(false);
  });

  it.each(["Stop", "SessionEnd"])("does not take a %s from another pane for this question's process", (event) => {
    const here = { pane: "%1", tmuxServer: "/tmp/a,1" };

    expect(withdrawsQuestion(report(event, { ...here, pane: "%2" }), asked({ ...here, at: 1 }))).toBe(false);
    expect(withdrawsQuestion(report(event, { ...here, tmuxServer: "/tmp/b,2" }), asked({ ...here, at: 1 }))).toBe(false);
    expect(withdrawsQuestion(report(event, here), asked({ ...here, at: 1 }))).toBe(true);
    expect(withdrawsQuestion(report(event), asked({ ...here, at: 1 }))).toBe(true);
  });
});

describe("settled requests record", () => {
  function recordOf(...reports: AgentReport[]) {
    const record = createSettledRequests();
    for (const entry of reports) record.remember(entry);
    return record;
  }

  it.each([["an approved", "PreToolUse", approved], ["a denied", "PermissionDenied", denied]])("covers %s permission whose question arrives afterwards", (_case, event, decision) => {
    const record = recordOf(report(event, { ...decision, permissionId: "per-1", toolUseId: "call-1" }));

    expect(record.covers(asked({ permissionId: "per-1", toolUseId: "call-1", at: 50 }))).toBe(true);
    expect(record.covers(asked({ permissionId: "per-1" }))).toBe(true);
  });

  it("does not let one permission's reply cover a later permission for the same tool call", () => {
    const record = recordOf(
      report("PreToolUse", { ...approved, permissionId: "per-1", toolUseId: "call-1" }),
      report("PostToolUse", { permissionId: "per-1", toolUseId: "call-1" }),
    );

    expect(record.covers(asked({ permissionId: "per-2", toolUseId: "call-1", at: 50 }))).toBe(false);
    expect(record.covers(asked({ toolUseId: "call-1", at: 50 }))).toBe(false);
  });

  it.each([
    ["an approval that names only the tool call", "PreToolUse", approved],
    ["a denial that names only the tool call", "PermissionDenied", denied],
    ["an auto-mode denial", "PermissionDenied", {}],
    ["the report older OpenCode hooks send when a subagent is approved", "PostToolUse", { tool: "Task" }],
    ["a tool that merely starts", "PreToolUse", {}],
  ])("remembers nothing from %s", (_case, event, data) => {
    const record = recordOf(report(event, { toolUseId: "call-1", ...data }));

    expect(record.covers(asked({ toolUseId: "call-1", at: 50 }))).toBe(false);
  });

  it.each(["PostToolUse", "PostToolUseFailure"])("covers a finished tool call only for a question provably asked before %s", (event) => {
    const record = recordOf(report(event, { toolUseId: "call-1" }));

    expect(record.covers(asked({ toolUseId: "call-1", at: 50 }))).toBe(true);
    expect(record.covers(asked({ toolUseId: "call-1", permissionId: "per-1", at: 50 }))).toBe(true);
    expect(record.covers(asked({ toolUseId: "call-1", at: 101 }))).toBe(false);
    expect(record.covers(asked({ toolUseId: "call-1" }))).toBe(false);
  });

  it("does not remember run boundaries", () => {
    const record = recordOf(report("Stop", { turnId: "turn-1" }), report("SessionEnd", { turnId: "turn-1" }));

    expect(record.covers(asked({ turnId: "turn-1", at: 50 }))).toBe(false);
  });

  it.each(ELSEWHERE)("does not cover the same IDs on %s", (_place, question) => {
    const record = recordOf(
      report("PermissionDenied", { ...denied, permissionId: "per-1" }),
      report("PostToolUse", { toolUseId: "call-1" }),
    );

    expect(record.covers(question)).toBe(false);
  });

  it("forgets the oldest settlement beyond its limit", () => {
    const record = createSettledRequests();
    for (let index = 0; index <= SETTLED_REQUEST_LIMIT; index += 1) {
      record.remember(report("PermissionDenied", { ...denied, permissionId: `per-${index}` }));
    }

    expect(record.covers(asked({ permissionId: "per-0" }))).toBe(false);
    expect(record.covers(asked({ permissionId: "per-1" }))).toBe(true);
    expect(record.covers(asked({ permissionId: `per-${SETTLED_REQUEST_LIMIT}` }))).toBe(true);
  });

  it("does not let finished tool calls push permission replies out", () => {
    const record = recordOf(report("PermissionDenied", { ...denied, permissionId: "per-1" }));
    for (let index = 0; index <= SETTLED_REQUEST_LIMIT; index += 1) record.remember(report("PostToolUse", { toolUseId: `call-${index}` }));

    expect(record.covers(asked({ permissionId: "per-1" }))).toBe(true);
    expect(record.covers(asked({ toolUseId: "call-0", at: 50 }))).toBe(false);
  });

  it("forgets a session and a server without touching the others", () => {
    const settled = { ...denied, permissionId: "per-1" };
    const record = recordOf(
      report("PermissionDenied", settled),
      report("PermissionDenied", settled, { sessionId: "session-2" }),
      report("PermissionDenied", settled, { serverId: "server-2" }),
    );
    const origin = { permissionId: "per-1" };
    const questions = [asked(origin), asked(origin, { sessionId: "session-2" }), asked(origin, { serverId: "server-2" })];
    const covered = () => questions.map((question) => record.covers(question));

    record.dropSession("server-1", "session-1");
    expect(covered()).toEqual([false, true, true]);
    record.dropServer("server-1");
    expect(covered()).toEqual([false, false, true]);
  });
});
