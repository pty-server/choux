import { afterEach, describe, expect, it, vi } from "vitest";
import { serverListingArgs } from "./tmuxParse";
import { forgetTmuxSnapshot, loadTmuxListing, readTmuxSnapshot, relistWindows, tmuxSnapshotKey, writeTmuxSnapshot, type TmuxListingSnapshot } from "./tmuxWindows";

const SERVER = "/tmp/tmux-1000/default,100";
const session = { id: "s1", pid: 500 };
const reportTimes = { reported: 7 };

const listed = [
  `server\t${SERVER}`,
  "client\t/dev/pts/3\t$1",
  "client\t/dev/pts/5\t$2",
  "window\t$1\t@1\t0\tmain\t1\tzsh\ttitle",
  "window\t$2\t@2\t0\twork\t1\tclaude\ttitle",
  "pane\t%1\t@1\tzsh\t101",
  "pane\t%2\t@2\tclaude\t102",
  "pane\t%3\t@2\tzsh\t103",
  "",
].join("\n");
const processes = "101 1 zsh\n102 1 claude\n103 1 zsh\n104 103 codex\n";

function commands({ tty = "pts/5\n", tmux = listed, ps = processes }: { tty?: string | null; tmux?: string | null; ps?: string | null } = {}) {
  return vi.fn(async (cmd: string, args: readonly string[]) => (cmd === "tmux" ? tmux : args[0] === "-o" ? tty : ps) ?? undefined);
}

describe("loadTmuxListing", () => {
  it("lists the attached session's windows and every pane of one server with one tmux command", async () => {
    const run = commands();
    const loaded = await loadTmuxListing(run, session, reportTimes);

    expect(loaded?.snapshot).toMatchObject({
      tmuxServer: SERVER,
      windows: [{ id: "@2", name: "work" }],
      panes: [{ id: "%1" }, { id: "%2" }, { id: "%3" }],
      paneAgents: { "%2": ["claude"], "%3": ["codex"] },
    });
    expect(loaded?.reconcilable).toEqual({
      sessionId: "s1",
      tmuxServer: SERVER,
      panes: ["%1", "%2", "%3"],
      attachedPanes: ["%2", "%3"],
      agents: { "%2": ["claude-code", "claude"], "%3": ["codex"] },
      reportTimes,
    });
    expect(loaded?.snapshot.reportTimes).toBe(reportTimes);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls.filter(([cmd]) => cmd === "tmux")).toEqual([["tmux", serverListingArgs]]);
  });

  it("shows no windows of a server the session is not attached to, and still names that server", async () => {
    const loaded = await loadTmuxListing(commands({ tty: "pts/9\n" }), session, reportTimes);
    expect(loaded?.snapshot.windows).toEqual([]);
    expect(loaded?.reconcilable).toMatchObject({ tmuxServer: SERVER, attachedPanes: undefined });
  });

  it.each([
    ["the terminal lookup failed", { tty: null }],
    ["the process has no terminal", { tty: "?\n" }],
    ["tmux failed", { tmux: null }],
  ])("loads nothing when %s", async (_, outputs) => {
    await expect(loadTmuxListing(commands(outputs), session, reportTimes)).resolves.toBeUndefined();
  });

  it.each([
    ["is empty", ""],
    ["names no server", listed.slice(listed.indexOf("\n") + 1)],
    ["names an unusable server", listed.replace(",100", "")],
    ["lists no pane", listed.slice(0, listed.indexOf("pane"))],
    ["was cut inside a pane", listed.slice(0, listed.lastIndexOf("@2"))],
    ["was cut before the last line ended", listed.trimEnd()],
    ["holds a line of no known kind", `${listed}pan\n`],
  ])("reconciles nothing when the listing %s", async (_, tmux) => {
    expect((await loadTmuxListing(commands({ tmux }), session, reportTimes))?.reconcilable).toBeUndefined();
  });

  it.each([
    ["failed", null],
    ["saw none of the panes", "1 0 init\n"],
  ])("does not claim to know the agents when the process listing %s", async (_, ps) => {
    const loaded = await loadTmuxListing(commands({ ps }), session, reportTimes);
    expect(loaded?.snapshot.paneAgents).toEqual({ "%2": ["claude"] });
    expect(loaded?.reconcilable).toMatchObject({ panes: ["%1", "%2", "%3"], agents: undefined });
  });

  it("resolves the attached session again every time", async () => {
    const moved = commands({ tmux: listed.replace("/dev/pts/5\t$2", "/dev/pts/5\t$1") });
    expect((await loadTmuxListing(moved, session, reportTimes))?.snapshot.windows).toMatchObject([{ id: "@1", name: "main" }]);
  });
});

describe("relistWindows", () => {
  const before = async () => (await loadTmuxListing(commands(), session, reportTimes))!.snapshot;

  it("replaces only the windows, with one command", async () => {
    const snapshot = await before();
    const run = commands({ tmux: listed.replace("\twork\t1", "\twork\t0") });

    await expect(relistWindows(run, () => snapshot)).resolves.toEqual({ ...snapshot, windows: [{ ...snapshot.windows[0], active: false }] });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["fails", null],
    ["comes from another server", listed.replace(",100", ",101")],
    ["does not show the session", listed.replace("/dev/pts/5", "/dev/pts/6")],
  ])("yields nothing when the listing %s", async (_, tmux) => {
    const snapshot = await before();
    await expect(relistWindows(commands({ tmux }), () => snapshot)).resolves.toBeUndefined();
  });
});

const emptySnapshot: TmuxListingSnapshot = { tty: "pts/5", tmuxServer: SERVER, windows: [], panes: [], paneAgents: {}, reportTimes: {} };

describe("tmux listing snapshots", () => {
  const key = tmuxSnapshotKey("server-1", "session-1");

  afterEach(() => forgetTmuxSnapshot(key));

  it("keeps a listing per server and session so a remount can repaint it", () => {
    writeTmuxSnapshot(key, emptySnapshot);

    expect(readTmuxSnapshot(key)).toEqual(emptySnapshot);
    expect(readTmuxSnapshot(tmuxSnapshotKey("server-2", "session-1"))).toBeUndefined();
    expect(readTmuxSnapshot(tmuxSnapshotKey("server-1", "session-2"))).toBeUndefined();
  });

  it("forgets a listing that no longer loads", () => {
    writeTmuxSnapshot(key, emptySnapshot);

    forgetTmuxSnapshot(key);

    expect(readTmuxSnapshot(key)).toBeUndefined();
  });
});
