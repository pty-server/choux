import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, type ExecSessionRequest } from "@pty-server/protocol";
import type { createApiClient } from "../transport/api";
import { resetDbMemo } from "../storage/db";
import { resetIndexedDB } from "../storage/setup";
import type { EventSocket } from "../transport/events";
import type { QuestionResponse } from "../../registry/types";
import { AGENT_WAITING_STALE_MS } from "./agentState";
import { DECLINED_REQUEST_HOLD_MS, type SessionRef } from "./attentionQueue";
import { createAttentionRouter, type PaneNotice } from "./attentionRouter";
import { createServerRegistry } from "./serverRegistry.svelte";

const TMUX_A = "/tmp/tmux-1000/default,100";
const TMUX_B = "/tmp/tmux-1000/work,200";

class OpenSocket implements EventSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: string[] = [];

  sendReportingDelivery: EventSocket["sendReportingDelivery"];

  constructor(losesReplies: boolean) {
    if (losesReplies) this.sendReportingDelivery = (_data, report) => report("uncertain");
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {}
}

interface TmuxCall {
  readonly socketPath: string;
  readonly target: string;
  readonly answer: (response?: { code?: number | null; stdout?: string }) => void;
}

const agentA = { agent: "claude-code", agentSessionId: "run-a", pane: "%1", tmuxServer: TMUX_A };
const agentB = { agent: "codex", agentSessionId: "run-b", pane: "%2", tmuxServer: TMUX_A };
type Agent = { agent: string; agentSessionId?: string; pane?: string; tmuxServer?: string };

async function connect(options: { exec?: boolean; handling?: boolean; follows?: boolean; process?: string; heldTmux?: boolean; losesReplies?: boolean; servers?: number } = {}) {
  const settings = { follows: options.follows ?? true, handling: options.handling ?? true };
  const sockets: OpenSocket[] = [];
  const visits: string[] = [];
  const notices: (PaneNotice | undefined)[] = [];
  const tmux: TmuxCall[] = [];
  const callUser = vi.fn();
  let shown: SessionRef | undefined;
  let clock = Date.now();
  const live = new Set(["s1", "s2", "s3"]);

  const execSession = (_sessionId: string, { args = [] }: ExecSessionRequest) => new Promise((resolve) => {
    const socketPath = args[1];
    const pid = [TMUX_A, TMUX_B].find((server) => server.startsWith(`${socketPath},`))?.split(",")[1];
    const answer: TmuxCall["answer"] = (response = {}) => resolve({ code: 0, stdout: `${pid}\n`, stderr: "", ...response });
    tmux.push({ socketPath, target: args[args.indexOf("-t") + 1], answer });
    if (options.heldTmux !== true) answer();
  });
  const registry = createServerRegistry({
    createClient: () => ({
      getSessions: vi.fn(async () => [...live].map((id) => ({ id, cmd: "zsh", args: [], process: options.process ?? "tmux", workspaceId: "w1" }))),
      getWorkspaces: vi.fn().mockResolvedValue([]),
      getInfo: vi.fn().mockResolvedValue({ protocol: PROTOCOL_VERSION, capabilities: options.exec === false ? [] : ["exec"] }),
      execSession,
    }) as unknown as ReturnType<typeof createApiClient>,
    createEventSocket: () => {
      const socket = new OpenSocket(options.losesReplies === true);
      sockets.push(socket);
      return socket;
    },
    questionsEnabled: () => settings.handling,
    onAttentionChange: () => router.requestsChanged(),
    onQuestionDeclined: (question) => router.questionDeclined(question),
    pollIntervalMs: 1000,
  });
  const router = createAttentionRouter({
    registry,
    follows: () => settings.follows,
    shownSession: () => shown,
    showSession: ({ serverId, sessionId }) => {
      shown = { serverId, sessionId };
      visits.push(sessionId);
    },
    callUser,
    showNotice: (notice: PaneNotice | undefined) => notices.push(notice),
    now: () => clock,
  });

  const serverIds: string[] = [];
  for (let index = 0; index < (options.servers ?? 1); index += 1) {
    serverIds.push((await registry.addServer({ url: `http://server-${index}.test`, token: "token" })).config.id);
    await vi.waitFor(() => expect(sockets).toHaveLength(index + 1));
  }
  const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };
  await settle();

  const deliver = async (frame: object, server = 0) => {
    sockets[server].onmessage?.({ data: JSON.stringify({ t: "event", ...frame }) });
    await settle();
  };
  const [serverId] = serverIds;
  const inTmux = (sessionId: string) => ({ serverId, sessionId });
  return {
    live, registry, router, visits, tmux, callUser, settings, serverId, settle, serverIds,
    selected: () => tmux.map(({ target }) => target),
    notice: () => notices.at(-1)?.reason,
    saysTmuxSwitched: () => notices.at(-1)?.tmuxSwitched,
    shown: () => shown?.sessionId,
    advance: (ms: number) => { clock += ms; },
    ask: (requestId: string, sessionId: string, origin?: Agent & Record<string, unknown>, server = 0) => deliver({
      requestId,
      ttl: 0,
      event: { sessionId, type: "choux.question", data: { message: "Allow?", options: [{ id: "allow", label: "Allow" }], ...(origin && { origin }) } },
    }, server),
    report: (event: string, sessionId: string, agent: Agent, data: Record<string, unknown> = {}, server = 0) => deliver({
      event: { sessionId, type: "choux.agent.state", data: { event, at: (clock += 1), ...agent, ...data } },
    }, server),
    exit: (sessionId: string) => deliver({ event: { sessionId, type: "session.exited", data: { code: 0, at: 1 } } }),
    reply: async (requestId: string, response: QuestionResponse) => {
      await registry.answerQuestion(`${serverId}:${requestId}`, response);
      await settle();
    },
    show: async (sessionId: string, tmuxServer: string, panes: string[]) => {
      registry.reconcileAgentPanes(serverId, { sessionId, tmuxServer, panes, attachedPanes: panes });
      await settle();
    },
    openSession: async (sessionId: string) => {
      router.open(inTmux(sessionId));
      await settle();
    },
    openWindow: (sessionId: string, windowId: string, tmuxServer: string | undefined = TMUX_A) => (
      router.openWindow(inTmux(sessionId), { tmuxServer, windowId })
    ),
  };
}

