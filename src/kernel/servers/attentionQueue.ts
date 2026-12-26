import { agentsAskingInTerminal, askedByAgent, awaitsReply, isSameWait, type AgentHost, type AskedQuestion } from "../../registry/agentWaits";
import type { AgentState, PendingQuestion, ServerConn } from "../../registry/types";
import { AGENT_STATE_TTL_MS, AGENT_WAITING_STALE_MS } from "./agentState";

export const DECLINED_REQUEST_HOLD_MS = 2_000;

export interface IdentifiedQuestion extends AskedQuestion {
  readonly id: string;
}

export interface SessionRef {
  readonly serverId: string;
  readonly sessionId: string;
}

export interface AttentionRequest extends SessionRef {
  readonly question?: IdentifiedQuestion;
  readonly wait?: AgentState;
}

export interface TrackedRequest {
  request: AttentionRequest;
  lastQuestion?: IdentifiedQuestion;
  announced: boolean;
  visited: boolean;
}

export interface AttentionSources {
  readonly servers: readonly (AgentHost & Pick<ServerConn, "sessions">)[];
  readonly questions: readonly PendingQuestion[];
  readonly shown: SessionRef | undefined;
  readonly now: number;
}

export interface AttentionChange {
  readonly previous: TrackedRequest | undefined;
  readonly current: TrackedRequest | undefined;
  readonly callsForUser: boolean;
  readonly recheckAfterMs?: number;
}

export interface AttentionQueue {
  readonly current: TrackedRequest | undefined;
  update(sources: AttentionSources): AttentionChange;
  decline(question: IdentifiedQuestion, now: number): void;
  leaveWaitsToUser(): void;
}

interface DeclinedQuestion {
  readonly question: IdentifiedQuestion;
  heldUntil: number;
  hadItsTurn: boolean;
}

function requestOf(question: IdentifiedQuestion): AttentionRequest {
  return { serverId: question.serverId, sessionId: question.sessionId, question };
}

function continues({ request: earlier, lastQuestion }: TrackedRequest, { serverId, question, wait }: AttentionRequest): boolean {
  if (earlier.serverId !== serverId) return false;
  if (question !== undefined) {
    if (lastQuestion !== undefined) return lastQuestion.id === question.id;
    return earlier.wait !== undefined && askedByAgent(question, earlier.wait);
  }
  if (wait === undefined) return false;
  if (earlier.wait !== undefined) return isSameWait(earlier.wait, wait);
  return lastQuestion !== undefined && askedByAgent(lastQuestion, wait);
}

export function createAttentionQueue(): AttentionQueue {
  let tracked: TrackedRequest[] = [];
  let declined: DeclinedQuestion[] = [];
  let current: TrackedRequest | undefined;

  const openRequests = ({ servers, questions, now }: AttentionSources): AttentionRequest[] => {
    const isLive = ({ serverId, sessionId }: SessionRef): boolean => servers.some(({ config, sessions }) => (
      config.id === serverId && sessions.some(({ id, exited }) => id === sessionId && exited === undefined)
    ));
    const waits = servers.flatMap((server) => agentsAskingInTerminal(server, questions).flatMap((wait) => {
      const request: AttentionRequest = { serverId: server.config.id, sessionId: wait.sessionId, wait };
      const isOpen = awaitsReply(wait) || tracked.some((earlier) => continues(earlier, request));
      return isOpen && isLive(request) ? [request] : [];
    }));
    declined = declined.filter(({ question, heldUntil }) => (
      now < heldUntil
      && isLive(question)
      && !waits.some(({ serverId, wait }) => serverId === question.serverId && wait !== undefined && askedByAgent(question, wait))
    ));
    return [
      ...questions.filter(({ status }) => status !== "uncertain").map(requestOf),
      ...waits,
      ...declined.map(({ question }) => requestOf(question)),
    ];
  };

  const track = (requests: readonly AttentionRequest[], isShown: (request: SessionRef) => boolean): void => {
    const unmatched = new Set(tracked);
    const next = requests.map((request): TrackedRequest => {
      const known = [...unmatched].find((candidate) => continues(candidate, request));
      if (known === undefined) return { request, lastQuestion: request.question, announced: false, visited: false };
      unmatched.delete(known);
      const becameQuestion = request.question !== undefined && known.lastQuestion === undefined;
      if (becameQuestion && !isShown(request)) known.visited = false;
      known.request = request;
      known.lastQuestion = request.question ?? known.lastQuestion;
      return known;
    });
    const kept = tracked.filter((candidate) => next.includes(candidate));
    tracked = [...kept, ...next.filter((candidate) => !kept.includes(candidate))];
  };

  return {
    get current() {
      return current;
    },
    update(sources) {
      const { questions, shown } = sources;
      const isShown = ({ serverId, sessionId }: SessionRef): boolean => shown?.serverId === serverId && shown.sessionId === sessionId;
      track(openRequests(sources), isShown);

      const previous = current;
      const held = previous !== undefined && tracked.includes(previous) ? previous : undefined;
      const displayedId = questions.find(({ status }) => status !== "uncertain")?.id;
      const displayed = tracked.find(({ request }) => displayedId !== undefined && request.question?.id === displayedId);
      const onScreen = [...(held === undefined ? [] : [held]), ...tracked].find(({ request }) => isShown(request));
      current = displayed ?? onScreen ?? tracked.find(({ visited }) => !visited);

      const interrupted = held !== undefined && held !== current && isShown(held.request);
      if (interrupted) held.visited = false;

      const calling = tracked.filter((candidate) => !candidate.announced && (displayed === undefined || candidate === displayed));
      for (const candidate of calling) candidate.announced = true;
      const declinedNow = declined.find(({ question, hadItsTurn }) => !hadItsTurn && question === current?.request.question);
      if (declinedNow === undefined) return { previous, current, callsForUser: calling.length > 0 };
      declinedNow.hadItsTurn = true;
      const holdMs = declinedNow.question.origin === undefined ? DECLINED_REQUEST_HOLD_MS : AGENT_WAITING_STALE_MS;
      declinedNow.heldUntil = sources.now + holdMs;
      return { previous, current, callsForUser: calling.length > 0, recheckAfterMs: holdMs };
    },
    decline(question, now) {
      declined = [...declined, { question, heldUntil: now + AGENT_STATE_TTL_MS, hadItsTurn: false }];
    },
    leaveWaitsToUser() {
      for (const candidate of tracked) {
        const { question } = candidate.request;
        const isAskedInChoux = question !== undefined && !declined.some((entry) => entry.question === question);
        if (!isAskedInChoux) candidate.visited = true;
      }
    },
  };
}
