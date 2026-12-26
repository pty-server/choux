import type { ReportTimes, TmuxPaneListing } from "../../registry/types";
import { agentIdFor, reportedNamesOf, type AgentId } from "./agentDetect";
import { parseProcessRows, processListArgs, subtreeAgents } from "./processTree";
import { parseServerListing, parseTty, serverListingArgs, type TmuxPane, type TmuxServerListing, type TmuxWindow } from "./tmuxParse";

export type PaneAgents = Readonly<Record<string, readonly AgentId[]>>;

export interface TmuxListingSnapshot {
  readonly tty: string;
  readonly tmuxServer: string | undefined;
  readonly windows: readonly TmuxWindow[];
  readonly panes: readonly TmuxPane[];
  readonly paneAgents: PaneAgents;
  readonly reportTimes: ReportTimes;
}

export interface LoadedTmuxListing {
  readonly snapshot: TmuxListingSnapshot;
  readonly reconcilable: TmuxPaneListing | undefined;
}

export type CompleteStdout = (cmd: string, args: readonly string[]) => Promise<string | undefined>;

function agentsFromProcesses(panes: readonly TmuxPane[], stdout: string | undefined): Record<string, AgentId[]> | undefined {
  if (stdout === undefined) return undefined;
  const processes = parseProcessRows(stdout);
  const listedPids = new Set(processes.map((process) => process.pid));
  if (!panes.some((pane) => listedPids.has(pane.pid))) return undefined;
  const byPid = subtreeAgents(processes, panes.map((pane) => pane.pid));
  return Object.fromEntries(panes.flatMap((pane) => (byPid[pane.pid] === undefined ? [] : [[pane.id, byPid[pane.pid]]])));
}

function agentsFromCommands(panes: readonly TmuxPane[]): Record<string, AgentId[]> {
  return Object.fromEntries(panes.flatMap((pane) => {
    const agent = agentIdFor(pane.command);
    return agent === undefined ? [] : [[pane.id, [agent]]];
  }));
}

function reportedNamesByPane(paneAgents: PaneAgents): Record<string, string[]> {
  return Object.fromEntries(Object.entries(paneAgents).map(([pane, agents]) => [pane, agents.flatMap(reportedNamesOf)]));
}

function reconcilableListing(
  sessionId: string,
  { tmuxServer, complete, panes }: TmuxServerListing,
  windows: readonly TmuxWindow[] | undefined,
  paneAgents: PaneAgents | undefined,
  reportTimes: ReportTimes,
): TmuxPaneListing | undefined {
  if (tmuxServer === undefined || !complete) return undefined;
  const attachedWindowIds = windows && new Set(windows.map((window) => window.id));
  return {
    sessionId,
    tmuxServer,
    panes: panes.map((pane) => pane.id),
    attachedPanes: attachedWindowIds && panes.filter((pane) => attachedWindowIds.has(pane.windowId)).map((pane) => pane.id),
    agents: paneAgents && reportedNamesByPane(paneAgents),
    reportTimes,
  };
}

export async function loadTmuxListing(
  completeStdout: CompleteStdout,
  session: { readonly id: string; readonly pid: number },
  reportTimes: ReportTimes,
): Promise<LoadedTmuxListing | undefined> {
  const tty = parseTty(await completeStdout("ps", ["-o", "tty=", "-p", String(session.pid)]) ?? "");
  if (tty === undefined) return undefined;
  const listed = await completeStdout("tmux", serverListingArgs);
  if (listed === undefined) return undefined;

  const listing = parseServerListing(listed);
  const { tmuxServer, panes } = listing;
  const windows = listing.windowsOnTty(tty);
  const fromCommands = agentsFromCommands(panes);
  const fromProcesses = agentsFromProcesses(panes, await completeStdout("ps", processListArgs));
  const paneAgents = fromProcesses && { ...fromCommands, ...fromProcesses };
  return {
    snapshot: { tty, tmuxServer, windows: windows ?? [], panes, paneAgents: paneAgents ?? fromCommands, reportTimes },
    reconcilable: reconcilableListing(session.id, listing, windows, paneAgents, reportTimes),
  };
}

export async function relistWindows(
  completeStdout: CompleteStdout,
  latestSnapshot: () => TmuxListingSnapshot | undefined,
): Promise<TmuxListingSnapshot | undefined> {
  const listed = await completeStdout("tmux", serverListingArgs);
  const snapshot = latestSnapshot();
  if (listed === undefined || snapshot === undefined) return undefined;
  const { tmuxServer, windowsOnTty } = parseServerListing(listed);
  const windows = windowsOnTty(snapshot.tty);
  return windows === undefined || tmuxServer !== snapshot.tmuxServer ? undefined : { ...snapshot, windows };
}

const snapshots = new Map<string, TmuxListingSnapshot>();

export function tmuxSnapshotKey(serverId: string, sessionId: string): string {
  return `${serverId}:${sessionId}`;
}

export function readTmuxSnapshot(key: string): TmuxListingSnapshot | undefined {
  return snapshots.get(key);
}

export function writeTmuxSnapshot(key: string, snapshot: TmuxListingSnapshot): void {
  snapshots.set(key, snapshot);
}

export function forgetTmuxSnapshot(key: string): void {
  snapshots.delete(key);
}