const allow: QuestionResponse = { answer: "allow" };
const cancel: QuestionResponse = { cancelled: true };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  resetIndexedDB();
  resetDbMemo();
});

afterEach(() => {
  vi.useRealTimers();
  resetIndexedDB();
  resetDbMemo();
});

describe("one request, one call for attention", () => {
  it.each([["question first", true], ["waiting event first", false]])("routes a question and its waiting event once with the %s", async (_, questionFirst) => {
    const h = await connect();
    if (questionFirst) await h.ask("a", "s1", agentA);
    await h.report("PermissionRequest", "s1", agentA);
    if (!questionFirst) await h.ask("a", "s1", agentA);

    expect(h.visits).toEqual(["s1"]);
    expect(h.selected()).toEqual(["%1"]);
    expect(h.callUser).toHaveBeenCalledTimes(1);
    expect(h.notice()).toBeUndefined();
  });

  it("does not call again while an agent keeps waiting, and does for its next wait", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    await h.report("Notification", "s1", agentA);
    await h.report("Notification", "s2", agentA);
    expect(h.visits).toEqual(["s1"]);
    expect(h.callUser).toHaveBeenCalledTimes(1);

    await h.report("Stop", "s1", agentA);
    await h.report("PermissionRequest", "s1", agentA);
    expect(h.visits).toEqual(["s1", "s1"]);
    expect(h.callUser).toHaveBeenCalledTimes(2);
  });

  it("never calls for a question that was settled before it arrived", async () => {
    for (const handling of [true, false]) {
      const h = await connect({ handling });
      await h.report("PostToolUse", "s1", agentA, { toolUseId: "call-1" });
      await h.ask("a", "s1", { ...agentA, toolUseId: "call-1", at: 1 });
      expect(h.visits).toEqual([]);
      expect(h.callUser).not.toHaveBeenCalled();
    }
  });

  it("calls the user without navigating while following is off", async () => {
    const h = await connect({ follows: false });
    await h.ask("a", "s1", agentA);
    await h.report("PermissionRequest", "s1", agentA);
    expect(h.callUser).toHaveBeenCalledTimes(1);
    expect(h.visits).toEqual([]);
    expect(h.tmux).toEqual([]);
    expect(h.notice()).toBeUndefined();
  });
});

