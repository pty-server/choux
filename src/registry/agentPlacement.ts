import { agentStateKey, tmuxPaneKey } from "./agentStateKey";
import type { AgentState, ReportTimes, ServerConn } from "./types";

export type AgentPlacement = Pick<ServerConn, "agentStates" | "tmuxViews">;

function socketPath(tmuxServer: string): string {
  return tmuxServer.slice(0, tmuxServer.lastIndexOf(","));
}

export function sharesTmuxSocket(one: string, other: string): boolean {
  return socketPath(one) === socketPath(other);
}

function tmuxServersUsedBy(sessionId: string, { agentStates, tmuxViews }: AgentPlacement): readonly string[] {
  const reported = Object.values(agentStates).flatMap((state) => (
    state.sessionId === sessionId && state.pane && state.tmuxServer ? [state.tmuxServer] : []
  ));
  const viewed = tmuxViews[sessionId]?.tmuxServer;
  if (viewed === undefined) return [...new Set(reported)];
  return [...new Set([viewed, ...reported.filter((tmuxServer) => !sharesTmuxSocket(tmuxServer, viewed))])];
}

export function tmuxServerOf(
  { sessionId, tmuxServer }: Pick<AgentState, "sessionId" | "tmuxServer">,
  placement: AgentPlacement,
): string | undefined {
  if (tmuxServer !== undefined) return tmuxServer;
  const candidates = tmuxServersUsedBy(sessionId, placement);
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function identifiedPaneState(tmuxServer: string, pane: string, { agentStates }: AgentPlacement): AgentState | undefined {
  return agentStates[tmuxPaneKey(tmuxServer, pane)];
}

export function unidentifiedPaneState(tmuxServer: string, pane: string, placement: AgentPlacement): AgentState | undefined {
  let latest: AgentState | undefined;
  for (const state of Object.values(placement.agentStates)) {
    if (state.tmuxServer !== undefined || state.pane !== pane) continue;
    const owner = tmuxServerOf(state, placement);
    if (owner === undefined) return undefined;
    if (owner === tmuxServer && (latest === undefined || state.updatedAt > latest.updatedAt)) latest = state;
  }
  return latest;
}

export function reportTimesOf({ agentStates }: Pick<AgentPlacement, "agentStates">): ReportTimes {
  return Object.fromEntries(Object.entries(agentStates).map(([key, state]) => [key, state.updatedAt]));
}

export function isUnchangedSince(reportTimes: ReportTimes, state: AgentState): boolean {
  return reportTimes[agentStateKey(state)] === state.updatedAt;
}
