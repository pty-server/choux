import type { AgentState } from "./types";

export type AgentLocation = Pick<AgentState, "sessionId" | "tmuxServer" | "pane">;

export function sessionStateKey(sessionId: string): string {
  return JSON.stringify(["session", sessionId]);
}

export function unidentifiedPaneKey(sessionId: string, pane: string): string {
  return JSON.stringify(["pane", sessionId, pane]);
}

export function tmuxPaneKey(tmuxServer: string, pane: string): string {
  return JSON.stringify(["tmux", tmuxServer, pane]);
}

export function agentStateKey({ sessionId, tmuxServer, pane }: AgentLocation): string {
  if (!pane) return sessionStateKey(sessionId);
  return tmuxServer ? tmuxPaneKey(tmuxServer, pane) : unidentifiedPaneKey(sessionId, pane);
}