describe("keeping A selected and promoting B", () => {
  it.each([
    ["question then waiting event", ["ask", "report"]],
    ["waiting event then question", ["report", "ask"]],
  ])("keeps question A selected when B brings its %s, then promotes B once", async (_, order) => {
    const h = await connect();
    await h.ask("a", "s1", agentA);
    await h.report("PermissionRequest", "s1", agentA);
    for (const step of order) await (step === "ask" ? h.ask("b", "s2", agentB) : h.report("PermissionRequest", "s2", agentB));
    expect(h.visits).toEqual(["s1"]);
    expect(h.callUser).toHaveBeenCalledTimes(1);

    await h.reply("a", allow);
    expect(h.visits).toEqual(["s1", "s2"]);
    expect(h.selected()).toEqual(["%1", "%2"]);
    expect(h.callUser).toHaveBeenCalledTimes(2);

    await h.reply("b", allow);
    expect(h.visits).toEqual(["s1", "s2"]);
  });

  it("keeps waiting agent A selected, still calls for B, and moves to B once A continues", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    await h.report("PermissionRequest", "s2", agentB);
    expect(h.visits).toEqual(["s1"]);
    expect(h.callUser).toHaveBeenCalledTimes(2);

    await h.report("PostToolUse", "s1", agentA);
    expect(h.visits).toEqual(["s1", "s2"]);
    expect(h.callUser).toHaveBeenCalledTimes(2);
  });

  it("selects B for its displayed question although A waits in its terminal, and returns to A", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    await h.ask("b", "s2", agentB);
    expect(h.visits).toEqual(["s1", "s2"]);

    await h.reply("b", allow);
    expect(h.visits).toEqual(["s1", "s2", "s1"]);
    expect(h.selected()).toEqual(["%1", "%2", "%1"]);
  });

  it("stays with A after its request is cancelled, because A now asks in its terminal", async () => {
    const h = await connect();
    await h.ask("a", "s1", agentA);
    await h.report("PermissionRequest", "s1", agentA);
    await h.reply("a", cancel);
    await h.report("PermissionRequest", "s2", agentB);
    expect(h.visits).toEqual(["s1"]);
  });

  it("does not let an answered agent hold attention while its approved tool runs", async () => {
    const h = await connect();
    await h.ask("a", "s1", agentA);
    await h.report("PermissionRequest", "s1", agentA);
    await h.reply("a", allow);
    await h.report("PermissionRequest", "s2", agentB);
    expect(h.visits).toEqual(["s1", "s2"]);
  });

  it("promotes B when the session of A exits", async () => {
    const h = await connect();
    await h.ask("a", "s1", agentA);
    await h.ask("b", "s2", agentB);
    await h.exit("s1");
    expect(h.visits).toEqual(["s1", "s2"]);
  });

  it("promotes a question of another server", async () => {
    const h = await connect({ servers: 2 });
    await h.ask("a", "s1", agentA);
    await h.ask("b", "s2", agentB, 1);
    await h.reply("a", allow);
    expect(h.visits).toEqual(["s1", "s2"]);
    expect(h.registry.pendingQuestions[0].serverId).toBe(h.serverIds[1]);
  });
});

