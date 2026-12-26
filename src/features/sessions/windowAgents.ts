import { identifiedPaneState, isUnchangedSince, sharesTmuxSocket, tmuxServerOf, unidentifiedPaneState, type AgentPlacement } from "../../registry/agentPlacement";
import type { AgentState } from "../../registry/types";
import { agentLabels, reportedAgentId, reportedAgentLabel, type AgentId } from "./agentDetect";
import type { TmuxPane } from "./tmuxParse";
import type { TmuxListingSnapshot } from "./tmuxWindows";

export interface ShownAgent {
  readonly agent: string;
  readonly state?: AgentState;
}

function urgency(state: AgentState | undefined): number {
  if (state === undefined) return 0;
  const activity = state.activity === "waiting" ? 3 : state.activity === "idle" ? 1 : 2;
  return state.stale === true ? activity : activity + 3;
}

function mostUrgent(agents: readonly ShownAgent[]): ShownAgent | undefined {
  return agents.reduce<ShownAgent | undefined>((leading, agent) => (
    leading === undefined || urgency(agent.state) > urgency(leading.state) ? agent : leading
  ), undefined);
}

function withLabel(state: AgentState): ShownAgent {
  return { agent: reportedAgentLabel(state.agent), state };
}

function runningIn(pane: string, { paneAgents }: TmuxListingSnapshot): readonly AgentId[] {
  return Object.hasOwn(paneAgents, pane) ? paneAgents[pane] : [];
}

function isConfirmedBy(running: readonly AgentId[], state: AgentState): boolean {
  const reported = reportedAgentId(state.agent);
  return reported !== undefined && running.includes(reported);
}

function isContradictedBy(running: readonly AgentId[], state: AgentState): boolean {
  return running.length > 0 && reportedAgentId(state.agent) !== undefined && !isConfirmedBy(running, state);
}

function paneState(pane: string, snapshot: TmuxListingSnapshot, tmuxServer: string, placement: AgentPlacement): AgentState | undefined {
  const running = runningIn(pane, snapshot);
  const identified = identifiedPaneState(tmuxServer, pane, placement);
  const unidentified = unidentifiedPaneState(tmuxServer, pane, placement);
  const credible = [
    ...(identified === undefined || (isUnchangedSince(snapshot.reportTimes, identified) && isContradictedBy(running, identified)) ? [] : [identified]),
    ...(unidentified !== undefined && isConfirmedBy(running, unidentified) ? [unidentified] : []),
  ];
  return credible.sort((one, other) => other.updatedAt - one.updatedAt)[0];
}

function shownInPane({ id }: TmuxPane, snapshot: TmuxListingSnapshot, placement: AgentPlacement): ShownAgent[] {
  const running = runningIn(id, snapshot);
  const state = snapshot.tmuxServer === undefined ? undefined : paneState(id, snapshot, snapshot.tmuxServer, placement);
  if (state !== undefined) return [withLabel(state)];
  return running.length === 0 ? [] : [{ agent: agentLabels[running[0]] }];
}

export function agentInWindow(windowId: string, snapshot: TmuxListingSnapshot, placement: AgentPlacement): ShownAgent | undefined {
  return mostUrgent(snapshot.panes
    .filter((pane) => pane.windowId === windowId)
    .flatMap((pane) => shownInPane(pane, snapshot, placement)));
}

function isInWindows(pane: string, { panes, windows }: TmuxListingSnapshot): boolean {
  const windowId = panes.find(({ id }) => id === pane)?.windowId;
  return windows.some(({ id }) => id === windowId);
}

function isAccountedForByWindows(state: AgentState, snapshot: TmuxListingSnapshot | undefined, placement: AgentPlacement): boolean {
  const listed = snapshot?.tmuxServer;
  if (!state.pane || snapshot === undefined || listed === undefined) return false;
  const isOnReplacedServer = state.tmuxServer !== undefined && state.tmuxServer !== listed && sharesTmuxSocket(state.tmuxServer, listed);
  if (isOnReplacedServer) return snapshot.windows.length > 0 && isUnchangedSince(snapshot.reportTimes, state);
  return tmuxServerOf(state, placement) === listed
    && isInWindows(state.pane, snapshot)
    && paneState(state.pane, snapshot, listed, placement)?.agent === state.agent;
}

export function agentOutsideWindows(
  sessionId: string,
  snapshot: TmuxListingSnapshot | undefined,
  placement: AgentPlacement,
): ShownAgent | undefined {
  return mostUrgent(Object.values(placement.agentStates)
    .filter((state) => state.sessionId === sessionId && !isAccountedForByWindows(state, snapshot, placement))
    .map(withLabel));
}
