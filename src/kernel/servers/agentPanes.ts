import { isUnchangedSince, tmuxServerOf, unidentifiedPaneState, type AgentPlacement } from "../../registry/agentPlacement";
import { isSameWait } from "../../registry/agentWaits";
import { agentStateKey } from "../../registry/agentStateKey";
import type { AgentState, PromptOutcome, TmuxPaneListing, TmuxView } from "../../registry/types";
import { reduceAgentState, type AgentStateData } from "./agentState";

export interface AppliedReport {
  readonly previous: AgentState | undefined;
  readonly next: AgentState | undefined;
  readonly agentStates: AgentPlacement["agentStates"];
}

type PaneAgents = TmuxView["agents"];

function without<T>(record: Readonly<Record<string, T>>, removedKey: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== removedKey));
}

function earlierStateOfSamePane(placement: AgentPlacement, sessionId: string, { pane, tmuxServer: reported }: AgentStateData): AgentState | undefined {
  const tmuxServer = tmuxServerOf({ sessionId, tmuxServer: reported }, placement);
  if (!pane || tmuxServer === undefined) return undefined;
  const reportedView: TmuxView = { tmuxServer, panes: [], agents: {} };
  return unidentifiedPaneState(tmuxServer, pane, {
    agentStates: placement.agentStates,
    tmuxViews: { [sessionId]: reportedView, ...placement.tmuxViews },
  });
}

export function applyAgentReport(placement: AgentPlacement, sessionId: string, data: AgentStateData): AppliedReport {
  const { agentStates } = placement;
  const key = agentStateKey({ sessionId, tmuxServer: data.tmuxServer, pane: data.pane });
  const previous = agentStates[key] ?? earlierStateOfSamePane(placement, sessionId, data);
  const next = reduceAgentState(previous, sessionId, data);
  if (next === previous) return { previous, next, agentStates };
  const previousKey = previous === undefined ? key : agentStateKey(previous);
  const others = previousKey === key && next !== undefined ? agentStates : without(agentStates, previousKey);
  return { previous, next, agentStates: next === undefined ? others : { ...others, [key]: next } };
}

export function withPromptOutcome(
  { agentStates }: Pick<AgentPlacement, "agentStates">,
  wait: AgentState,
  promptOutcome: PromptOutcome,
): AgentPlacement["agentStates"] {
  return Object.fromEntries(Object.entries(agentStates).map(([key, state]) => {
    const isUndecided = state.activity === "waiting" && state.promptOutcome === undefined;
    return [key, isUndecided && isSameWait(wait, state) ? { ...state, promptOutcome } : state];
  }));
}

function runsIn(agents: PaneAgents, pane: string, agent: string): boolean {
  return Object.hasOwn(agents, pane) && agents[pane].includes(agent);
}

function wasSeenRunning(pane: string, agent: string, tmuxServer: string, { tmuxViews }: AgentPlacement): boolean {
  return Object.values(tmuxViews).some((view) => view.tmuxServer === tmuxServer && runsIn(view.agents, pane, agent));
}

function changedSinceListingBegan(state: AgentState, { reportTimes }: TmuxPaneListing): boolean {
  return reportTimes !== undefined && !isUnchangedSince(reportTimes, state);
}

function isGone(state: AgentState, listing: TmuxPaneListing, placement: AgentPlacement): boolean {
  const { pane, agent } = state;
  const { tmuxServer, panes, agents } = listing;
  if (!pane || tmuxServerOf(state, placement) !== tmuxServer || changedSinceListingBegan(state, listing)) return false;
  const paneIsVacant = agents === undefined ? !panes.includes(pane) : !Object.hasOwn(agents, pane);
  if (paneIsVacant && state.tmuxServer !== undefined) return true;
  const agentIsAbsent = paneIsVacant || (agents !== undefined && !runsIn(agents, pane, agent));
  return agentIsAbsent && wasSeenRunning(pane, agent, tmuxServer, placement);
}

function agentsStillToJudge(listing: TmuxPaneListing, placement: AgentPlacement): [string, string][] {
  return Object.values(placement.agentStates).flatMap((state): [string, string][] => {
    const { pane, agent } = state;
    const isUndecided = pane !== undefined
      && tmuxServerOf(state, placement) === listing.tmuxServer
      && (listing.agents === undefined || changedSinceListingBegan(state, listing))
      && wasSeenRunning(pane, agent, listing.tmuxServer, placement);
    return isUndecided ? [[pane, agent]] : [];
  });
}

function lastSeenAgents(listing: TmuxPaneListing, placement: AgentPlacement): PaneAgents {
  const seen = new Map(Object.entries(listing.agents ?? {}));
  for (const [pane, agent] of agentsStillToJudge(listing, placement)) seen.set(pane, [...seen.get(pane) ?? [], agent]);
  return Object.fromEntries(seen);
}

export function reconcileWithListing(placement: AgentPlacement, listing: TmuxPaneListing): AgentPlacement {
  const { agentStates, tmuxViews } = placement;
  const { sessionId, tmuxServer, attachedPanes } = listing;
  const kept = Object.entries(agentStates).filter(([, state]) => !isGone(state, listing, placement));
  return {
    agentStates: kept.length === Object.keys(agentStates).length ? agentStates : Object.fromEntries(kept),
    tmuxViews: attachedPanes === undefined
      ? without(tmuxViews, sessionId)
      : { ...tmuxViews, [sessionId]: { tmuxServer, panes: attachedPanes, agents: lastSeenAgents(listing, placement) } },
  };
}

export function forgetPanesOutsideTmux(
  { agentStates, tmuxViews }: AgentPlacement,
  stillShowsTmux: (sessionId: string) => boolean,
): AgentPlacement["tmuxViews"] {
  const views = Object.entries(tmuxViews);
  if (views.every(([sessionId]) => stillShowsTmux(sessionId))) return tmuxViews;
  const reporting = new Set(Object.values(agentStates).map((state) => state.sessionId));
  return Object.fromEntries(views
    .filter(([sessionId]) => stillShowsTmux(sessionId) || reporting.has(sessionId))
    .map(([sessionId, view]) => [sessionId, stillShowsTmux(sessionId) ? view : { ...view, panes: [] }]));
}

export function releaseExitedSession(
  placement: AgentPlacement,
  exitedSessionId: string,
  stillShowsTmux: (sessionId: string) => boolean,
): AgentPlacement {
  const tmuxViews = without(placement.tmuxViews, exitedSessionId);
  const agentStates: Record<string, AgentState> = {};

  function sessionShowing(pane: string, tmuxServer: string): string | undefined {
    return Object.keys(tmuxViews).find((sessionId) => (
      stillShowsTmux(sessionId) && tmuxViews[sessionId].tmuxServer === tmuxServer && tmuxViews[sessionId].panes.includes(pane)
    ));
  }

  function survivorOf(state: AgentState): AgentState | undefined {
    if (state.sessionId !== exitedSessionId) return state;
    const tmuxServer = tmuxServerOf(state, placement);
    const heir = state.pane && tmuxServer !== undefined ? sessionShowing(state.pane, tmuxServer) : undefined;
    return heir === undefined ? undefined : { ...state, sessionId: heir };
  }

  for (const state of Object.values(placement.agentStates)) {
    const survivor = survivorOf(state);
    if (survivor === undefined) continue;
    const key = agentStateKey(survivor);
    const rival = agentStates[key];
    if (rival === undefined || rival.updatedAt < survivor.updatedAt) agentStates[key] = survivor;
  }
  return { agentStates, tmuxViews };
}