describe("requests that fade", () => {
  it("opens a question that arrives behind nothing but an uncertain one", async () => {
    const h = await connect({ losesReplies: true });
    await h.ask("a", "s1", agentA);
    await h.reply("a", allow);
    await h.ask("b", "s2", agentB);
    expect(h.visits).toEqual(["s1", "s2"]);
    expect(h.callUser).toHaveBeenCalledTimes(2);
  });

  it("moves on after the answer although the agent was reminded of its prompt meanwhile", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    await h.ask("a", "s1", agentA);
    await h.report("PostToolUse", "s1", agentA);
    h.advance(1);
    await h.report("Notification", "s1", agentA, { at: Date.now() + 5 });
    await h.report("PermissionRequest", "s2", agentB);
    await h.reply("a", allow);
    expect(h.visits).toEqual(["s1", "s2"]);
  });

  it("does not call again for a cancelled prompt after the next question of the same agent", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    await h.ask("a", "s1", agentA);
    await h.ask("b", "s1", agentA);
    await h.reply("a", { cancelled: true });
    const calls = h.callUser.mock.calls.length;
    await h.reply("b", allow);
    expect(h.callUser).toHaveBeenCalledTimes(calls);
  });

  it("keeps the request whose answer may not have arrived, and does not call again when it is dismissed", async () => {
    const h = await connect({ losesReplies: true });
    await h.ask("a", "s1", agentA);
    await h.report("PermissionRequest", "s1", agentA);
    await h.reply("a", allow);
    await h.report("PermissionRequest", "s2", agentB);
    expect(h.visits).toEqual(["s1"]);

    await h.openSession("s3");
    h.registry.dismissUncertainQuestion(`${h.serverId}:a`);
    await h.settle();
    expect(h.visits).toEqual(["s1", "s3"]);
    expect(h.callUser).toHaveBeenCalledTimes(2);
  });

  it("does not leave an agent that still waits only because it went quiet", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA, { at: Date.now() - AGENT_WAITING_STALE_MS + 300 });
    await h.report("PermissionRequest", "s2", agentB);
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      expect(Object.values(h.registry.get(h.serverId)?.agentStates ?? {}).some(({ stale }) => stale)).toBe(true);
    }, { timeout: 2000 });
    await h.settle();
    expect(h.visits).toEqual(["s1"]);

    await h.report("Notification", "s1", agentA);
    expect(h.callUser).toHaveBeenCalledTimes(2);
  });

  it("does not open a session that ended while the event stream was away", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    await h.report("PermissionRequest", "s2", agentB);
    h.live.delete("s2");
    await vi.advanceTimersByTimeAsync(1000);
    await h.settle();
    await h.report("PostToolUse", "s1", agentA);
    expect(h.visits).toEqual(["s1"]);
  });
});

describe("declined questions", () => {
  it.each([["question first", true], ["waiting event first", false]])("routes one request once with the %s", async (_, questionFirst) => {
    const h = await connect({ handling: false });
    if (questionFirst) await h.ask("a", "s1", agentA);
    await h.report("PermissionRequest", "s1", agentA);
    if (!questionFirst) await h.ask("a", "s1", agentA);
    await h.ask("b", "s2", agentB);
    await h.report("PermissionRequest", "s2", agentB);

    expect(h.visits).toEqual(["s1"]);
    expect(h.selected()).toEqual(["%1"]);
    expect(h.callUser).toHaveBeenCalledTimes(2);
    await h.report("PostToolUse", "s1", agentA);
    expect(h.visits).toEqual(["s1", "s2"]);
  });

  it("follows each sender that never reports its state", async () => {
    const h = await connect({ handling: false });
    await h.ask("a", "s1");
    await h.ask("b", "s2");
    expect(h.visits).toEqual(["s1"]);
    expect(h.callUser).toHaveBeenCalledTimes(2);

    for (const visited of [["s1", "s2"], ["s1", "s2"]]) {
      h.advance(DECLINED_REQUEST_HOLD_MS);
      h.router.requestsChanged();
      await h.settle();
      expect(h.visits).toEqual(visited);
    }
  });

  it("stays with a named agent that reports no state while another one asks", async () => {
    const h = await connect({ handling: false });
    await h.ask("a", "s1", agentA);
    await h.ask("b", "s2", agentB);
    h.advance(DECLINED_REQUEST_HOLD_MS);
    h.router.requestsChanged();
    await h.settle();
    expect(h.visits).toEqual(["s1"]);

    h.advance(AGENT_WAITING_STALE_MS);
    h.router.requestsChanged();
    await h.settle();
    expect(h.visits).toEqual(["s1", "s2"]);
  });

  it("looks again by itself when the hold of a declined request ends", async () => {
    const h = await connect({ handling: false });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    await h.ask("a", "s1");
    await h.ask("b", "s2");
    h.advance(DECLINED_REQUEST_HOLD_MS);
    await vi.advanceTimersByTimeAsync(DECLINED_REQUEST_HOLD_MS);
    expect(h.visits).toEqual(["s1", "s2"]);
  });

  it("does not open the ended session of a queued declined request", async () => {
    const h = await connect({ handling: false });
    await h.report("PermissionRequest", "s1", agentA);
    await h.ask("b", "s2");
    await h.exit("s2");
    await h.report("PostToolUse", "s1", agentA);
    expect(h.visits).toEqual(["s1"]);
  });

  it("leaves a queued declined request to the user who opened another session", async () => {
    const h = await connect({ handling: false });
    await h.report("PermissionRequest", "s1", agentA);
    await h.ask("b", "s2", agentB);
    await h.openSession("s3");
    await h.report("PermissionRequest", "s2", agentB);
    expect(h.visits).toEqual(["s1", "s3"]);
  });
});

