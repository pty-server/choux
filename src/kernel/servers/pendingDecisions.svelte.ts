import type { ReplyDelivery } from "../transport/events";
import type { DecisionStatus, PendingQuestion, QuestionResponse, QuestionResponseResult } from "../../registry/types";

export const SEND_TIMEOUT_MS = 5_000;
export const SETTLED_RECORD_LIMIT = 200;

type SendReply = (response: QuestionResponse) => Promise<ReplyDelivery>;
type SettledStatus = Extract<DecisionStatus, "sent" | "confirmed"> | "withdrawn";

interface Decision {
  question: PendingQuestion;
  readonly send: SendReply;
  expiryTimer?: ReturnType<typeof setTimeout>;
  abandonSend?: () => void;
  withdrawn: boolean;
  dismissed: boolean;
  releasing: boolean;
}

interface SettledDecision {
  readonly id: string;
  readonly status: SettledStatus;
}

export interface PendingDecisions {
  readonly questions: readonly PendingQuestion[];
  isKnown(id: string): boolean;
  settledAs(id: string): SettledStatus | undefined;
  add(question: Omit<PendingQuestion, "status" | "submitted">, send: SendReply): void;
  submit(id: string, response: QuestionResponse): Promise<QuestionResponseResult>;
  dismiss(id: string): void;
  withdraw(matches: (question: PendingQuestion) => boolean): void;
  releaseWithdrawnSenders(serverId: string): void;
  dropSession(serverId: string, sessionId: string): void;
  dropServer(serverId: string): void;
}

export interface PendingDecisionHooks {
  readonly onChange?: () => void;
  readonly onLeftToTerminal?: (question: PendingQuestion) => void;
}

const refused = (error: string): QuestionResponseResult => ({ ok: false, error });
const NO_LONGER_AVAILABLE = refused("This question is no longer available.");
const ALREADY_SENDING = refused("An answer to this question is already being sent.");
const NOT_SENT = refused("Unable to send the answer. Reconnect to the server and try again.");
const DELIVERY_UNKNOWN = refused("It is unknown whether the answer was delivered. It will not be sent again.");

export function decisionId(serverId: string, requestId: string): string {
  return `${serverId}:${requestId}`;
}

function isUncertain(question: PendingQuestion): boolean {
  return question.status === "uncertain";
}

export function createPendingDecisions({ onChange = () => {}, onLeftToTerminal = () => {} }: PendingDecisionHooks = {}): PendingDecisions {
  let decisions: Decision[] = [];
  let settled: SettledDecision[] = [];
  let questions = $state.raw<readonly PendingQuestion[]>([]);

  const publish = (): void => {
    const shown = decisions.filter((decision) => !decision.withdrawn && !decision.dismissed).map((decision) => decision.question);
    questions = [...shown.filter((question) => !isUncertain(question)), ...shown.filter(isUncertain)];
    onChange();
  };

  const find = (id: string): Decision | undefined => decisions.find((decision) => decision.question.id === id);

  const settledAs = (id: string): SettledStatus | undefined => settled.find((decision) => decision.id === id)?.status;

  const remove = (decision: Decision): void => {
    clearTimeout(decision.expiryTimer);
    decisions = decisions.filter((candidate) => candidate !== decision);
    decision.abandonSend?.();
    publish();
  };

  const settle = (decision: Decision, status: SettledStatus): void => {
    settled = [...settled, { id: decision.question.id, status }].slice(-SETTLED_RECORD_LIMIT);
    remove(decision);
  };

  const setStatus = (decision: Decision, status: DecisionStatus, submitted: QuestionResponse | undefined): void => {
    decision.question = { ...decision.question, status, submitted };
    publish();
  };

  const releaseSender = async (decision: Decision): Promise<void> => {
    decision.releasing = true;
    const delivery = await decision.send({ cancelled: true }).catch((): ReplyDelivery => "uncertain");
    decision.releasing = false;
    if (delivery === "sent" && decisions.includes(decision)) settle(decision, "withdrawn");
  };

  const releaseIfWithdrawn = (decision: Decision): void => {
    const replyInFlight = decision.abandonSend !== undefined || decision.releasing;
    if (decision.withdrawn && !replyInFlight) void releaseSender(decision);
  };

  const sendWithinTimeout = (decision: Decision, response: QuestionResponse): Promise<ReplyDelivery> => (
    new Promise((resolve) => {
      const finish = (delivery: ReplyDelivery): void => {
        clearTimeout(timer);
        decision.abandonSend = undefined;
        resolve(delivery);
      };
      const timer = setTimeout(() => finish("uncertain"), SEND_TIMEOUT_MS);
      decision.abandonSend = () => finish("uncertain");
      decision.send(response).then(finish, () => finish("uncertain"));
    })
  );

  const drop = (matches: (question: PendingQuestion) => boolean): void => {
    for (const decision of decisions.filter(({ question }) => matches(question))) remove(decision);
  };

  return {
    get questions() {
      return questions;
    },
    settledAs,
    isKnown(id) {
      return find(id) !== undefined || settledAs(id) !== undefined;
    },
    add(question, send) {
      if (this.isKnown(question.id)) return;
      const decision: Decision = { question: { ...question, status: "pending" }, send, withdrawn: false, dismissed: false, releasing: false };
      if (question.ttlMs !== undefined) {
        decision.expiryTimer = setTimeout(() => {
          remove(decision);
          if (!decision.withdrawn) onLeftToTerminal(decision.question);
        }, question.ttlMs);
      }
      decisions = [...decisions, decision];
      publish();
    },
    async submit(id, response) {
      const decision = find(id);
      if (decision === undefined || decision.withdrawn) return NO_LONGER_AVAILABLE;
      if (decision.question.status === "sending") return ALREADY_SENDING;
      if (decision.question.status === "uncertain") return DELIVERY_UNKNOWN;

      setStatus(decision, "sending", response);
      const delivery = await sendWithinTimeout(decision, response);

      if (!decisions.includes(decision)) return NO_LONGER_AVAILABLE;
      if (delivery === "sent") {
        settle(decision, "sent");
        if ("cancelled" in response) onLeftToTerminal(decision.question);
        return { ok: true };
      }
      if (decision.withdrawn) {
        releaseIfWithdrawn(decision);
        return NO_LONGER_AVAILABLE;
      }
      if (delivery === "unsent") {
        setStatus(decision, "pending", undefined);
        return NOT_SENT;
      }
      setStatus(decision, "uncertain", response);
      return DELIVERY_UNKNOWN;
    },
    dismiss(id) {
      const decision = find(id);
      if (decision?.question.status !== "uncertain") return;
      decision.dismissed = true;
      publish();
    },
    withdraw(matches) {
      const answeredElsewhere = decisions.filter(({ question }) => matches(question));
      if (answeredElsewhere.length === 0) return;
      for (const decision of answeredElsewhere) {
        decision.withdrawn = true;
        releaseIfWithdrawn(decision);
      }
      publish();
    },
    releaseWithdrawnSenders(serverId) {
      for (const decision of decisions) {
        if (decision.question.serverId === serverId) releaseIfWithdrawn(decision);
      }
    },
    dropSession(serverId, sessionId) {
      drop((question) => question.serverId === serverId && question.sessionId === sessionId);
    },
    dropServer(serverId) {
      drop((question) => question.serverId === serverId);
    },
  };
}
