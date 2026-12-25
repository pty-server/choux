import type { PendingQuestion, QuestionOrigin } from "../../registry/types";
import type { AgentStateData } from "./agentState";

export const SETTLED_REQUEST_LIMIT = 200;

export interface AgentReport {
  readonly serverId: string;
  readonly sessionId: string;
  readonly data: AgentStateData;
}

export type AskedQuestion = Pick<PendingQuestion, "serverId" | "sessionId" | "origin">;

type ToolCallOutcome = "finished" | "denied" | "resumed";

interface Settlement {
  readonly at: number;
  readonly permissionId?: string;
  readonly toolUseId?: string;
  readonly outcome: ToolCallOutcome;
}

interface SettledRequest {
  readonly report: AgentReport;
  readonly settlement: Settlement;
}

export interface SettledRequests {
  remember(report: AgentReport): void;
  covers(question: AskedQuestion): boolean;
  dropSession(serverId: string, sessionId: string): void;
  dropServer(serverId: string): void;
}

const SETTLING_EVENTS = new Set(["PostToolUse", "PostToolUseFailure", "PermissionDenied"]);
const SUBAGENT_TOOL = "Task";

function bothNamed(one: string | undefined, other: string | undefined): boolean {
  return one !== undefined && other !== undefined;
}

function sameWhenNamed(one: string | undefined, other: string | undefined): boolean {
  return !bothNamed(one, other) || one === other;
}

function askedByReportedRun({ serverId, sessionId, data }: AgentReport, question: AskedQuestion): boolean {
  return question.serverId === serverId
    && question.sessionId === sessionId
    && question.origin?.agent === data.agent
    && data.agentSessionId !== undefined
    && question.origin.agentSessionId === data.agentSessionId;
}

function toolCallOutcome({ event, tool, permissionDecision }: AgentStateData): ToolCallOutcome {
  if (event === "PermissionDenied" || permissionDecision === "denied") return "denied";
  const approvalOnly = permissionDecision === "approved" || tool === SUBAGENT_TOOL;
  return approvalOnly ? "resumed" : "finished";
}

function settlementIn(data: AgentStateData): Settlement | undefined {
  const { at, event, permissionId, toolUseId, permissionDecision } = data;
  if (permissionDecision === undefined && !SETTLING_EVENTS.has(event)) return undefined;
  const decidesOnePermission = permissionDecision !== undefined && permissionId !== undefined;
  return { at, permissionId, toolUseId: decidesOnePermission ? undefined : toolUseId, outcome: toolCallOutcome(data) };
}

function settles(settlement: Settlement, origin: QuestionOrigin): boolean {
  if (bothNamed(settlement.permissionId, origin.permissionId)) return settlement.permissionId === origin.permissionId;
  if (settlement.toolUseId === undefined || settlement.toolUseId !== origin.toolUseId) return false;
  const mayMeanAnotherPermission = settlement.outcome === "resumed" && origin.permissionId !== undefined;
  const askedAfterwards = origin.at !== undefined && origin.at > settlement.at;
  return !mayMeanAnotherPermission && !askedAfterwards;
}

function provablySettledBeforeArrival(settlement: Settlement, origin: QuestionOrigin): boolean {
  return settles(settlement, origin) && (settlement.permissionId !== undefined || origin.at !== undefined);
}

function endsAskingAgent(data: AgentStateData, origin: QuestionOrigin): boolean {
  if (data.fromUnidentifiedSubagent || origin.fromUnidentifiedSubagent) return false;
  if (data.event === "Stop") return data.subagentId === undefined && origin.subagentId === undefined;
  return data.event === "SubagentStop" && data.subagentId !== undefined && data.subagentId === origin.subagentId;
}

function endsRunAfterAsking(data: AgentStateData, origin: QuestionOrigin): boolean {
  const samePane = sameWhenNamed(data.pane, origin.pane) && sameWhenNamed(data.tmuxServer, origin.tmuxServer);
  if (!samePane) return false;

  const sessionEnded = data.event === "SessionEnd";
  if (!sessionEnded && !endsAskingAgent(data, origin)) return false;

  const turnsNamed = bothNamed(data.turnId, origin.turnId);
  if (turnsNamed && data.turnId === origin.turnId) return origin.at === undefined || data.at >= origin.at;
  if (turnsNamed && !sessionEnded) return false;
  return origin.at !== undefined && data.at > origin.at;
}

export function withdrawsQuestion(report: AgentReport, question: AskedQuestion): boolean {
  if (question.origin === undefined || !askedByReportedRun(report, question)) return false;
  const settlement = settlementIn(report.data);
  return (settlement !== undefined && settles(settlement, question.origin)) || endsRunAfterAsking(report.data, question.origin);
}

export function createSettledRequests(): SettledRequests {
  let permissions: SettledRequest[] = [];
  let finishedToolCalls: SettledRequest[] = [];

  const keep = (matches: (report: AgentReport) => boolean): void => {
    permissions = permissions.filter(({ report }) => matches(report));
    finishedToolCalls = finishedToolCalls.filter(({ report }) => matches(report));
  };

  return {
    remember(report) {
      const settlement = settlementIn(report.data);
      if (settlement === undefined || report.data.agentSessionId === undefined) return;
      if (settlement.permissionId !== undefined) {
        const permissionOnly = { ...settlement, toolUseId: undefined };
        permissions = [...permissions, { report, settlement: permissionOnly }].slice(-SETTLED_REQUEST_LIMIT);
      } else if (settlement.toolUseId !== undefined && settlement.outcome === "finished") {
        finishedToolCalls = [...finishedToolCalls, { report, settlement }].slice(-SETTLED_REQUEST_LIMIT);
      }
    },
    covers(question) {
      const { origin } = question;
      if (origin === undefined) return false;
      return [...permissions, ...finishedToolCalls].some(({ report, settlement }) => (
        askedByReportedRun(report, question) && provablySettledBeforeArrival(settlement, origin)
      ));
    },
    dropSession(serverId, sessionId) {
      keep((report) => report.serverId !== serverId || report.sessionId !== sessionId);
    },
    dropServer(serverId) {
      keep((report) => report.serverId !== serverId);
    },
  };
}