describe("toggling automatic following", () => {
  it("navigates only for requests that become current while following is on", async () => {
    const h = await connect({ follows: false });
    await h.ask("a", "s1", agentA);
    await h.ask("b", "s2", agentB);
    h.settings.follows = true;
    await h.report("PermissionRequest", "s1", agentA);
    expect(h.visits).toEqual([]);

    await h.reply("a", allow);
    expect(h.visits).toEqual(["s2"]);

    h.settings.follows = false;
    await h.reply("b", allow);
    await h.report("PermissionRequest", "s3", { ...agentA, pane: "%9" });
    expect(h.visits).toEqual(["s2"]);
  });

  it("drops a selection that was still queued when following was switched off", async () => {
    const h = await connect({ heldTmux: true });
    await h.ask("a", "s1", agentA);
    await h.ask("b", "s2", agentB);
    await h.reply("a", allow);
    h.settings.follows = false;
    h.tmux[0].answer();
    await h.settle();
    expect(h.selected()).toEqual(["%1"]);
  });
});

describe("overlapping tmux selections", () => {
  it("runs the latest selection last and drops the ones in between", async () => {
    const h = await connect({ heldTmux: true });
    await h.ask("a", "s1", agentA);
    await h.ask("b", "s2", agentB);
    await h.ask("c", "s3", { ...agentB, agentSessionId: "run-c", pane: "%3" });
    await h.reply("a", allow);
    await h.reply("b", allow);
    expect(h.visits).toEqual(["s1", "s2", "s3"]);
    expect(h.selected()).toEqual(["%1"]);

    h.tmux[0].answer();
    await h.settle();
    expect(h.selected()).toEqual(["%1", "%3"]);
  });

  it("drops a queued selection whose request has ended", async () => {
    const h = await connect({ heldTmux: true });
    await h.ask("a", "s1", agentA);
    await h.ask("b", "s2", agentB);
    await h.reply("a", allow);
    await h.reply("b", allow);
    h.tmux[0].answer();
    await h.settle();
    expect(h.selected()).toEqual(["%1"]);
  });

  it("lets an explicit window click win over a slow automatic selection", async () => {
    const h = await connect({ heldTmux: true });
    await h.ask("a", "s1", agentA);
    const opened = h.openWindow("s1", "@7");
    h.tmux[0].answer({ code: 1 });
    await h.settle();
    h.tmux[1].answer();
    expect(await opened).toBe(true);
    expect(h.selected()).toEqual(["%1", "@7"]);
    expect(h.notice()).toBeUndefined();
  });

  it("does not hold up another tmux server", async () => {
    const h = await connect({ heldTmux: true });
    await h.ask("a", "s1", agentA);
    await h.ask("b", "s2", { ...agentB, pane: "%1", tmuxServer: TMUX_B });
    await h.reply("a", allow);
    expect(h.tmux.map(({ socketPath, target }) => [socketPath, target])).toEqual([["/tmp/tmux-1000/default", "%1"], ["/tmp/tmux-1000/work", "%1"]]);
  });
});

