import type { TmuxPane, TmuxWindow } from "./tmuxParse";

export interface TmuxWindowListing {
  session: string | undefined;
  windows: TmuxWindow[];
}

export async function loadTmuxWindowListing(
  resolveSession: () => Promise<string | undefined>,
  listWindows: (session: string) => Promise<TmuxWindow[] | undefined>,
): Promise<TmuxWindowListing> {
  const session = await resolveSession();
  if (session === undefined) return { session, windows: [] };
  return { session, windows: await listWindows(session) ?? [] };
}

export interface TmuxListingSnapshot {
  readonly session: string | undefined;
  readonly windows: TmuxWindow[];
  readonly panes: TmuxPane[];
  readonly paneAgents: Record<string, string> | undefined;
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
