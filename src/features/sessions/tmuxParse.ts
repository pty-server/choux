export interface TmuxWindow {
  id: string;
  index: string;
  name: string;
  active: boolean;
  command: string;
  paneTitle: string;
}

export interface TmuxPane {
  id: string;
  windowId: string;
  command: string;
  pid: string;
}

interface TmuxClient {
  tty: string;
  sessionId: string;
}

export interface TmuxServerListing {
  readonly tmuxServer: string | undefined;
  readonly complete: boolean;
  readonly windowsOnTty: (tty: string) => TmuxWindow[] | undefined;
  readonly panes: TmuxPane[];
}

const clientsFormat = "#{client_tty}\t#{session_id}";
const windowsFormat = "#{window_id}\t#{window_index}\t#{window_name}\t#{window_active}\t#{pane_current_command}\t#{pane_title}";
const panesFormat = "#{pane_id}\t#{window_id}\t#{pane_current_command}\t#{pane_pid}";

export const serverListingArgs: readonly string[] = [
  "-u",
  "display-message", "-p", "server\t#{socket_path},#{pid}", ";",
  "list-clients", "-F", `client\t${clientsFormat}`, ";",
  "list-windows", "-a", "-F", `window\t#{session_id}\t${windowsFormat}`, ";",
  "list-panes", "-a", "-F", `pane\t${panesFormat}`,
];

function bareTty(value: string): string {
  return value.trim().replace(/^\/dev\//, "");
}

export function parseTty(stdout: string): string | undefined {
  const tty = bareTty(stdout);
  return tty.length === 0 || tty === "?" ? undefined : tty;
}

export function windowDetail(window: TmuxWindow): string {
  const detail = (window.paneTitle || window.command).trim();
  return detail.toLowerCase() === window.name.trim().toLowerCase() ? "" : detail;
}

export function parsePanes(stdout: string): TmuxPane[] {
  const panes: TmuxPane[] = [];
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    const [id, windowId, command, pid] = line.split("\t");
    if (id === undefined || windowId === undefined) continue;
    panes.push({ id, windowId, command: command ?? "", pid: (pid ?? "").trim() });
  }
  return panes;
}

export function parseWindows(stdout: string): TmuxWindow[] {
  const windows: TmuxWindow[] = [];
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    const [id, index, name, active, command, ...paneTitle] = line.split("\t");
    if (id === undefined || index === undefined || name === undefined) continue;
    windows.push({
      id,
      index,
      name,
      active: active === "1",
      command: command ?? "",
      paneTitle: paneTitle.join("\t"),
    });
  }
  return windows;
}

function parseClients(stdout: string): TmuxClient[] {
  return stdout.split("\n").flatMap((line) => {
    const [tty, sessionId] = line.split("\t");
    return tty && sessionId ? [{ tty: bareTty(tty), sessionId }] : [];
  });
}

const rowKinds = ["server", "client", "window", "pane"] as const;
type RowKind = (typeof rowKinds)[number];

function rowsByKind(stdout: string): Record<RowKind, string[]> & { unknown: string[] } {
  const rows = { server: [], client: [], window: [], pane: [], unknown: [] } as Record<RowKind | "unknown", string[]>;
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    const kind = rowKinds.find((candidate) => line.startsWith(`${candidate}\t`));
    if (kind === undefined) rows.unknown.push(line);
    else rows[kind].push(line.slice(kind.length + 1));
  }
  return rows;
}

function parseServerIdentity(rows: string[]): string | undefined {
  const [identity, ...others] = rows;
  return others.length === 0 && identity !== undefined && /^.+,\d+$/.test(identity) ? identity : undefined;
}

export function parseServerListing(stdout: string): TmuxServerListing {
  const rows = rowsByKind(stdout);
  const panes = parsePanes(rows.pane.join("\n"));
  const clients = parseClients(rows.client.join("\n"));
  return {
    tmuxServer: parseServerIdentity(rows.server),
    complete: stdout.endsWith("\n") && rows.unknown.length === 0 && panes.length > 0 && panes.length === rows.pane.length,
    windowsOnTty(tty) {
      const attached = clients.find((client) => client.tty === bareTty(tty));
      if (attached === undefined) return undefined;
      const sessionPrefix = `${attached.sessionId}\t`;
      return parseWindows(rows.window
        .filter((row) => row.startsWith(sessionPrefix))
        .map((row) => row.slice(sessionPrefix.length))
        .join("\n"));
    },
    panes,
  };
}