describe("explicit navigation", () => {
  it("does not pull the user back to a request they left, nor to one that already waited", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    await h.report("PermissionRequest", "s2", agentB);
    await h.openSession("s3");
    await h.report("Notification", "s1", agentA);
    await h.report("PostToolUse", "s1", agentA);
    expect(h.visits).toEqual(["s1", "s3"]);

    await h.report("PermissionRequest", "s1", agentA);
    expect(h.visits).toEqual(["s1", "s3", "s1"]);
  });

  it("returns to a waiting agent the user left once its question is shown", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    await h.openSession("s3");
    await h.ask("a", "s1", agentA);
    expect(h.visits).toEqual(["s1", "s3", "s1"]);
    expect(h.callUser).toHaveBeenCalledTimes(1);
  });

  it("drops a queued automatic selection when the user opens another session", async () => {
    const h = await connect({ heldTmux: true });
    await h.ask("a", "s1", agentA);
    await h.ask("b", "s2", agentB);
    await h.reply("a", allow);
    await h.openSession("s3");
    h.tmux[0].answer();
    await h.settle();
    expect(h.selected()).toEqual(["%1"]);
    expect(h.shown()).toBe("s3");
  });

  it("keeps the waiting session the user opened", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    await h.report("PermissionRequest", "s2", agentB);
    await h.openSession("s2");
    await h.report("PermissionRequest", "s3", { ...agentB, agentSessionId: "run-c", pane: "%3" });
    expect(h.visits).toEqual(["s1", "s2"]);
    expect(h.selected()).toEqual(["%1"]);
  });

  it("still moves on to B after clicks inside the session of A", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    await h.report("PermissionRequest", "s2", agentB);
    await h.openSession("s1");
    await h.openWindow("s1", "@7");
    await h.report("PostToolUse", "s1", agentA);
    expect(h.visits).toEqual(["s1", "s1", "s1", "s2"]);
    expect(h.selected()).toEqual(["%1", "@7", "%2"]);
  });

  it("still promotes a queued question after the user navigated", async () => {
    const h = await connect();
    await h.ask("a", "s1", agentA);
    await h.ask("b", "s2", agentB);
    await h.openSession("s3");
    await h.reply("a", allow);
    expect(h.visits).toEqual(["s1", "s3", "s2"]);
  });

  it("opens the session and says why when the clicked window is on an unusable server", async () => {
    const unidentified = await connect();
    expect(await unidentified.openWindow("s1", "@1", "")).toBe(false);
    expect(unidentified.notice()).toBe("the tmux server could not be identified");

    const noExec = await connect({ exec: false });
    expect(await noExec.openWindow("s1", "@1")).toBe(false);
    expect(noExec.visits).toEqual(["s1"]);
    expect(noExec.notice()).toBe("this Ptys server cannot run tmux commands");
    expect([...unidentified.tmux, ...noExec.tmux]).toEqual([]);
  });
});

