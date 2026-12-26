import type { ServerRegistry, TmuxWindowRef } from "../../registry/types";
import { NO_TMUX_COMMANDS, attentionPlace, canRunTmux, type AttentionPlace } from "./attentionPane";
import { createAttentionQueue, type IdentifiedQuestion, type SessionRef, type TrackedRequest } from "./attentionQueue";
import { createTmuxSelector, type SelectionOutcome, type TmuxSelection } from "./tmuxSelection";

export interface PaneNotice extends SessionRef {
  readonly reason: string;
  readonly tmuxSwitched: boolean;
}

export interface SessionToOpen extends SessionRef {
  readonly workspaceId?: string;
}

export interface AttentionRouterDeps {
  readonly registry: Pick<ServerRegistry, "servers" | "get" | "pendingQuestions" | "execSession">;
  readonly follows: () => boolean;
  readonly shownSession: () => SessionRef | undefined;
  readonly showSession: (session: SessionToOpen) => void;
  readonly callUser: () => void;
  readonly showNotice: (notice: PaneNotice | undefined) => void;
  readonly now?: () => number;
}

export interface AttentionRouter {
  requestsChanged(): void;
  questionDeclined(question: IdentifiedQuestion): void;
  userNavigated(): void;
  open(session: SessionToOpen): void;
  openWindow(session: SessionToOpen, window: TmuxWindowRef): Promise<boolean>;
}

type NoticeKind = "none" | "request" | "off-screen" | "click";

const failureReasons: Readonly<Record<Exclude<SelectionOutcome, "selected" | "superseded">, string>> = {
  "server-replaced": "that tmux server is no longer running",
  "target-gone": "that pane or window no longer exists",
  "no-response": "tmux did not answer",
  "invalid-target": "the tmux server could not be identified",
};
const OFF_SCREEN = "the agent's pane may belong to another tmux session";

export function createAttentionRouter(deps: AttentionRouterDeps): AttentionRouter {
  const { registry, follows } = deps;
  const now = deps.now ?? Date.now;
  const queue = createAttentionQueue();
  const selectInTmux = createTmuxSelector((serverId, sessionId, body) => registry.execSession(serverId, sessionId, body));
  let navigation = 0;
  let awaitedPlace: AttentionPlace | undefined;
  let selectedFor: TrackedRequest | undefined;
  let noticeKind: NoticeKind = "none";
  let updateScheduled = false;

  const explain = ({ serverId, sessionId }: SessionRef, reason: string, kind: NoticeKind): void => {
    noticeKind = kind;
    deps.showNotice({ serverId, sessionId, reason, tmuxSwitched: kind === "off-screen" });
  };

  const clearNotice = (): void => {
    noticeKind = "none";
    deps.showNotice(undefined);
  };

  const beginNavigation = (): void => {
    navigation += 1;
    awaitedPlace = undefined;
    selectedFor = undefined;
    clearNotice();
  };

  const select = async (
    { serverId, sessionId }: SessionRef,
    { isWanted, ...selection }: Pick<TmuxSelection, "tmuxServer" | "target" | "isWanted">,
  ): Promise<SelectionOutcome> => {
    const started = navigation;
    const outcome = await selectInTmux({ ...selection, serverId, sessionId, isWanted: () => navigation === started && isWanted() });
    return navigation === started ? outcome : "superseded";
  };

  const placeOf = ({ request }: TrackedRequest): AttentionPlace | undefined => {
    const host = registry.get(request.serverId);
    return host && attentionPlace(request, host);
  };

  const explainWhetherOnScreen = (): void => {
    const place = selectedFor && placeOf(selectedFor);
    if (selectedFor === undefined || place?.kind !== "pane") return;
    if (!place.isOnScreen && noticeKind === "none") explain(selectedFor.request, OFF_SCREEN, "off-screen");
    if (place.isOnScreen && noticeKind === "off-screen") clearNotice();
  };

  const placeCurrent = async (): Promise<void> => {
    const { current } = queue;
    const place = current && placeOf(current);
    if (current === undefined || place === undefined || place === awaitedPlace) return;
    clearNotice();
    if (place.kind !== "pane") {
      awaitedPlace = place;
      if (place.kind === "unavailable") explain(current.request, place.reason, "request");
      return;
    }
    awaitedPlace = undefined;
    const outcome = await select(current.request, { tmuxServer: place.tmuxServer, target: place.pane, isWanted: () => follows() && queue.current === current });
    if (outcome === "superseded" || queue.current !== current) return;
    if (outcome !== "selected") {
      explain(current.request, failureReasons[outcome], "request");
      return;
    }
    selectedFor = current;
    explainWhetherOnScreen();
  };

  const followCurrent = (): void => {
    const { current } = queue;
    if (current === undefined || current.visited) return;
    current.visited = true;
    if (!follows()) return;
    beginNavigation();
    const { serverId, sessionId } = current.request;
    deps.showSession({ serverId, sessionId });
    void placeCurrent();
  };

  const isShown = ({ serverId, sessionId }: SessionRef): boolean => {
    const shown = deps.shownSession();
    return shown?.serverId === serverId && shown.sessionId === sessionId;
  };

  const update = (): void => {
    updateScheduled = false;
    const { previous, current, callsForUser, recheckAfterMs } = queue.update({
      servers: registry.servers,
      questions: registry.pendingQuestions,
      shown: deps.shownSession(),
      now: now(),
    });
    if (current !== previous) {
      awaitedPlace = undefined;
      selectedFor = undefined;
      if (noticeKind !== "click") clearNotice();
    }
    followCurrent();
    if (awaitedPlace !== undefined && current !== undefined && follows() && isShown(current.request)) void placeCurrent();
    explainWhetherOnScreen();
    if (callsForUser) deps.callUser();
    if (recheckAfterMs !== undefined) setTimeout(scheduleUpdate, recheckAfterMs);
  };

  const scheduleUpdate = (): void => {
    if (updateScheduled) return;
    updateScheduled = true;
    queueMicrotask(update);
  };

  const userNavigated = (): void => {
    beginNavigation();
    queue.leaveWaitsToUser();
  };

  const open = (session: SessionToOpen): void => {
    if (isShown(session)) beginNavigation();
    else userNavigated();
    deps.showSession(session);
  };

  return {
    requestsChanged: scheduleUpdate,
    questionDeclined(question) {
      queue.decline(question, now());
      scheduleUpdate();
    },
    userNavigated,
    open,
    async openWindow(session, { tmuxServer, windowId }) {
      open(session);
      if (!canRunTmux(registry.get(session.serverId))) {
        explain(session, NO_TMUX_COMMANDS, "click");
        return false;
      }
      const outcome = await select(session, { tmuxServer: tmuxServer ?? "", target: windowId, isWanted: () => true });
      if (outcome !== "selected" && outcome !== "superseded") explain(session, failureReasons[outcome], "click");
      return outcome === "selected";
    },
  };
}
