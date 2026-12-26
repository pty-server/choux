import type { ExecSessionRequest, ExecSessionResponse } from "@pty-server/protocol";
import type { SessionRef } from "./attentionQueue";

export const SELECTION_TIMEOUT_MS = 3_000;
export const SELECTION_ABANDONED_MS = 10_000;

export type SelectionOutcome = "selected" | "superseded" | "server-replaced" | "target-gone" | "no-response" | "invalid-target";
export type ExecInSession = (serverId: string, sessionId: string, body: ExecSessionRequest) => Promise<ExecSessionResponse>;

export interface TmuxSelection extends SessionRef {
  readonly tmuxServer: string;
  readonly target: string;
  readonly isWanted: () => boolean;
}

interface QueuedSelection {
  readonly selection: TmuxSelection;
  readonly finish: (outcome: SelectionOutcome) => void;
}

interface Lane {
  next?: QueuedSelection;
}

const selectionByTargetKind: readonly [RegExp, (target: string) => string][] = [
  [/^%\d+$/, (pane) => `select-window -t '${pane}' ; select-pane -t '${pane}'`],
  [/^@\d+$/, (window) => `select-window -t '${window}'`],
];

function selectionArgs(socketPath: string, serverPid: string, target: string): string[] | undefined {
  const select = selectionByTargetKind.find(([pattern]) => pattern.test(target))?.[1];
  if (select === undefined) return undefined;
  return [
    "-S", socketPath,
    "display-message", "-p", "#{pid}", ";",
    "if-shell", "-F", "-t", target, `#{==:#{pid},${serverPid}}`, select(target),
  ];
}

function outcomeOf({ code, stdout }: ExecSessionResponse, serverPid: string): SelectionOutcome {
  const answeringPid = stdout.trim();
  if (answeringPid === "") return "no-response";
  if (answeringPid !== serverPid) return "server-replaced";
  if (code === 0) return "selected";
  return code === null ? "no-response" : "target-gone";
}

export function createTmuxSelector(exec: ExecInSession): (selection: TmuxSelection) => Promise<SelectionOutcome> {
  const lanes = new Map<string, Lane>();
  const latestSent = new Map<string, TmuxSelection>();

  const run = async (key: string, selection: TmuxSelection): Promise<SelectionOutcome> => {
    const { serverId, sessionId, tmuxServer, target } = selection;
    const [, socketPath, serverPid] = /^(\/.+),(\d+)$/.exec(tmuxServer) ?? [];
    const args = socketPath === undefined ? undefined : selectionArgs(socketPath, serverPid, target);
    if (args === undefined) return "invalid-target";
    latestSent.set(key, selection);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isAbandoned = false;
    const abandoned = new Promise<SelectionOutcome>((resolve) => {
      timer = setTimeout(() => {
        isAbandoned = true;
        resolve("no-response");
      }, SELECTION_ABANDONED_MS);
    });
    const answered = exec(serverId, sessionId, { cmd: "tmux", args, timeoutMs: SELECTION_TIMEOUT_MS })
      .then((response) => outcomeOf(response, serverPid), (): SelectionOutcome => "no-response");
    void answered.then((outcome) => {
      const latest = latestSent.get(key);
      const newerIsQueued = lanes.get(key)?.next !== undefined;
      if (isAbandoned && outcome === "selected" && !newerIsQueued && latest !== undefined && latest !== selection) void select(latest);
    });
    return Promise.race([answered, abandoned]).finally(() => clearTimeout(timer));
  };

  const drain = async (key: string, lane: Lane): Promise<void> => {
    while (lane.next !== undefined) {
      const { selection, finish } = lane.next;
      lane.next = undefined;
      finish(selection.isWanted() ? await run(key, selection) : "superseded");
    }
    lanes.delete(key);
  };

  const select = (selection: TmuxSelection): Promise<SelectionOutcome> => new Promise((finish) => {
    const key = JSON.stringify([selection.serverId, selection.tmuxServer]);
    const busy = lanes.get(key);
    if (busy !== undefined) {
      busy.next?.finish("superseded");
      busy.next = { selection, finish };
      return;
    }
    const lane: Lane = { next: { selection, finish } };
    lanes.set(key, lane);
    void drain(key, lane);
  });

  return select;
}