describe("choosing the pane", () => {
  it("prefers the pane the question names over another waiting pane of the session", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentB);
    await h.ask("a", "s1", agentA);
    expect(h.selected()).toEqual(["%2", "%1"]);
  });

  it("finds the pane of a question by its run", async () => {
    const h = await connect();
    await h.report("PreToolUse", "s1", agentA);
    await h.report("PreToolUse", "s1", { ...agentA, agentSessionId: "run-c", pane: "%3" });
    await h.ask("a", "s1", { agent: "claude-code", agentSessionId: "run-a" });
    expect(h.selected()).toEqual(["%1"]);
  });

  it("borrows the only waiting pane for a question without an origin", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    await h.report("PreToolUse", "s1", agentB);
    await h.ask("a", "s1");
    expect(h.selected()).toEqual(["%1", "%1"]);
  });

  it("selects nothing when several panes could have asked", async () => {
    const h = await connect({ follows: false });
    await h.report("PermissionRequest", "s1", agentA);
    await h.report("PermissionRequest", "s1", agentB);
    h.settings.follows = true;
    await h.ask("a", "s1");
    expect(h.visits).toEqual(["s1"]);
    expect(h.tmux).toEqual([]);
    expect(h.notice()).toBe("several agents in this session could have asked");
  });

  it("does not borrow a pane that stopped being fresh or was left on another tmux server", async () => {
    const stale = await connect({ follows: false });
    await stale.report("PermissionRequest", "s1", agentA, { at: Date.now() - AGENT_WAITING_STALE_MS - 1 });
    await vi.advanceTimersByTimeAsync(1000);
    const left = await connect({ follows: false });
    await left.report("PermissionRequest", "s1", agentA);
    await left.show("s1", TMUX_B, ["%1"]);

    for (const h of [stale, left]) {
      h.settings.follows = true;
      await h.ask("a", "s1");
      expect(h.visits).toEqual(["s1"]);
      expect(h.tmux).toEqual([]);
      expect(h.notice()).toBe("the request does not name its tmux pane");
    }
  });

  it("selects the pane as soon as a later report names it", async () => {
    const h = await connect();
    const unplaced = { agent: "claude-code", agentSessionId: "run-a" };
    await h.ask("a", "s1", unplaced);
    expect(h.notice()).toBe("the request does not name its tmux pane");
    await h.report("PermissionRequest", "s1", agentA);
    await h.report("Notification", "s1", agentA);
    expect(h.visits).toEqual(["s1"]);
    expect(h.selected()).toEqual(["%1"]);
    expect(h.notice()).toBeUndefined();
  });

  it("waits for the tmux server of an old hook to become known instead of guessing it", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", { agent: "claude-code", pane: "%1" });
    expect(h.tmux).toEqual([]);
    expect(h.notice()).toBe("the request does not name its tmux server");

    await h.show("s1", TMUX_B, ["%1"]);
    expect(h.tmux.map(({ socketPath, target }) => [socketPath, target])).toEqual([["/tmp/tmux-1000/work", "%1"]]);
    expect(h.notice()).toBeUndefined();
  });

  it("opens only the session, without a complaint, for an agent outside tmux", async () => {
    const h = await connect({ process: "claude" });
    await h.ask("a", "s1", { agent: "claude-code", agentSessionId: "run-a" });
    expect(h.visits).toEqual(["s1"]);
    expect(h.tmux).toEqual([]);
    expect(h.notice()).toBeUndefined();
  });
});

describe("a pane that cannot be selected", () => {
  it("keeps the reason of a failed click while the request the user left fades from view", async () => {
    const h = await connect();
    await h.report("PermissionRequest", "s1", agentA);
    expect(await h.openWindow("s2", "@1", "")).toBe(false);
    await h.report("PreToolUse", "s3", agentB);
    expect(h.shown()).toBe("s2");
    expect(h.notice()).toBe("the tmux server could not be identified");
  });

  it("says that the selected pane is in a tmux session this one does not show, until it does", async () => {
    const h = await connect();
    await h.ask("a", "s1", agentA);
    expect(h.notice()).toBeUndefined();
    await h.show("s1", TMUX_A, ["%5"]);
    expect(h.notice()).toBe("the agent's pane may belong to another tmux session");
    expect(h.saysTmuxSwitched()).toBe(true);
    await h.show("s1", TMUX_A, ["%1", "%5"]);
    expect(h.notice()).toBeUndefined();
    expect(h.selected()).toEqual(["%1"]);
  });

  it("opens the session without exec and says why", async () => {
    const h = await connect({ exec: false });
    await h.ask("a", "s1", agentA);
    expect(h.visits).toEqual(["s1"]);
    expect(h.tmux).toEqual([]);
    expect(h.notice()).toBe("this Ptys server cannot run tmux commands");
  });

  it("does not touch the server of the agent while the session shows another one", async () => {
    const h = await connect();
    await h.show("s1", TMUX_B, ["%1"]);
    await h.ask("a", "s1", agentA);
    expect(h.visits).toEqual(["s1"]);
    expect(h.tmux).toEqual([]);
    expect(h.notice()).toBe("the agent runs in another tmux server than this session shows");
  });

  it.each([
    ["the pane is gone", { code: 1 }, "that pane or window no longer exists"],
    ["another tmux server answers", { stdout: "999\n" }, "that tmux server is no longer running"],
    ["tmux is not running", { code: 1, stdout: "" }, "tmux did not answer"],
  ])("says so when %s, and clears it with the request", async (_, response, reason) => {
    const h = await connect({ heldTmux: true });
    await h.ask("a", "s1", agentA);
    h.tmux[0].answer(response);
    await h.settle();
    expect(h.visits).toEqual(["s1"]);
    expect(h.notice()).toBe(reason);

    await h.reply("a", allow);
    expect(h.notice()).toBeUndefined();
  });
});
