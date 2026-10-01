import { afterEach, describe, expect, it, vi } from "vitest";
import type { TmuxWindow } from "./tmuxParse";
import { forgetTmuxSnapshot, loadTmuxWindowListing, readTmuxSnapshot, tmuxSnapshotKey, writeTmuxSnapshot } from "./tmuxWindows";

function window(id: string, name: string): TmuxWindow {
  return { id, index: "0", name, active: true, command: "zsh", paneTitle: "" };
}

describe("loadTmuxWindowListing", () => {
  it("resolves the client session again before every window listing", async () => {
    let currentSession = "main";
    const resolveSession = vi.fn(async () => currentSession);
    const listWindows = vi.fn(async (session: string) => [window(`@${session}`, session)]);

    await expect(loadTmuxWindowListing(resolveSession, listWindows)).resolves.toEqual({
      session: "main",
      windows: [window("@main", "main")],
    });

    currentSession = "scratch";

    await expect(loadTmuxWindowListing(resolveSession, listWindows)).resolves.toEqual({
      session: "scratch",
      windows: [window("@scratch", "scratch")],
    });
    expect(resolveSession).toHaveBeenCalledTimes(2);
    expect(listWindows).toHaveBeenNthCalledWith(1, "main");
    expect(listWindows).toHaveBeenNthCalledWith(2, "scratch");
  });

  it("clears the listing when the tty no longer belongs to a tmux client", async () => {
    const listWindows = vi.fn();

    await expect(loadTmuxWindowListing(async () => undefined, listWindows)).resolves.toEqual({
      session: undefined,
      windows: [],
    });
    expect(listWindows).not.toHaveBeenCalled();
  });
});

describe("tmux listing snapshots", () => {
  const key = tmuxSnapshotKey("server-1", "session-1");

  afterEach(() => forgetTmuxSnapshot(key));

  it("keeps a listing per server and session so a remount can repaint it", () => {
    const snapshot = { session: "main", windows: [window("@0", "main")], panes: [], paneAgents: undefined };

    writeTmuxSnapshot(key, snapshot);

    expect(readTmuxSnapshot(key)).toEqual(snapshot);
    expect(readTmuxSnapshot(tmuxSnapshotKey("server-2", "session-1"))).toBeUndefined();
    expect(readTmuxSnapshot(tmuxSnapshotKey("server-1", "session-2"))).toBeUndefined();
  });

  it("forgets a listing that no longer loads", () => {
    writeTmuxSnapshot(key, { session: "main", windows: [window("@0", "main")], panes: [], paneAgents: undefined });

    forgetTmuxSnapshot(key);

    expect(readTmuxSnapshot(key)).toBeUndefined();
  });
});
