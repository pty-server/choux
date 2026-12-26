import { tmuxServerOf } from "../../registry/agentPlacement";
import { askedByAgent, awaitsReply } from "../../registry/agentWaits";
import { isTmuxSession } from "../../registry/tmuxSession";
import type { AgentState, ServerConn } from "../../registry/types";
import type { AttentionRequest } from "./attentionQueue";

export type PaneHost = Pick<ServerConn, "agentStates" | "tmuxViews" | "sessions" | "info">;

export type AttentionPlace =
  | { readonly kind: "session" }
  | { readonly kind: "pane"; readonly tmuxServer: string; readonly pane: string; readonly isOnScreen: boolean }
  | { readonly kind: "unavailable"; readonly reason: string };

type NamedPane = Pick<AgentState, "pane" | "tmuxServer">;

export const NO_TMUX_COMMANDS = "this Ptys server cannot run tmux commands";

const WHOLE_SESSION: AttentionPlace = { kind: "session" };
const unavailable = (reason: string): AttentionPlace => ({ kind: "unavailable", reason });
const NO_EXEC = unavailable(NO_TMUX_COMMANDS);
const UNNAMED_PANE = unavailable("the request does not name its tmux pane");
const AMBIGUOUS_PANE = unavailable("several agents in this session could have asked");
const UNKNOWN_SERVER = unavailable("the request does not name its tmux server");
const OTHER_SERVER = unavailable("the agent runs in another tmux server than this session shows");

export function canRunTmux(host: Pick<ServerConn, "info"> | undefined): boolean {
  return host?.info?.capabilities?.includes("exec") === true;
}

function possiblePanes({ sessionId, question, wait }: AttentionRequest, { agentStates, tmuxViews }: PaneHost): readonly NamedPane[] {
  if (question === undefined) return wait?.pane === undefined ? [] : [wait];
  const { origin } = question;
  if (origin?.pane !== undefined) return [origin];

  const viewed = tmuxViews[sessionId]?.tmuxServer;
  const inSession = Object.values(agentStates).filter((state) => state.sessionId === sessionId && state.pane !== undefined);
  const sameRun = inSession.filter((state) => (
    origin?.agentSessionId !== undefined && state.agentSessionId === origin.agentSessionId && askedByAgent(question, state)
  ));
  if (sameRun.length > 0) return sameRun;
  return inSession.filter((state) => {
    const isOnServerLeftBehind = viewed !== undefined && state.tmuxServer !== undefined && state.tmuxServer !== viewed;
    return awaitsReply(state) && !isOnServerLeftBehind && (origin === undefined || askedByAgent(question, state));
  });
}

export function attentionPlace(request: AttentionRequest, host: PaneHost): AttentionPlace {
  const { sessionId } = request;
  const [named, ...others] = possiblePanes(request, host);
  if (named?.pane === undefined) {
    return host.sessions.some((session) => session.id === sessionId && isTmuxSession(session)) ? UNNAMED_PANE : WHOLE_SESSION;
  }
  if (others.length > 0) return AMBIGUOUS_PANE;
  if (!canRunTmux(host)) return NO_EXEC;
  const tmuxServer = tmuxServerOf({ sessionId, tmuxServer: named.tmuxServer }, host);
  if (tmuxServer === undefined) return UNKNOWN_SERVER;
  const view = host.tmuxViews[sessionId];
  if (view !== undefined && view.tmuxServer !== tmuxServer) return OTHER_SERVER;
  return { kind: "pane", tmuxServer, pane: named.pane, isOnScreen: view === undefined || view.panes.includes(named.pane) };
}
