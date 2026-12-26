import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecSessionRequest, ExecSessionResponse } from "@pty-server/protocol";
import { createTmuxSelector, SELECTION_ABANDONED_MS, type TmuxSelection } from "./tmuxSelection";

const selection = (overrides: Partial<TmuxSelection> = {}): TmuxSelection => ({
  serverId: "server", sessionId: "s1", tmuxServer: "/tmp/a,b#{pid}/x,100", target: "%1", isWanted: () => true, ...overrides,
});
const response = (overrides: Partial<ExecSessionResponse> = {}): ExecSessionResponse => ({
  code: 0, stdout: "100\n", stderr: "", truncated: false, timedOut: false, cwd: "/", durationMs: 1, ...overrides,
});

afterEach(() => vi.useRealTimers());

describe("tmux selection", () => {
  it("addresses the named socket and lets tmux compare the server before it selects", async () => {
    const exec = vi.fn(async (serverId: string, sessionId: string, body: ExecSessionRequest) => response({ cwd: `${serverId}${sessionId}${body.cmd}` }));
    const select = createTmuxSelector(exec);

    await expect(select(selection())).resolves.toBe("selected");
    await expect(select(selection({ target: "@4" }))).resolves.toBe("selected");
    const verified = (target: string) => ["-S", "/tmp/a,b#{pid}/x", "display-message", "-p", "#{pid}", ";", "if-shell", "-F", "-t", target, "#{==:#{pid},100}"];
    expect(exec.mock.calls.map(([, , { cmd, args }]) => [cmd, args])).toEqual([
      ["tmux", [...verified("%1"), "select-window -t '%1' ; select-pane -t '%1'"]],
      ["tmux", [...verified("@4"), "select-window -t '@4'"]],
    ]);
  });

  it.each([
    ["%1' ; run-shell 'touch /tmp/x", "/tmp/x,100"],
    ["=main", "/tmp/x,100"],
    ["", "/tmp/x,100"],
    ["%1", "relative,100"],
    ["%1", "/tmp/x"],
    ["%1", "/tmp/x,1}"],
  ])("runs nothing for target %j on server %j", async (target, tmuxServer) => {
    const exec = vi.fn(async () => response());
    await expect(createTmuxSelector(exec)(selection({ target, tmuxServer }))).resolves.toBe("invalid-target");
    expect(exec).not.toHaveBeenCalled();
  });

  it.each([
    ["selected", {}],
    ["server-replaced", { stdout: "101\n" }],
    ["server-replaced", { stdout: "101\n", code: 1 }],
    ["target-gone", { code: 1 }],
    ["no-response", { stdout: "", code: 1 }],
    ["no-response", { code: null, timedOut: true }],
  ] as const)("reports %s for %j", async (outcome, overrides) => {
    await expect(createTmuxSelector(async () => response(overrides))(selection())).resolves.toBe(outcome);
  });

  it("carries on after a refused command and after one that never returns", async () => {
    vi.useFakeTimers();
    const exec = vi.fn<() => Promise<ExecSessionResponse>>()
      .mockRejectedValueOnce(new Error("busy"))
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValue(response());
    const select = createTmuxSelector(exec);
    await expect(select(selection())).resolves.toBe("no-response");

    const stuck = select(selection());
    const next = select(selection({ target: "%2" }));
    await vi.advanceTimersByTimeAsync(SELECTION_ABANDONED_MS);
    await expect(stuck).resolves.toBe("no-response");
    await expect(next).resolves.toBe("selected");
  });

  it("selects the latest target again when an abandoned command lands after it", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    let land: (value: ExecSessionResponse) => void = () => {};
    const select = createTmuxSelector((_server, _session, { args = [] }) => {
      sent.push(args[args.indexOf("-t") + 1]);
      return sent.length === 1 ? new Promise((resolve) => (land = resolve)) : Promise.resolve(response());
    });
    const stuck = select(selection());
    const next = select(selection({ target: "%2" }));
    await vi.advanceTimersByTimeAsync(SELECTION_ABANDONED_MS);
    await Promise.all([stuck, next]);

    land(response());
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(["%1", "%2", "%2"]);
  });

  it("keeps a newer queued target when an abandoned command lands first", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const land: ((value: ExecSessionResponse) => void)[] = [];
    const select = createTmuxSelector((_server, _session, { args = [] }) => {
      sent.push(args[args.indexOf("-t") + 1]);
      return new Promise((resolve) => land.push(resolve));
    });
    const stuck = select(selection());
    void select(selection({ target: "%2" }));
    await vi.advanceTimersByTimeAsync(SELECTION_ABANDONED_MS);
    await stuck;
    const clicked = select(selection({ target: "@3" }));
    for (const index of [0, 1, 2]) {
      land[index](response());
      await vi.advanceTimersByTimeAsync(0);
    }
    await expect(clicked).resolves.toBe("selected");
    expect(sent).toEqual(["%1", "%2", "@3"]);
  });
});
