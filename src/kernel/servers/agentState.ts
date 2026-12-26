import type { AgentState, PermissionDecision, SourceIdentity } from "../../registry/types";
import { sourceIdentity } from "./questionOrigin";

interface ReportedAgentState {
  agent: string;
  event: string;
  at: number;
  pane?: string;
  cwd?: string;
  tool?: string;
  detail?: string;
  message?: string;
  agentSessionId?: string;
  toolUseId?: string;
}

export interface AgentStateData extends ReportedAgentState, SourceIdentity {
  permissionDecision?: PermissionDecision;
}

export const AGENT_STATE_TTL_MS = 10 * 60_000;
export const AGENT_ACTIVE_STALE_MS = 90_000;
export const AGENT_WAITING_STALE_MS = 5 * 60_000;

export function isAgentStateStale(state: AgentState, now: number): boolean {
  if (state.activity === "idle") return false;
  const limit = state.activity === "waiting" ? AGENT_WAITING_STALE_MS : AGENT_ACTIVE_STALE_MS;
  return now - state.updatedAt >= limit;
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

export function isAgentStateData(value: unknown): value is ReportedAgentState {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.agent !== "string" || record.agent.length === 0) return false;
  if (typeof record.event !== "string" || record.event.length === 0) return false;
  if (typeof record.at !== "number" || !Number.isFinite(record.at)) return false;
  return isOptionalString(record.pane)
    && isOptionalString(record.cwd)
    && isOptionalString(record.tool)
    && isOptionalString(record.detail)
    && isOptionalString(record.message)
    && isOptionalString(record.agentSessionId)
    && isOptionalString(record.toolUseId);
}

function permissionDecision(value: unknown): PermissionDecision | undefined {
  return value === "approved" || value === "denied" ? value : undefined;
}

export function parseAgentStateData(value: unknown): AgentStateData | undefined {
  if (!isAgentStateData(value)) return undefined;
  return {
    ...value,
    pane: value.pane || undefined,
    ...sourceIdentity(value),
    permissionDecision: permissionDecision((value as { permissionDecision?: unknown }).permissionDecision),
  };
}

export function reduceAgentState(
  previous: AgentState | undefined,
  sessionId: string,
  data: AgentStateData,
): AgentState | undefined {
  const outOfOrder = previous !== undefined && data.at < previous.updatedAt;
  if (outOfOrder) return previous;
  if (data.event === "SessionEnd") return undefined;

  const carried: AgentState = {
    agent: data.agent,
    activity: previous?.activity ?? "idle",
    sessionId,
    pane: data.pane,
    tmuxServer: data.tmuxServer,
    agentSessionId: previous?.activity === "waiting" ? previous.agentSessionId : data.agentSessionId,
    cwd: data.cwd ?? previous?.cwd,
    tool: previous?.tool,
    detail: previous?.detail,
    message: previous?.message,
    subagents: previous?.subagents ?? 0,
    updatedAt: data.at,
    waitingSince: previous?.waitingSince,
    promptOutcome: previous?.promptOutcome,
  };
  const fresh: AgentState = {
    ...carried,
    agentSessionId: data.agentSessionId,
    tool: undefined,
    detail: undefined,
    message: undefined,
    waitingSince: undefined,
    promptOutcome: undefined,
  };

  switch (data.event) {
    case "SessionStart":
      return { ...fresh, activity: "idle", subagents: 0 };
    case "UserPromptSubmit":
      return { ...fresh, activity: "busy" };
    case "PreToolUse":
      return {
        ...fresh,
        activity: "tool",
        tool: data.tool,
        detail: data.detail,
        subagents: data.tool === "Task" ? carried.subagents + 1 : carried.subagents,
      };
    case "PostToolUse":
    case "PostToolUseFailure":
    case "PermissionDenied":
    case "PostCompact":
      return { ...fresh, activity: "busy" };
    case "PermissionRequest":
    case "Notification": {
      const idlePromptReminder = data.event === "Notification" && carried.activity === "idle";
      if (idlePromptReminder) return carried;
      const stillWaiting = carried.activity === "waiting" && carried.promptOutcome !== "answered";
      return {
        ...carried,
        activity: "waiting",
        agentSessionId: data.event === "PermissionRequest" || !stillWaiting ? data.agentSessionId : carried.agentSessionId,
        tool: data.tool ?? carried.tool,
        detail: data.detail ?? carried.detail,
        message: data.message ?? carried.message,
        waitingSince: stillWaiting ? carried.waitingSince : data.at,
        promptOutcome: stillWaiting ? carried.promptOutcome : undefined,
      };
    }
    case "Stop":
      return { ...fresh, activity: "idle", subagents: 0 };
    case "SubagentStart":
      return { ...carried, subagents: carried.subagents + 1 };
    case "SubagentStop":
      return { ...carried, subagents: Math.max(0, carried.subagents - 1) };
    case "PreCompact":
      return { ...fresh, activity: "compacting" };
    default:
      return carried;
  }
}

export function sweepAgentStates(
  states: Readonly<Record<string, AgentState>>,
  now: number,
): Readonly<Record<string, AgentState>> | undefined {
  let changed = false;
  const kept: Record<string, AgentState> = {};
  for (const [key, state] of Object.entries(states)) {
    if (now - state.updatedAt >= AGENT_STATE_TTL_MS) {
      changed = true;
      continue;
    }
    const stale = isAgentStateStale(state, now);
    if (stale === (state.stale ?? false)) {
      kept[key] = state;
      continue;
    }
    kept[key] = { ...state, stale };
    changed = true;
  }
  return changed ? kept : undefined;
}
