import type { AgentLocation } from "./agentStateKey";
import { namedAlike, sameWhenNamed } from "./identity";
import type { AgentState, PendingQuestion, ServerConn } from "./types";

export type AskedQuestion = Pick<PendingQuestion, "serverId" | "sessionId" | "origin">;
export type TrackedQuestion = AskedQuestion & Pick<PendingQuestion, "status">;
export type AgentHost = Pick<ServerConn, "agentStates"> & { readonly config: Pick<ServerConn["config"], "id"> };

export interface AttentionCounts {
  readonly requests: number;
  readonly waitingInTerminal: number;
}

function mayBeSamePlace(one: AgentLocation, other: AgentLocation): boolean {
  if (!sameWhenNamed(one.tmuxServer, other.tmuxServer) || !sameWhenNamed(one.pane, other.pane)) return false;
  return one.sessionId === other.sessionId
    || (namedAlike(one.tmuxServer, other.tmuxServer) && namedAlike(one.pane, other.pane));
}

export function askedByAgent({ sessionId, origin }: Pick<AskedQuestion, "sessionId" | "origin">, state: AgentState): boolean {
  return origin !== undefined
    && origin.agent === state.agent
    && sameWhenNamed(origin.agentSessionId, state.agentSessionId)
    && mayBeSamePlace({ sessionId, pane: origin.pane, tmuxServer: origin.tmuxServer }, state);
}

export function isUnanswered(state: AgentState): boolean {
  return state.activity === "waiting" && state.promptOutcome !== "answered";
}

export function awaitsReply(state: AgentState): boolean {
  return isUnanswered(state) && state.stale !== true;
}

export function isSameWait(one: AgentState, other: AgentState): boolean {
  return one.agent === other.agent
    && one.waitingSince === other.waitingSince
    && one.pane === other.pane
    && mayBeSamePlace(one, other);
}

export function waitBehind(question: AskedQuestion, { agentStates }: Pick<AgentHost, "agentStates">): AgentState | undefined {
  const [wait, ...others] = Object.values(agentStates).filter((state) => isUnanswered(state) && askedByAgent(question, state));
  return others.length === 0 ? wait : undefined;
}

export function agentsAskingInTerminal(host: AgentHost, questions: readonly TrackedQuestion[]): AgentState[] {
  const askedInChoux = questions
    .filter(({ serverId, status }) => serverId === host.config.id && status !== "uncertain")
    .flatMap((question) => waitBehind(question, host) ?? []);
  return Object.values(host.agentStates).filter((state) => (
    isUnanswered(state) && (state.promptOutcome === "left-to-terminal" || !askedInChoux.some((wait) => isSameWait(wait, state)))
  ));
}

export function attentionCounts(sessionId: string, host: AgentHost, questions: readonly PendingQuestion[]): AttentionCounts {
  return {
    requests: questions.filter((question) => (
      question.status === "pending" && question.serverId === host.config.id && question.sessionId === sessionId
    )).length,
    waitingInTerminal: agentsAskingInTerminal(host, questions).filter((state) => state.sessionId === sessionId).length,
  };
}
