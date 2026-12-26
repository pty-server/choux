import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "@pty-server/protocol";
import { ApiError, createApiClient } from "../transport/api";
import { resetDbMemo } from "../storage/db";
import { AGENT_WAITING_STALE_MS } from "./agentState";
import { sessionStateKey, unidentifiedPaneKey } from "../../registry/agentStateKey";
import { createServerRegistry } from "./serverRegistry.svelte";
import { addServer, putServer, tokenStore } from "../storage/serverConfigStore";
import { resetIndexedDB } from "../storage/setup";
import type { EventSocket, ReportDelivery } from "../transport/events";

type Client = ReturnType<typeof createApiClient>;

/** A `Client` whose methods keep their vitest mock surface (`mockResolvedValueOnce` etc). */
type MockClient = Client & {
  [K in "getSessions" | "getWorkspaces" | "getInfo" | "createWorkspace" | "createSession"]: ReturnType<typeof vi.fn>;
};

class MockEventSocket implements EventSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  closed = false;
  sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }
}

function resetState(): void {
  resetIndexedDB();
  resetDbMemo();
}

function clientWith(options: {
  sessions?: unknown[];
  workspaces?: unknown[];
  protocol?: number;
  getInfo?: ReturnType<typeof vi.fn>;
} = {}): MockClient {
  return {
    getSessions: vi.fn().mockResolvedValue(options.sessions ?? []),
    getWorkspaces: vi.fn().mockResolvedValue(options.workspaces ?? []),
    getInfo: options.getInfo ?? vi.fn().mockResolvedValue({ protocol: options.protocol ?? PROTOCOL_VERSION }),
    createWorkspace: vi.fn(),
    createSession: vi.fn(),
  } as unknown as MockClient;
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await Promise.resolve();
}

beforeEach(() => {
  // Only fake setInterval/clearInterval - the sole timer APIs the registry's
  // poll loop uses. Faking setTimeout too would also stall fake-indexeddb's
  // internal request scheduling (it uses setTimeout to dispatch success/error
  // events), which never gets its own timers advanced here - that hangs
  // every await on a DB call forever.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  resetState();
});

afterEach(() => {
  vi.useRealTimers();
  resetState();
});

describe("server registry status", () => {
  it("connects an explicitly no-auth server without reading a credential", async () => {
    const client = clientWith();
    const registry = createServerRegistry({ createClient: () => client, pollIntervalMs: 1000 });

    const conn = await registry.addServer({ url: "http://127.0.0.1:7801", auth: "none" });
    await settle();

    expect(registry.get(conn.config.id)?.status).toBe("online");
    expect(client.getInfo).toHaveBeenCalledTimes(1);
  });

  it("derives online and version-mismatch status from the protocol", async () => {
    const matching = clientWith();
    const mismatched = clientWith({ protocol: PROTOCOL_VERSION + 1 });
    const createClient = vi.fn()
      .mockReturnValueOnce(matching)
      .mockReturnValueOnce(mismatched);
    const registry = createServerRegistry({ createClient, pollIntervalMs: 1000 });

    const first = await registry.addServer({ url: "http://one.test", token: "one" });
    const second = await registry.addServer({ url: "http://two.test", token: "two" });
    await settle();

    expect(registry.get(first.config.id)?.status).toBe("online");
    expect(registry.get(second.config.id)?.status).toBe("version-mismatch");
  });

  it("derives unauthorized and offline status from poll failures", async () => {
    const unauthorized = clientWith({ getInfo: vi.fn().mockRejectedValue(new ApiError("nope", 401)) });
    const offline = clientWith({ getInfo: vi.fn().mockRejectedValue(new Error("network")) });
    const createClient = vi.fn()
      .mockReturnValueOnce(unauthorized)
      .mockReturnValueOnce(offline);
    const registry = createServerRegistry({ createClient, pollIntervalMs: 1000 });

    const first = await registry.addServer({ url: "http://one.test", token: "one" });
    const second = await registry.addServer({ url: "http://two.test", token: "two" });
    await settle();

    expect(registry.get(first.config.id)?.status).toBe("unauthorized");
    expect(registry.get(second.config.id)?.status).toBe("offline");
    expect(registry.get(first.config.id)?.connectionError).toBe("Authentication failed (401 Unauthorized). Check the server token.");
    expect(registry.get(second.config.id)?.connectionError).toBe("network");
  });
});

describe("server registry protocol gate", () => {
  const recordingSockets = (): { sockets: MockEventSocket[]; createEventSocket: () => MockEventSocket } => {
    const sockets: MockEventSocket[] = [];
    return {
      sockets,
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
    };
  };

  it("opens the event stream only once a poll reports a compatible protocol", async () => {
    let resolveInfo: (info: unknown) => void = () => {};
    const getInfo = vi.fn()
      .mockResolvedValue({ protocol: PROTOCOL_VERSION })
      .mockReturnValueOnce(new Promise((resolve) => { resolveInfo = resolve; }));
    const { sockets, createEventSocket } = recordingSockets();
    const registry = createServerRegistry({ createClient: () => clientWith({ getInfo }), createEventSocket, pollIntervalMs: 1000 });

    await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    expect(sockets).toHaveLength(0);

    resolveInfo({ protocol: PROTOCOL_VERSION });
    await settle();
    expect(sockets).toHaveLength(1);
  });

  it("never opens the event stream for a server with an incompatible protocol", async () => {
    const { sockets, createEventSocket } = recordingSockets();
    const registry = createServerRegistry({
      createClient: () => clientWith({ protocol: PROTOCOL_VERSION + 1 }),
      createEventSocket,
      pollIntervalMs: 1000,
    });

    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();

    expect(registry.get(conn.config.id)?.status).toBe("version-mismatch");
    expect(sockets).toHaveLength(0);
  });

  it("closes the event stream while the protocol is incompatible and reopens it once compatible", async () => {
    const getInfo = vi.fn().mockResolvedValue({ protocol: PROTOCOL_VERSION });
    const { sockets, createEventSocket } = recordingSockets();
    const registry = createServerRegistry({ createClient: () => clientWith({ getInfo }), createEventSocket, pollIntervalMs: 1000 });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();

    getInfo.mockResolvedValueOnce({ protocol: PROTOCOL_VERSION + 1 });
    registry.refresh(conn.config.id);
    await settle();
    expect(registry.get(conn.config.id)?.status).toBe("version-mismatch");
    expect(sockets.map((socket) => socket.closed)).toEqual([true]);

    registry.refresh(conn.config.id);
    await settle();
    expect(registry.get(conn.config.id)?.status).toBe("online");
    expect(sockets.map((socket) => socket.closed)).toEqual([true, false]);
  });

  it("keeps the event stream through a failed poll", async () => {
    const getInfo = vi.fn().mockResolvedValue({ protocol: PROTOCOL_VERSION });
    const { sockets, createEventSocket } = recordingSockets();
    const registry = createServerRegistry({ createClient: () => clientWith({ getInfo }), createEventSocket, pollIntervalMs: 1000 });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();

    getInfo.mockRejectedValueOnce(new Error("network"));
    registry.refresh(conn.config.id);
    await settle();

    expect(registry.get(conn.config.id)?.status).toBe("offline");
    expect(sockets.map((socket) => socket.closed)).toEqual([false]);
  });

  it("refuses exec on a server last seen with an incompatible protocol, even while it is offline", async () => {
    const getInfo = vi.fn().mockResolvedValue({ protocol: PROTOCOL_VERSION + 1 });
    const client = Object.assign(clientWith({ getInfo }), { execSession: vi.fn() });
    const registry = createServerRegistry({ createClient: () => client, pollIntervalMs: 1000 });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    await expect(registry.execSession(conn.config.id, "session-1", { cmd: "true" })).rejects.toThrow("Upgrade Choux.");

    getInfo.mockRejectedValueOnce(new Error("network"));
    registry.refresh(conn.config.id);
    await settle();

    expect(registry.get(conn.config.id)?.status).toBe("offline");
    await expect(registry.execSession(conn.config.id, "session-1", { cmd: "true" })).rejects.toThrow("Upgrade Choux.");
    expect(client.execSession).not.toHaveBeenCalled();
  });

  it("closes the event stream when info reports an incompatible protocol while another request fails", async () => {
    const getInfo = vi.fn().mockResolvedValue({ protocol: PROTOCOL_VERSION });
    const client = clientWith({ getInfo });
    const { sockets, createEventSocket } = recordingSockets();
    const registry = createServerRegistry({ createClient: () => client, createEventSocket, pollIntervalMs: 1000 });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();

    client.getSessions.mockRejectedValueOnce(new Error("not found"));
    getInfo.mockResolvedValueOnce({ protocol: PROTOCOL_VERSION + 1 });
    registry.refresh(conn.config.id);
    await settle();

    expect(registry.get(conn.config.id)?.status).toBe("offline");
    expect(sockets.map((socket) => socket.closed)).toEqual([true]);
  });

  it("withdraws the server's questions when its event stream closes for an incompatible protocol", async () => {
    const getInfo = vi.fn().mockResolvedValue({ protocol: PROTOCOL_VERSION });
    const { sockets, createEventSocket } = recordingSockets();
    const registry = createServerRegistry({ createClient: () => clientWith({ getInfo }), createEventSocket, pollIntervalMs: 1000 });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    sockets[0]?.onmessage?.({
      data: JSON.stringify({
        t: "event",
        requestId: "question-1",
        ttl: 0,
        event: { sessionId: "session-1", type: "choux.question", data: { message: "Write a file?", options: [{ id: "allow", label: "Allow" }] } },
      }),
    });
    expect(registry.pendingQuestions).toHaveLength(1);

    getInfo.mockResolvedValueOnce({ protocol: PROTOCOL_VERSION + 1 });
    registry.refresh(conn.config.id);
    await settle();

    expect(registry.pendingQuestions).toHaveLength(0);
  });
});

describe("server registry polling", () => {
  it("refreshes immediately and preserves last-good data after a transient failure", async () => {
    const client = clientWith({ sessions: [{ id: "old" }], workspaces: [{ id: "old-workspace" }] });
    const registry = createServerRegistry({ createClient: () => client, pollIntervalMs: 1000 });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();

    client.getSessions.mockResolvedValueOnce([{ id: "new" }]);
    client.getWorkspaces.mockResolvedValueOnce([{ id: "new-workspace" }]);
    registry.refresh(conn.config.id);
    await settle();
    expect(registry.get(conn.config.id)?.sessions).toEqual([{ id: "new" }]);
    expect(registry.get(conn.config.id)?.workspaces).toEqual([{ id: "new-workspace" }]);

    client.getInfo.mockRejectedValueOnce(new Error("dropped"));
    registry.refresh(conn.config.id);
    await settle();
    expect(registry.get(conn.config.id)?.status).toBe("offline");
    expect(registry.get(conn.config.id)?.sessions).toEqual([{ id: "new" }]);
    expect(registry.get(conn.config.id)?.workspaces).toEqual([{ id: "new-workspace" }]);
  });

  it("does not overlap polls", async () => {
    let resolveInfo: ((value: { protocol: number }) => void) | undefined;
    const getInfo = vi.fn(() => new Promise<{ protocol: number }>((resolve) => {
      resolveInfo = resolve;
    }));
    const client = clientWith({ getInfo });
    const registry = createServerRegistry({ createClient: () => client, pollIntervalMs: 1000 });
    await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();

    await vi.advanceTimersByTimeAsync(1000);
    expect(client.getSessions).toHaveBeenCalledTimes(1);
    expect(client.getWorkspaces).toHaveBeenCalledTimes(1);
    expect(getInfo).toHaveBeenCalledTimes(1);

    resolveInfo?.({ protocol: PROTOCOL_VERSION });
    await settle();
  });

  it("serves a refresh that arrives while a poll is in flight", async () => {
    let resolveInfo: ((value: { protocol: number }) => void) | undefined;
    const getInfo = vi.fn(() => new Promise<{ protocol: number }>((resolve) => {
      resolveInfo = resolve;
    }));
    const client = clientWith({ getInfo });
    const registry = createServerRegistry({ createClient: () => client, pollIntervalMs: 1000 });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();

    registry.refresh(conn.config.id);
    await settle();
    expect(client.getSessions).toHaveBeenCalledTimes(1);

    client.getSessions.mockResolvedValueOnce([{ id: "created" }]);
    client.getWorkspaces.mockResolvedValueOnce([{ id: "created-workspace" }]);
    const pending = resolveInfo;
    pending?.({ protocol: PROTOCOL_VERSION });
    await settle();
    resolveInfo?.({ protocol: PROTOCOL_VERSION });
    await settle();

    expect(client.getSessions).toHaveBeenCalledTimes(2);
    expect(registry.get(conn.config.id)?.sessions).toEqual([{ id: "created" }]);
    expect(registry.get(conn.config.id)?.workspaces).toEqual([{ id: "created-workspace" }]);
  });
});

describe("server registry event stream", () => {
  const ask = (requestId: string, agentSessionId: string, toolUseId: string): string => JSON.stringify({
    t: "event",
    requestId,
    ttl: 0,
    event: {
      sessionId: "session-1",
      type: "choux.question",
      data: {
        message: "Write a file?",
        options: [{ id: "allow", label: "Allow" }],
        origin: { agent: "claude-code", agentSessionId, tool: "Write", toolUseId },
      },
    },
  });

  const agentState = (event: string, agentSessionId: string, toolUseId: string | undefined): string => JSON.stringify({
    t: "event",
    event: {
      sessionId: "session-1",
      type: "choux.agent.state",
      data: {
        agent: "claude-code",
        event,
        at: Date.now(),
        agentSessionId,
        ...(toolUseId === undefined ? {} : { toolUseId, tool: "Write" }),
      },
    },
  });

  it("queues Ptys questions globally and replies with an option or note", async () => {
    const sockets: MockEventSocket[] = [];
    const onAttention = vi.fn();
    const client = clientWith({ sessions: [{ id: "session-1", name: "Agent" }, { id: "session-2", name: "Build" }] });
    const registry = createServerRegistry({
      createClient: () => client,
      onAttention,
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    const conn = await registry.addServer({ url: "http://one.test", token: "one", label: "Local" });
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");
    socket.readyState = 1;

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "request-1",
      ttl: 0,
      event: {
        sessionId: "session-1",
        type: "choux.question",
        data: { message: "Allow changes?", options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }] },
      },
    }) });
    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "request-2",
      ttl: 0,
      event: {
        sessionId: "session-2",
        type: "choux.question",
        data: { message: "Run tests?", options: [{ id: "yes", label: "Yes" }] },
      },
    }) });

    expect(registry.pendingQuestions.map((question) => question.message)).toEqual(["Allow changes?", "Run tests?"]);
    expect(registry.pendingQuestions[0]).toMatchObject({ serverId: conn.config.id, serverLabel: "Local", sessionLabel: "Agent", notes: true });
    expect(onAttention).toHaveBeenCalledTimes(1);
    expect(await registry.answerQuestion(`${conn.config.id}:request-1`, { answer: "allow", note: "Only this file" })).toEqual({ ok: true });
    expect(await registry.answerQuestion(`${conn.config.id}:request-2`, { cancelled: true })).toEqual({ ok: true });
    expect(registry.pendingQuestions).toEqual([]);
    expect(socket.sent.map((message) => JSON.parse(message))).toEqual([
      {
        t: "event.reply",
        requestId: "request-1",
        event: { type: "choux.question.answer", data: { answer: "allow", note: "Only this file" } },
      },
      {
        t: "event.reply",
        requestId: "request-2",
        event: { type: "choux.question.answer", data: { cancelled: true } },
      },
    ]);
  });

  it("carries the note preference and rejects a non-boolean one", async () => {
    const sockets: MockEventSocket[] = [];
    const client = clientWith({ sessions: [{ id: "session-1", name: "Agent" }] });
    const registry = createServerRegistry({
      createClient: () => client,
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    await registry.addServer({ url: "http://one.test", token: "one", label: "Local" });
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");
    socket.readyState = 1;

    const question = (requestId: string, notes: unknown): string => JSON.stringify({
      t: "event",
      requestId,
      ttl: 0,
      event: {
        sessionId: "session-1",
        type: "choux.question",
        data: { message: "Allow changes?", options: [{ id: "allow", label: "Allow" }], ...(notes === undefined ? {} : { notes }) },
      },
    });

    socket.onmessage?.({ data: question("request-1", false) });
    socket.onmessage?.({ data: question("request-2", "yes") });

    expect(registry.pendingQuestions.map((pending) => pending.notes)).toEqual([false]);
  });

  it("keeps option previews and rejects a question whose preview is not text", async () => {
    const sockets: MockEventSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => clientWith({ sessions: [{ id: "session-1", name: "Agent" }] }),
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    await registry.addServer({ url: "http://one.test", token: "one", label: "Local" });
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");
    socket.readyState = 1;

    const question = (requestId: string, preview: unknown): string => JSON.stringify({
      t: "event",
      requestId,
      ttl: 0,
      event: {
        sessionId: "session-1",
        type: "choux.question",
        data: { message: "Which fix?", options: [{ id: "choice-0", label: "Server side", preview }] },
      },
    });

    socket.onmessage?.({ data: question("request-1", "boot();\nrun();") });
    socket.onmessage?.({ data: question("request-2", 7) });

    expect(registry.pendingQuestions.map((pending) => pending.options)).toEqual([
      [{ id: "choice-0", label: "Server side", preview: "boot();\nrun();" }],
    ]);
  });

  it("keeps command blocks and drops the ones it cannot draw", async () => {
    const sockets: MockEventSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => clientWith({ sessions: [{ id: "session-1", name: "Agent" }] }),
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    await registry.addServer({ url: "http://one.test", token: "one", label: "Local" });
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");
    socket.readyState = 1;

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "request-1",
      ttl: 0,
      event: {
        sessionId: "session-1",
        type: "choux.question",
        data: {
          message: "Run a command?",
          options: [{ id: "allow", label: "Allow" }],
          blocks: [
            { kind: "command", command: "npm test", cwd: "/w", badges: ["sandbox disabled", 7] },
            { kind: "fields", title: "Read a file", fields: [{ label: "File", value: "/w/a.ts" }, { label: "Range", value: "" }, { label: 4, value: "x" }] },
            { kind: "diff", path: "/w/a.ts", before: "one", after: "two", badges: ["every occurrence"] },
            { kind: "diff", before: "", after: "" },
            { kind: "command", command: "" },
            { kind: "fields", fields: [] },
            { kind: "patch", patch: "@@" },
            "npm test",
          ],
        },
      },
    }) });

    expect(registry.pendingQuestions[0]?.blocks).toEqual([
      { kind: "command", command: "npm test", cwd: "/w", badges: ["sandbox disabled"] },
      { kind: "fields", title: "Read a file", fields: [{ label: "File", value: "/w/a.ts" }] },
      { kind: "diff", path: "/w/a.ts", before: "one", after: "two", badges: ["every occurrence"] },
    ]);
  });

  it("withdraws a question once its own agent run reports it moved on", async () => {
    const sockets: MockEventSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => clientWith({ sessions: [{ id: "session-1", name: "Agent" }] }),
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    await registry.addServer({ url: "http://one.test", token: "one", label: "Local" });
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");
    socket.readyState = 1;

    socket.onmessage?.({ data: ask("request-1", "agent-a", "call-1") });
    socket.onmessage?.({ data: ask("request-2", "agent-b", "call-2") });
    socket.onmessage?.({ data: agentState("PermissionRequest", "agent-a", "call-1") });
    expect(registry.pendingQuestions).toHaveLength(2);

    socket.onmessage?.({ data: agentState("PostToolUse", "agent-a", "call-1") });

    expect(registry.pendingQuestions.map((question) => question.origin?.agentSessionId)).toEqual(["agent-b"]);
    expect(socket.sent.map((message) => JSON.parse(message))).toEqual([
      {
        t: "event.reply",
        requestId: "request-1",
        event: { type: "choux.question.answer", data: { cancelled: true } },
      },
    ]);
  });

  it("stores the identity fields and settles the one permission an approval names", async () => {
    const sockets: MockEventSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => clientWith({ sessions: [{ id: "session-1", name: "Agent" }] }),
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    const conn = await registry.addServer({ url: "http://one.test", token: "one", label: "Local" });
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");
    socket.readyState = 1;
    const identity = { agent: "opencode", agentSessionId: "ses_1", permissionId: "per_1", pane: "%3", tmuxServer: "/tmp/a,1" };
    const question = (requestId: string, origin: Record<string, unknown>): { data: string } => ({
      data: JSON.stringify({
        t: "event",
        requestId,
        ttl: 0,
        event: { sessionId: "session-1", type: "choux.question", data: { message: "Run?", options: [{ id: "allow", label: "Allow" }], origin } },
      }),
    });

    socket.onmessage?.(question("request-1", { ...identity, at: 5 }));
    socket.onmessage?.(question("request-2", { ...identity, permissionId: 7, at: "5" }));
    socket.onmessage?.({
      data: JSON.stringify({
        t: "event",
        event: {
          sessionId: "session-1",
          type: "choux.agent.state",
          data: { ...identity, event: "PreToolUse", at: Date.now(), permissionDecision: "approved" },
        },
      }),
    });

    expect(registry.pendingQuestions.map((pending) => pending.origin)).toEqual([
      { ...identity, permissionId: undefined, at: undefined },
    ]);
    expect(socket.sent.map((message) => JSON.parse(message).requestId)).toEqual(["request-1"]);
    expect(Object.values(registry.get(conn.config.id)?.agentStates ?? {})).toMatchObject([{ pane: "%3", tmuxServer: "/tmp/a,1" }]);
  });

  it("keeps a queued question when the same agent run starts its next tool call", async () => {
    const sockets: MockEventSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => clientWith({ sessions: [{ id: "session-1", name: "Agent" }] }),
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    await registry.addServer({ url: "http://one.test", token: "one", label: "Local" });
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");
    socket.readyState = 1;

    socket.onmessage?.({ data: agentState("PreToolUse", "agent-a", "call-1") });
    socket.onmessage?.({ data: agentState("PermissionRequest", "agent-a", "call-1") });
    socket.onmessage?.({ data: ask("request-1", "agent-a", "call-1") });
    socket.onmessage?.({ data: agentState("PreToolUse", "agent-a", "call-2") });
    socket.onmessage?.({ data: agentState("PermissionRequest", "agent-a", "call-2") });
    socket.onmessage?.({ data: ask("request-2", "agent-a", "call-2") });

    expect(registry.pendingQuestions.map((question) => question.origin?.toolUseId)).toEqual(["call-1", "call-2"]);
    expect(socket.sent).toEqual([]);
  });

  it("removes question requests when their session exits", async () => {
    const sockets: MockEventSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => clientWith(),
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "request-1",
      ttl: 0,
      event: { sessionId: "session-1", type: "choux.question", data: { message: "Continue?", options: [{ id: "yes", label: "Yes" }] } },
    }) });
    expect(registry.pendingQuestions).toHaveLength(1);
    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-1", type: "session.exited", data: { code: 0, at: 1 } },
    }) });
    expect(registry.pendingQuestions).toEqual([]);
    await registry.removeServer(conn.config.id);
  });

  it("expires finite-TTL questions from the queue", async () => {
    const sockets: MockEventSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => clientWith(),
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "request-1",
      ttl: 0.01,
      event: { sessionId: "session-1", type: "choux.question", data: { message: "Continue?", options: [{ id: "yes", label: "Yes" }] } },
    }) });
    expect(registry.pendingQuestions).toHaveLength(1);
    expect(registry.pendingQuestions[0]?.ttlMs).toBe(10);
    expect(registry.pendingQuestions[0]?.expiresAt).toBeGreaterThan(Date.now());
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(registry.pendingQuestions).toEqual([]);
  });

  it("applies terminal titles and session renames from a server event stream", async () => {
    const sockets: MockEventSocket[] = [];
    const client = clientWith({ sessions: [{ id: "session-1", name: "original" }] });
    const registry = createServerRegistry({
      createClient: () => client,
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-1", type: "session.title", data: { title: "build logs" } },
    }) });
    expect(registry.get(conn.config.id)?.terminalTitles).toEqual({ "session-1": "build logs" });

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-1", type: "session.updated", data: { name: "renamed" } },
    }) });
    expect(registry.get(conn.config.id)?.sessions[0]?.name).toBe("renamed");

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-1", type: "session.updated", data: { workspaceId: "workspace-2" } },
    }) });
    expect(registry.get(conn.config.id)?.sessions[0]).toMatchObject({ name: "renamed", workspaceId: "workspace-2" });

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: {
        sessionId: "session-2",
        type: "session.created",
        data: {
          id: "session-2",
          workspaceId: "workspace-1",
          cmd: "sh",
          args: [],
          env: {},
          cols: 80,
          rows: 24,
          createdAt: 10,
        },
      },
    }) });
    expect(registry.get(conn.config.id)?.sessions.map((session) => session.id)).toEqual(["session-1", "session-2"]);

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-2", type: "session.exited", data: { code: 0, at: 20 } },
    }) });
    expect(registry.get(conn.config.id)?.sessions[1]?.exited).toEqual({ code: 0, at: 20 });

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-1", type: "session.title", data: { title: "" } },
    }) });
    expect(registry.get(conn.config.id)?.terminalTitles).toEqual({});
  });

  it("replaces a session's endpoints from the event stream and ignores malformed lists", async () => {
    const sockets: MockEventSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => clientWith({ sessions: [{ id: "session-1" }] }),
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");
    const endpoints = [
      { port: 5173, bind: ["::"], url: "http://localhost:5173/", source: "output", firstSeen: 1 },
      { port: 24678, bind: ["127.0.0.1"], source: "socket", firstSeen: 2 },
    ];

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-1", type: "session.endpoints", data: { endpoints } },
    }) });
    expect(registry.get(conn.config.id)?.sessions[0]?.endpoints).toEqual(endpoints);

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-1", type: "session.endpoints", data: { endpoints: [{ port: "5173" }] } },
    }) });
    expect(registry.get(conn.config.id)?.sessions[0]?.endpoints).toEqual(endpoints);

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-1", type: "session.endpoints", data: { endpoints: [] } },
    }) });
    expect(registry.get(conn.config.id)?.sessions[0]?.endpoints).toEqual([]);
    await registry.removeServer(conn.config.id);
  });

  it("keeps an event-applied rename when an older poll finishes later", async () => {
    let resolveStaleSessions: ((sessions: unknown[]) => void) | undefined;
    const sockets: MockEventSocket[] = [];
    const client = clientWith({ sessions: [{ id: "session-1", name: "original" }] });
    const getSessions = client.getSessions as unknown as ReturnType<typeof vi.fn>;
    getSessions.mockImplementationOnce(() => Promise.resolve([{ id: "session-1", name: "original" }]))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveStaleSessions = resolve; }));
    const registry = createServerRegistry({
      createClient: () => client,
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    registry.refresh(conn.config.id);
    await settle();

    sockets[0]?.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-1", type: "session.updated", data: { name: "renamed" } },
    }) });
    resolveStaleSessions?.([{ id: "session-1", name: "original" }]);
    await settle();

    expect(registry.get(conn.config.id)?.sessions[0]?.name).toBe("renamed");
  });
});

describe("server registry ensureServer", () => {
  it("keeps two local instances apart even though they share one server identity", async () => {
    const registry = createServerRegistry({ createClient: () => clientWith(), pollIntervalMs: 1000 });
    const local = (instance: string) => ({
      url: `http://${instance}.ptys.local`,
      transport: { kind: "local", instance } as const,
      auth: "none" as const,
      serverId: "same-home",
    });

    const first = await registry.ensureServer(local("default"));
    const second = await registry.ensureServer(local("work"));
    const again = await registry.ensureServer(local("work"));

    expect(second.config.id).not.toBe(first.config.id);
    expect(again.config.id).toBe(second.config.id);
    expect(registry.servers).toHaveLength(2);
  });

  it("does not merge a local instance into a URL server with the same server identity", async () => {
    const registry = createServerRegistry({ createClient: () => clientWith(), pollIntervalMs: 1000 });
    await registry.addServer({ url: "http://127.0.0.1:7801", auth: "none", serverId: "same-home" });

    await registry.ensureServer({ url: "http://default.ptys.local", transport: { kind: "local", instance: "default" }, serverId: "same-home" });
    const byUrl = await registry.ensureServer({ url: "http://127.0.0.1:7801/", auth: "none" });

    expect(registry.servers).toHaveLength(2);
    expect(byUrl.config.transport).toBeUndefined();
  });
});

describe("server registry event reconciliation", () => {
  it("polls as soon as the event stream reconnects", async () => {
    const sockets: MockEventSocket[] = [];
    const client = clientWith();
    const registry = createServerRegistry({
      createClient: () => client,
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 60_000,
    });
    await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    sockets[0]?.onopen?.();
    expect(client.getSessions).toHaveBeenCalledTimes(1);

    sockets[0]?.onclose?.({ code: 1006, reason: "dropped" });
    await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 2000 });
    sockets[1]?.onopen?.();
    await settle();

    expect(client.getSessions).toHaveBeenCalledTimes(2);
  });
});

describe("server registry lifecycle", () => {
  it("hydrates one controller per stored server", async () => {
    await addServer({ url: "http://one.test", token: "one" });
    await addServer({ url: "http://two.test", token: "two" });
    const createClient = vi.fn(() => clientWith());
    const registry = createServerRegistry({ createClient, pollIntervalMs: 1000 });

    await registry.load();
    await settle();

    expect(registry.servers).toHaveLength(2);
    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it("adds and removes controllers and deletes removed tokens", async () => {
    const client = clientWith();
    const registry = createServerRegistry({ createClient: () => client, pollIntervalMs: 1000 });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    expect(registry.servers).toHaveLength(1);
    expect(client.getInfo).toHaveBeenCalledTimes(1);

    await registry.removeServer(conn.config.id);
    await vi.advanceTimersByTimeAsync(1000);
    expect(registry.servers).toHaveLength(0);
    expect(await tokenStore.get(conn.config.tokenRef)).toBeUndefined();
    expect(client.getInfo).toHaveBeenCalledTimes(1);
  });

  it("closes the event stream when a server is removed", async () => {
    const sockets: MockEventSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => clientWith(),
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();

    await registry.removeServer(conn.config.id);
    expect(sockets[0]?.closed).toBe(true);
  });

  it("updates label/accent in place without reconnecting", async () => {
    const client = clientWith();
    const createClient = vi.fn(() => client);
    const registry = createServerRegistry({ createClient, pollIntervalMs: 1000 });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    expect(createClient).toHaveBeenCalledTimes(1);

    await registry.updateServer(conn.config.id, { label: "Renamed", accent: "#123456" });
    await settle();

    expect(registry.get(conn.config.id)?.config.label).toBe("Renamed");
    expect(registry.get(conn.config.id)?.config.accent).toBe("#123456");
    // No url/token change -> no reconnect, same client instance reused.
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it("reconnects when the url changes and preserves the token", async () => {
    const client = clientWith();
    const createClient = vi.fn(() => client);
    const registry = createServerRegistry({ createClient, pollIntervalMs: 1000 });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await settle();
    expect(createClient).toHaveBeenCalledTimes(1);
    const tokenRef = conn.config.tokenRef;

    await registry.updateServer(conn.config.id, { url: "http://one-new.test" });
    await settle();

    expect(registry.get(conn.config.id)?.config.url).toBe("http://one-new.test");
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(await tokenStore.get(tokenRef)).toBe("one");
  });

  it("reconnects and overwrites the token when a new token is provided, keeping unspecified fields", async () => {
    const client = clientWith();
    const createClient = vi.fn(() => client);
    const registry = createServerRegistry({ createClient, pollIntervalMs: 1000 });
    const conn = await registry.addServer({ url: "http://one.test", token: "one", label: "Original" });
    await settle();
    const tokenRef = conn.config.tokenRef;

    await registry.updateServer(conn.config.id, { token: "brand-new-token" });
    await settle();

    expect(await tokenStore.get(tokenRef)).toBe("brand-new-token");
    expect(registry.get(conn.config.id)?.config.label).toBe("Original");
    expect(registry.get(conn.config.id)?.config.url).toBe("http://one.test");
    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it("retains the new transport and releases the old one when a native transport changes", async () => {
    const createClient = vi.fn(() => clientWith());
    const retainNative = vi.fn().mockResolvedValue(undefined);
    const releaseNative = vi.fn();
    const registry = createServerRegistry({ createClient, retainNative, releaseNative, pollIntervalMs: 1000 });
    const transport = { kind: "ssh", host: "box", instance: "default" } as const;
    const conn = await registry.addServer({ url: "", transport });
    await settle();
    expect(retainNative).toHaveBeenCalledWith(transport);

    await registry.updateServer(conn.config.id, { label: "Box", transport: { ...transport } });
    await settle();
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(releaseNative).not.toHaveBeenCalled();

    await registry.updateServer(conn.config.id, { transport: { ...transport, nodeBin: "/opt/node/bin" } });
    await settle();
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(createClient).toHaveBeenLastCalledWith({
      baseUrl: "http://default.ptys.local",
      token: undefined,
      native: { ...transport, nodeBin: "/opt/node/bin" },
    });
    expect(releaseNative).toHaveBeenCalledTimes(1);
    expect(releaseNative).toHaveBeenCalledWith(transport);
    expect(retainNative).toHaveBeenLastCalledWith({ ...transport, nodeBin: "/opt/node/bin" });
  });

  it("releases the transport of a removed native server", async () => {
    const releaseNative = vi.fn();
    const registry = createServerRegistry({ createClient: () => clientWith(), releaseNative, pollIntervalMs: 1000 });
    const transport = { kind: "ssh", host: "box", instance: "default" } as const;
    const conn = await registry.addServer({ url: "", transport });
    await settle();

    await registry.removeServer(conn.config.id);

    expect(releaseNative).toHaveBeenCalledTimes(1);
    expect(releaseNative).toHaveBeenCalledWith(transport);
  });

  it("gives back a transport whose retain finished only after the server was removed", async () => {
    let finishRetain: () => void = () => {};
    const retainNative = vi.fn(() => new Promise<void>((resolve) => { finishRetain = resolve; }));
    const releaseNative = vi.fn();
    const createClient = vi.fn(() => clientWith());
    const registry = createServerRegistry({ createClient, retainNative, releaseNative, pollIntervalMs: 1000 });
    const transport = { kind: "ssh", host: "box", instance: "default" } as const;
    const conn = await registry.addServer({ url: "", transport });

    await registry.removeServer(conn.config.id);
    expect(releaseNative).not.toHaveBeenCalled();
    finishRetain();
    await settle();

    expect(releaseNative).toHaveBeenCalledTimes(1);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("shows a stored server with invalid connection settings without connecting to it", async () => {
    await putServer({ id: "broken", label: "Broken", accent: "#000000", url: "http://x.ptys.local", tokenRef: "broken", transport: { kind: "ssh", host: "-oProxyCommand=x", instance: "default" } } as never);
    const createClient = vi.fn(() => clientWith());
    const retainNative = vi.fn().mockResolvedValue(undefined);
    const registry = createServerRegistry({ createClient, retainNative, pollIntervalMs: 1000 });

    await registry.load();
    await vi.advanceTimersByTimeAsync(1000);

    const conn = registry.get("broken");
    expect(conn?.status).toBe("offline");
    expect(conn?.connectionError).toMatch(/^Invalid connection settings: .*SSH host/);
    expect(createClient).not.toHaveBeenCalled();
    expect(retainNative).not.toHaveBeenCalled();
    await expect(registry.execSession("broken", "s1", { cmd: "true" })).rejects.toThrow("not connected");
  });

  it("connects a stored server once its invalid settings are repaired, even to an equal-looking transport", async () => {
    await putServer({ id: "repair", label: "Box", accent: "#000000", url: "http://default.ptys.local", tokenRef: "repair", transport: { kind: "ssh", host: "box", instance: "default", nodeBin: "" } } as never);
    const createClient = vi.fn(() => clientWith());
    const registry = createServerRegistry({ createClient, pollIntervalMs: 1000 });
    await registry.load();
    await settle();
    expect(registry.get("repair")?.status).toBe("offline");

    await registry.updateServer("repair", { label: "Box", transport: { kind: "ssh", host: "box", instance: "default" } });
    await settle();

    expect(createClient).toHaveBeenCalledTimes(1);
    expect(registry.get("repair")?.status).toBe("online");
    expect(registry.get("repair")?.connectionError).toBeUndefined();
  });

  it("is a no-op for an unknown server id", async () => {
    const registry = createServerRegistry({ createClient: () => clientWith(), pollIntervalMs: 1000 });
    await expect(registry.updateServer("does-not-exist", { label: "x" })).resolves.toBeUndefined();
  });

  it("selects and persists the default server", async () => {
    const registry = createServerRegistry({ createClient: () => clientWith(), pollIntervalMs: 1000 });
    const first = await registry.addServer({ url: "http://one.test", token: "one" });
    const second = await registry.addServer({ url: "http://two.test", token: "two" });
    expect(registry.defaultServerId).toBe(first.config.id);
    await registry.setDefault(second.config.id);

    expect(registry.defaultServerId).toBe(second.config.id);

    const fresh = createServerRegistry({ createClient: () => clientWith(), pollIntervalMs: 1000 });
    await fresh.load();
    expect(fresh.defaultServerId).toBe(second.config.id);
  });
});

describe("server registry agent state", () => {
  function agentRegistry(deps: Parameters<typeof createServerRegistry>[0] = {}) {
    const sockets: MockEventSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => clientWith({ sessions: [{ id: "session-1", name: "Agent" }] }),
      createEventSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
      ...deps,
    });
    return { registry, sockets };
  }

  function stateEvent(data: Record<string, unknown>, sessionId = "session-1"): string {
    return JSON.stringify({ t: "event", event: { sessionId, type: "choux.agent.state", data } });
  }

  async function connectedSocket(sockets: MockEventSocket[]): Promise<MockEventSocket> {
    await settle();
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");
    socket.readyState = 1;
    return socket;
  }

  it("keys pane-scoped agents apart and falls back to the session without a pane", async () => {
    const { registry, sockets } = agentRegistry();
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "UserPromptSubmit", at: 10, pane: "%3" }) });
    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "PreToolUse", at: 11, pane: "%4", tool: "Bash", detail: "npm test" }) });
    socket.onmessage?.({ data: stateEvent({ agent: "codex", event: "Stop", at: 12 }) });

    const states = registry.get(conn.config.id)?.agentStates ?? {};
    expect(states[unidentifiedPaneKey("session-1", "%3")]).toMatchObject({ activity: "busy", agent: "claude-code" });
    expect(states[unidentifiedPaneKey("session-1", "%4")]).toMatchObject({ activity: "tool", tool: "Bash", detail: "npm test" });
    expect(states[sessionStateKey("session-1")]).toMatchObject({ activity: "idle", agent: "codex" });
  });

  it("ignores a malformed payload and a request-shaped frame", async () => {
    const { registry, sockets } = agentRegistry();
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "Stop" }) });
    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "request-1",
      ttl: 0,
      event: { sessionId: "session-1", type: "choux.agent.state", data: { agent: "claude-code", event: "Stop", at: 1 } },
    }) });

    expect(registry.get(conn.config.id)?.agentStates).toEqual({});
  });

  it("drops agent state when its session exits", async () => {
    const { registry, sockets } = agentRegistry();
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "Stop", at: 10, pane: "%3" }) });
    expect(Object.keys(registry.get(conn.config.id)?.agentStates ?? {})).toEqual([unidentifiedPaneKey("session-1", "%3")]);

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-1", type: "session.exited", data: { code: 0, at: 1 } },
    }) });

    expect(registry.get(conn.config.id)?.agentStates).toEqual({});
  });

  const SERVER_A = "/tmp/tmux-1000/default,100";
  const SERVER_B = "/tmp/tmux-1000/work,200";
  const twoSessions = { createClient: () => clientWith({ sessions: ["session-1", "session-2"].map((id) => ({ id, cmd: "zsh", args: [], process: "tmux" })) }) };

  function exited(sessionId: string): string {
    return JSON.stringify({ t: "event", event: { sessionId, type: "session.exited", data: { code: 0, at: 1 } } });
  }

  function shownStates(registry: ReturnType<typeof createServerRegistry>, serverId: string) {
    return Object.values(registry.get(serverId)?.agentStates ?? {})
      .map(({ sessionId, tmuxServer, pane, activity }) => [sessionId, tmuxServer, pane, activity]);
  }

  it("reconciles away the listed server's missing panes and keeps every other state", async () => {
    const { registry, sockets } = agentRegistry();
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    for (const [tmuxServer, pane] of [[SERVER_A, "%3"], [SERVER_A, "%9"], [SERVER_B, "%9"]]) {
      socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "Stop", at: 10, pane, tmuxServer }) });
    }
    socket.onmessage?.({ data: stateEvent({ agent: "codex", event: "Stop", at: 10 }) });

    registry.reconcileAgentPanes(conn.config.id, undefined);
    expect(shownStates(registry, conn.config.id)).toHaveLength(4);

    registry.reconcileAgentPanes(conn.config.id, { sessionId: "session-1", tmuxServer: SERVER_A, panes: ["%3"] });
    expect(shownStates(registry, conn.config.id)).toEqual([
      ["session-1", SERVER_A, "%3", "idle"],
      ["session-1", SERVER_B, "%9", "idle"],
      ["session-1", undefined, undefined, "idle"],
    ]);
  });

  it("keeps the same pane id apart on two tmux servers", async () => {
    const { registry, sockets } = agentRegistry(twoSessions);
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "PermissionRequest", at: 10, pane: "%1", tmuxServer: SERVER_A }) });
    socket.onmessage?.({ data: stateEvent({ agent: "codex", event: "Stop", at: 11, pane: "%1", tmuxServer: SERVER_B }) });

    expect(shownStates(registry, conn.config.id)).toEqual([
      ["session-1", SERVER_A, "%1", "waiting"],
      ["session-1", SERVER_B, "%1", "idle"],
    ]);
  });

  it("keeps the same pane id apart in two sessions when neither names a tmux server", async () => {
    const { registry, sockets } = agentRegistry(twoSessions);
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "PermissionRequest", at: 10, pane: "%1" }) });
    socket.onmessage?.({ data: stateEvent({ agent: "codex", event: "Stop", at: 11, pane: "%1" }, "session-2") });

    expect(shownStates(registry, conn.config.id)).toEqual([
      ["session-1", undefined, "%1", "waiting"],
      ["session-2", undefined, "%1", "idle"],
    ]);
  });

  it("follows one pane from the session it started in to the one it reports through later", async () => {
    const onAttention = vi.fn();
    const { registry, sockets } = agentRegistry({ ...twoSessions, onAttention });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);
    const waiting = { agent: "claude-code", event: "PermissionRequest", pane: "%1", tmuxServer: SERVER_A };

    socket.onmessage?.({ data: stateEvent({ ...waiting, at: 10 }) });
    socket.onmessage?.({ data: stateEvent({ ...waiting, at: 11 }, "session-2") });
    expect(shownStates(registry, conn.config.id)).toEqual([["session-2", SERVER_A, "%1", "waiting"]]);
    expect(onAttention).toHaveBeenCalledTimes(1);

    socket.onmessage?.({ data: exited("session-1") });
    expect(shownStates(registry, conn.config.id)).toEqual([["session-2", SERVER_A, "%1", "waiting"]]);

    socket.onmessage?.({ data: exited("session-2") });
    expect(shownStates(registry, conn.config.id)).toEqual([]);
  });

  it("hands a pane to the live session that still shows it when its reporting session exits", async () => {
    const { registry, sockets } = agentRegistry(twoSessions);
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);
    const listing = { tmuxServer: SERVER_A, panes: ["%1", "%2"], agents: { "%1": ["claude-code"], "%2": ["claude-code"] } };

    for (const pane of ["%1", "%2"]) {
      socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "PermissionRequest", at: 10, pane, tmuxServer: SERVER_A }) });
    }
    registry.reconcileAgentPanes(conn.config.id, { ...listing, sessionId: "session-1", attachedPanes: ["%1", "%2"] });
    registry.reconcileAgentPanes(conn.config.id, { ...listing, sessionId: "session-2", attachedPanes: ["%1"] });
    socket.onmessage?.({ data: exited("session-1") });

    expect(shownStates(registry, conn.config.id)).toEqual([["session-2", SERVER_A, "%1", "waiting"]]);

    socket.onmessage?.({ data: exited("session-2") });
    expect(shownStates(registry, conn.config.id)).toEqual([]);
    expect(registry.get(conn.config.id)?.tmuxViews).toEqual({});
  });

  it("does not hand a pane to a session that has left tmux since it showed it", async () => {
    const sessions = [{ id: "session-1", cmd: "zsh", args: [], process: "tmux" }, { id: "session-2", cmd: "zsh", args: [], process: "zsh" }];
    const { registry, sockets } = agentRegistry({ createClient: () => clientWith({ sessions }) });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "PermissionRequest", at: 10, pane: "%1", tmuxServer: SERVER_A }) });
    registry.reconcileAgentPanes(conn.config.id, { sessionId: "session-2", tmuxServer: SERVER_A, panes: ["%1"], attachedPanes: ["%1"] });
    socket.onmessage?.({ data: exited("session-1") });

    expect(shownStates(registry, conn.config.id)).toEqual([]);
  });

  it("forgets what a session showed once it leaves tmux or disappears", async () => {
    const inTmux = (id: string) => ({ id, cmd: "zsh", args: [], process: "tmux" });
    const client = clientWith({ sessions: [inTmux("session-1"), inTmux("session-2"), inTmux("session-3")] });
    const { registry, sockets } = agentRegistry({ createClient: () => client });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    await connectedSocket(sockets);
    for (const sessionId of ["session-1", "session-2", "session-3"]) {
      registry.reconcileAgentPanes(conn.config.id, { sessionId, tmuxServer: SERVER_A, panes: ["%1"], attachedPanes: ["%1"] });
    }

    client.getSessions.mockResolvedValue([inTmux("session-1"), { ...inTmux("session-2"), process: "zsh" }]);
    await vi.advanceTimersByTimeAsync(1000);

    expect(Object.keys(registry.get(conn.config.id)?.tmuxViews ?? {})).toEqual(["session-1"]);
  });

  it("does not lend a question a waiting pane of a tmux server the session has left", async () => {
    const onAttention = vi.fn();
    const { registry, sockets } = agentRegistry({ onAttention });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "PermissionRequest", at: 10, pane: "%1", tmuxServer: SERVER_A }) });
    registry.reconcileAgentPanes(conn.config.id, { sessionId: "session-1", tmuxServer: SERVER_B, panes: ["%1"], attachedPanes: ["%1"] });
    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "request-1",
      ttl: 0,
      event: { sessionId: "session-1", type: "choux.question", data: { message: "Allow?", options: [{ id: "yes", label: "Yes" }] } },
    }) });

    expect(onAttention).toHaveBeenLastCalledWith({ serverId: conn.config.id, sessionId: "session-1" });
  });

  it("calls for attention once per transition into waiting", async () => {
    const onAttention = vi.fn();
    const { registry, sockets } = agentRegistry({ onAttention });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "PermissionRequest", at: 10, pane: "%3", message: "Allow?" }) });
    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "Notification", at: 11, pane: "%3", message: "Still waiting" }) });

    expect(onAttention).toHaveBeenCalledTimes(1);
    expect(onAttention).toHaveBeenCalledWith({ serverId: conn.config.id, sessionId: "session-1", pane: "%3" });

    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "Stop", at: 12, pane: "%3" }) });
    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "PermissionRequest", at: 13, pane: "%3" }) });

    expect(onAttention).toHaveBeenCalledTimes(2);
  });

  it("borrows the waiting pane for a question so the shell can jump to the right window", async () => {
    const onAttention = vi.fn();
    const { registry, sockets } = agentRegistry({ onAttention });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    socket.onmessage?.({ data: stateEvent({ agent: "claude-code", event: "PermissionRequest", at: 10, pane: "%7" }) });
    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "request-1",
      ttl: 0,
      event: { sessionId: "session-1", type: "choux.question", data: { message: "Allow?", options: [{ id: "yes", label: "Yes" }] } },
    }) });

    expect(onAttention).toHaveBeenLastCalledWith({ serverId: conn.config.id, sessionId: "session-1", pane: "%7" });
  });

  it("stops borrowing a waiting pane once its state has gone stale", async () => {
    const onAttention = vi.fn();
    const { registry, sockets } = agentRegistry({ onAttention });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    socket.onmessage?.({ data: stateEvent({
      agent: "claude-code",
      event: "PermissionRequest",
      at: Date.now() - AGENT_WAITING_STALE_MS - 1,
      pane: "%7",
    }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(registry.get(conn.config.id)?.agentStates[unidentifiedPaneKey("session-1", "%7")]?.stale).toBe(true);

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "request-1",
      ttl: 0,
      event: { sessionId: "session-1", type: "choux.question", data: { message: "Allow?", options: [{ id: "yes", label: "Yes" }] } },
    }) });

    expect(onAttention).toHaveBeenLastCalledWith({ serverId: conn.config.id, sessionId: "session-1" });
  });

  it("declines questions when handling is switched off, without queueing them", async () => {
    const onAttention = vi.fn();
    const { registry, sockets } = agentRegistry({ onAttention, questionsEnabled: () => false });
    const conn = await registry.addServer({ url: "http://one.test", token: "one" });
    const socket = await connectedSocket(sockets);

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "request-1",
      ttl: 0,
      event: { sessionId: "session-1", type: "choux.question", data: { message: "Allow?", options: [{ id: "yes", label: "Yes" }] } },
    }) });

    expect(registry.pendingQuestions).toEqual([]);
    expect(socket.sent.map((message) => JSON.parse(message))).toEqual([
      { t: "event.reply", requestId: "request-1", event: { type: "choux.question.answer", data: { cancelled: true } } },
    ]);
    expect(onAttention).toHaveBeenCalledWith({ serverId: conn.config.id, sessionId: "session-1" });
  });
});

describe("server registry question delivery", () => {
  class ReportingSocket extends MockEventSocket {
    override readyState = 1;
    deliveries: ReportDelivery[] = [];

    sendReportingDelivery(data: string, report: ReportDelivery): void {
      this.sent.push(data);
      this.deliveries.push(report);
    }
  }

  const ask = (requestId: string, overrides: { ttl?: number; sessionId?: string } = {}): { data: string } => ({
    data: JSON.stringify({
      t: "event",
      requestId,
      ttl: overrides.ttl ?? 0,
      event: {
        sessionId: overrides.sessionId ?? "session-1",
        type: "choux.question",
        data: {
          message: "Allow?",
          options: [{ id: "allow", label: "Allow" }],
          origin: { agent: "claude-code", agentSessionId: "agent-a", toolUseId: requestId },
        },
      },
    }),
  });

  const settledElsewhere = (toolUseId: string): { data: string } => ({
    data: JSON.stringify({
      t: "event",
      event: {
        sessionId: "session-1",
        type: "choux.agent.state",
        data: { agent: "claude-code", event: "PostToolUse", at: 1, agentSessionId: "agent-a", toolUseId },
      },
    }),
  });

  const sessionExited: { data: string } = {
    data: JSON.stringify({ t: "event", event: { sessionId: "session-1", type: "session.exited", data: { code: 0, at: 1 } } }),
  };

  async function connect(options: { servers?: number; onAttention?: () => void } = {}) {
    const sockets: ReportingSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => clientWith(),
      ...(options.onAttention === undefined ? {} : { onAttention: options.onAttention }),
      createEventSocket: () => {
        const socket = new ReportingSocket();
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    const serverIds: string[] = [];
    for (let index = 0; index < (options.servers ?? 1); index += 1) {
      const conn = await registry.addServer({ url: `http://server-${index}.test`, token: "token" });
      serverIds.push(conn.config.id);
      await vi.waitFor(() => expect(sockets).toHaveLength(index + 1));
    }
    return { registry, sockets, serverIds, socket: sockets[0]!, serverId: serverIds[0]! };
  }

  const statuses = (registry: ReturnType<typeof createServerRegistry>) => (
    registry.pendingQuestions.map(({ id, status }) => [id.split(":").at(-1), status])
  );

  const repliesOf = (socket: ReportingSocket) => socket.sent.map((message) => {
    const { requestId, event } = JSON.parse(message);
    return [requestId, event.data];
  });

  it("keeps the question in sending until the transport reports it sent, then ignores a second delivery", async () => {
    const { registry, socket, serverId } = await connect();
    socket.onmessage?.(ask("r1"));

    const result = registry.answerQuestion(`${serverId}:r1`, { answer: "allow" });
    expect(statuses(registry)).toEqual([["r1", "sending"]]);
    expect(await registry.answerQuestion(`${serverId}:r1`, { cancelled: true })).toMatchObject({ ok: false });
    socket.deliveries[0]?.("sent");
    expect(await result).toEqual({ ok: true });

    socket.onmessage?.(ask("r1"));
    expect(registry.pendingQuestions).toEqual([]);
    expect(repliesOf(socket)).toEqual([["r1", { answer: "allow" }]]);
  });

  it("lets the user answer again after a reply attempted while disconnected", async () => {
    const { registry, socket, serverId } = await connect();
    socket.onmessage?.(ask("r1"));

    socket.readyState = 3;
    expect(await registry.answerQuestion(`${serverId}:r1`, { answer: "allow" })).toMatchObject({ ok: false });
    expect(statuses(registry)).toEqual([["r1", "pending"]]);

    socket.readyState = 1;
    const retry = registry.answerQuestion(`${serverId}:r1`, { answer: "allow" });
    socket.deliveries[0]?.("sent");
    expect(await retry).toEqual({ ok: true });
    expect(registry.pendingQuestions).toEqual([]);
  });

  it("keeps the question answerable after a refused send and sends the retry once on the next connection", async () => {
    const { registry, sockets, socket, serverId } = await connect();
    const id = `${serverId}:r1`;
    socket.onmessage?.(ask("r1"));

    const refused = registry.answerQuestion(id, { answer: "allow", note: "Only this file" });
    socket.deliveries[0]?.("unsent");
    socket.readyState = 3;
    socket.onerror?.(new Error("The ptys socket is closed."));
    expect(await refused).toEqual({ ok: false, error: "Unable to send the answer. Reconnect to the server and try again." });
    expect(registry.pendingQuestions).toMatchObject([{ id, status: "pending", submitted: undefined }]);

    await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 3000 });
    sockets[1]?.onopen?.();
    expect(sockets[1]?.sent).toEqual([]);
    const retry = registry.answerQuestion(id, { answer: "allow", note: "Only this file" });
    sockets[1]?.deliveries[0]?.("sent");
    expect(await retry).toEqual({ ok: true });
    expect(repliesOf(sockets[1]!)).toEqual([["r1", { answer: "allow", note: "Only this file" }]]);
    expect(registry.pendingQuestions).toEqual([]);
    await registry.removeServer(serverId);
  });

  it("shows a reply interrupted by a lost socket as uncertain behind the next question until dismissed", async () => {
    const { registry, socket, serverId } = await connect();
    socket.onmessage?.(ask("r1"));
    socket.onmessage?.(ask("r2"));

    const result = registry.answerQuestion(`${serverId}:r1`, { answer: "allow" });
    socket.onclose?.({ code: 1006, reason: "dropped" });
    expect(await result).toMatchObject({ ok: false });
    expect(statuses(registry)).toEqual([["r2", "pending"], ["r1", "uncertain"]]);

    registry.dismissUncertainQuestion(`${serverId}:r2`);
    registry.dismissUncertainQuestion(`${serverId}:r1`);
    expect(statuses(registry)).toEqual([["r2", "pending"]]);
    expect(repliesOf(socket)).toEqual([["r1", { answer: "allow" }]]);
    await registry.removeServer(serverId);
  });

  it("calls for attention when a question arrives behind nothing but an uncertain one", async () => {
    const onAttention = vi.fn();
    const { registry, socket, serverId } = await connect({ onAttention });
    socket.onmessage?.(ask("r1"));
    const result = registry.answerQuestion(`${serverId}:r1`, { answer: "allow" });
    socket.deliveries[0]?.("uncertain");
    await result;

    socket.onmessage?.(ask("r2"));
    expect(onAttention).toHaveBeenCalledTimes(2);
    expect(statuses(registry)).toEqual([["r2", "pending"], ["r1", "uncertain"]]);
  });

  it("calls for attention when a question arrives while the previous answer is being sent", async () => {
    const onAttention = vi.fn();
    const { registry, socket, serverId } = await connect({ onAttention });
    socket.onmessage?.(ask("r1"));
    const result = registry.answerQuestion(`${serverId}:r1`, { answer: "allow" });

    socket.onmessage?.(ask("r2"));
    expect(onAttention).toHaveBeenCalledTimes(2);
    socket.deliveries[0]?.("sent");
    await result;
    expect(statuses(registry)).toEqual([["r2", "pending"]]);
  });

  it("cancels on the next connection when the socket dropped under a withdrawn reply", async () => {
    const { registry, sockets, socket, serverId } = await connect();
    socket.onmessage?.(ask("r1"));
    const result = registry.answerQuestion(`${serverId}:r1`, { answer: "allow" });
    socket.onmessage?.(settledElsewhere("r1"));
    socket.readyState = 3;
    socket.onclose?.({ code: 1006, reason: "dropped" });
    await result;
    expect(repliesOf(socket)).toEqual([["r1", { answer: "allow" }]]);

    await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 3000 });
    sockets[1]?.onopen?.();
    expect(repliesOf(sockets[1]!)).toEqual([["r1", { cancelled: true }]]);
    await registry.removeServer(serverId);
  });

  it("does not cancel over a user's reply in flight when the question is answered elsewhere", async () => {
    const { registry, socket, serverId } = await connect();
    socket.onmessage?.(ask("r1"));
    const result = registry.answerQuestion(`${serverId}:r1`, { answer: "allow" });

    socket.onmessage?.(settledElsewhere("r1"));
    expect(registry.pendingQuestions).toEqual([]);
    socket.deliveries[0]?.("sent");
    await result;
    expect(repliesOf(socket)).toEqual([["r1", { answer: "allow" }]]);
  });

  it("cancels after a reply in flight failed for a question answered elsewhere", async () => {
    const { registry, socket, serverId } = await connect();
    socket.onmessage?.(ask("r1"));
    const result = registry.answerQuestion(`${serverId}:r1`, { answer: "allow" });

    socket.onmessage?.(settledElsewhere("r1"));
    socket.deliveries[0]?.("uncertain");
    await result;
    expect(repliesOf(socket)).toEqual([["r1", { answer: "allow" }], ["r1", { cancelled: true }]]);
    expect(registry.pendingQuestions).toEqual([]);
  });

  it.each<[string, (parts: Awaited<ReturnType<typeof connect>>) => unknown]>([
    ["its session exits", ({ socket }) => socket.onmessage?.(sessionExited)],
    ["its server is removed", ({ registry, serverId }) => registry.removeServer(serverId)],
    ["the registry reloads", ({ registry }) => registry.load()],
    ["it expires", () => new Promise((resolve) => setTimeout(resolve, 60))],
  ])("drops a question mid-send when %s", async (_cause, end) => {
    const parts = await connect();
    const { registry, socket, serverId } = parts;
    socket.onmessage?.(ask("r1", { ttl: 0.03 }));
    const result = registry.answerQuestion(`${serverId}:r1`, { answer: "allow" });

    await end(parts);
    expect(await result).toMatchObject({ ok: false });
    socket.deliveries[0]?.("unsent");
    await Promise.resolve();
    expect(registry.pendingQuestions).toEqual([]);
  });

  it("answers one of two servers that share a request ID", async () => {
    const { registry, sockets, serverIds } = await connect({ servers: 2 });
    for (const socket of sockets) socket.onmessage?.(ask("shared"));
    expect(registry.pendingQuestions).toHaveLength(2);

    const result = registry.answerQuestion(`${serverIds[1]}:shared`, { answer: "allow" });
    sockets[1]?.deliveries[0]?.("sent");
    await result;

    expect(sockets.map((socket) => socket.sent.length)).toEqual([0, 1]);
    expect(registry.pendingQuestions).toMatchObject([{ serverId: serverIds[0], status: "pending" }]);
  });
});

describe("server registry question settlement", () => {
  const run = { agent: "claude-code", agentSessionId: "agent-a" };
  const openCode = { agent: "opencode", agentSessionId: "ses_1" };

  const ask = (requestId: string, origin: Record<string, unknown>, sessionId = "session-1", ttl = 0): { data: string } => ({
    data: JSON.stringify({
      t: "event",
      requestId,
      ttl,
      event: { sessionId, type: "choux.question", data: { message: "Allow?", options: [{ id: "allow", label: "Allow" }], origin: { ...run, ...origin } } },
    }),
  });

  const report = (event: string, data: Record<string, unknown> = {}, sessionId = "session-1"): { data: string } => ({
    data: JSON.stringify({ t: "event", event: { sessionId, type: "choux.agent.state", data: { ...run, event, at: 100, ...data } } }),
  });

  const sessionExited: { data: string } = {
    data: JSON.stringify({ t: "event", event: { sessionId: "session-1", type: "session.exited", data: { code: 0, at: 1 } } }),
  };

  async function connect(options: { servers?: number; onAttention?: () => void; client?: MockClient } = {}) {
    const sockets: MockEventSocket[] = [];
    const registry = createServerRegistry({
      createClient: () => options.client ?? clientWith(),
      ...(options.onAttention === undefined ? {} : { onAttention: options.onAttention }),
      createEventSocket: () => {
        const socket = new MockEventSocket();
        socket.readyState = 1;
        sockets.push(socket);
        return socket;
      },
      pollIntervalMs: 1000,
    });
    const serverIds: string[] = [];
    for (let index = 0; index < (options.servers ?? 1); index += 1) {
      const conn = await registry.addServer({ url: `http://server-${index}.test`, token: "token" });
      serverIds.push(conn.config.id);
      await vi.waitFor(() => expect(sockets).toHaveLength(index + 1));
    }
    return { registry, sockets, serverIds, socket: sockets[0]!, serverId: serverIds[0]! };
  }

  const open = (registry: ReturnType<typeof createServerRegistry>) => registry.pendingQuestions.map(({ id }) => id.split(":").at(-1));

  const repliesOf = (socket: MockEventSocket) => socket.sent.map((message) => {
    const { requestId, event } = JSON.parse(message);
    return [requestId, event.data];
  });

  const released = (...requestIds: string[]) => requestIds.map((requestId) => [requestId, { cancelled: true }]);

  it("withdraws every question asked before its run stopped, and only those", async () => {
    const { registry, socket } = await connect();
    socket.onmessage?.(ask("by-time", { at: 50 }));
    socket.onmessage?.(ask("by-turn", { turnId: "turn-1" }));
    socket.onmessage?.(ask("other-run", { agentSessionId: "agent-b", turnId: "turn-1", at: 50 }));
    socket.onmessage?.(ask("other-session", { turnId: "turn-1", at: 50 }, "session-2"));
    socket.onmessage?.(report("Stop", { turnId: "turn-1" }));

    expect(open(registry)).toEqual(["other-run", "other-session"]);
    expect(repliesOf(socket)).toEqual(released("by-time", "by-turn"));
  });

  it("keeps the current turn's question when an earlier turn's Stop arrives late", async () => {
    const { registry, socket } = await connect();
    socket.onmessage?.(report("UserPromptSubmit", { turnId: "turn-2", at: 110 }));
    socket.onmessage?.(ask("r1", { turnId: "turn-2", at: 120 }));
    socket.onmessage?.(report("Stop", { turnId: "turn-1", at: 100 }));

    expect(open(registry)).toEqual(["r1"]);
    expect(socket.sent).toEqual([]);
  });

  it("keeps a question that waits across a compaction", async () => {
    const { registry, socket } = await connect();
    socket.onmessage?.(ask("r1", { subagentId: "sub-1", turnId: "turn-1", at: 50 }));
    socket.onmessage?.(report("PreCompact", { turnId: "turn-1", at: 60 }));
    socket.onmessage?.(report("SessionStart", { turnId: "turn-1", at: 70 }));

    expect(open(registry)).toEqual(["r1"]);
  });

  it("keeps a background subagent's question until that subagent stops", async () => {
    const { registry, socket } = await connect();
    socket.onmessage?.(ask("main", { turnId: "turn-1", at: 50 }));
    socket.onmessage?.(ask("background", { subagentId: "sub-1", turnId: "turn-1", at: 50 }));
    socket.onmessage?.(ask("unidentified", { subagentId: 7, turnId: "turn-1", at: 50 }));
    socket.onmessage?.(report("Stop", { turnId: "turn-1" }));
    expect(open(registry)).toEqual(["background", "unidentified"]);

    socket.onmessage?.(report("SubagentStop", { subagentId: "sub-2", turnId: "turn-1", at: 110 }));
    expect(open(registry)).toEqual(["background", "unidentified"]);
    socket.onmessage?.(report("SubagentStop", { subagentId: "sub-1", turnId: "turn-1", at: 120 }));
    expect(open(registry)).toEqual(["unidentified"]);
    expect(repliesOf(socket)).toEqual(released("main", "background"));
  });

  it("no longer lets a run boundary withdraw questions from hooks without a turn or timestamp", async () => {
    const { registry, socket } = await connect();
    socket.onmessage?.(ask("r1", { tool: "Write" }));
    socket.onmessage?.(ask("r2", { toolUseId: "call-2" }));
    for (const event of ["Stop", "SessionStart", "SessionEnd"]) socket.onmessage?.(report(event));
    expect(open(registry)).toEqual(["r1", "r2"]);

    socket.onmessage?.(report("PostToolUse", { toolUseId: "call-2" }));
    expect(open(registry)).toEqual(["r1"]);
    socket.onmessage?.(sessionExited);
    expect(open(registry)).toEqual([]);
    expect(repliesOf(socket)).toEqual(released("r2"));
  });

  it.each([[["call-1", "call-2"]], [["call-2", "call-1"]]])("settles parallel calls one by one in the order %j", async (order) => {
    const { registry, socket } = await connect();
    socket.onmessage?.(ask("call-1", { toolUseId: "call-1", at: 50 }));
    socket.onmessage?.(ask("call-2", { toolUseId: "call-2", at: 50 }));

    socket.onmessage?.(report("PostToolUse", { toolUseId: order[0] }));
    expect(open(registry)).toEqual([order[1]]);
    socket.onmessage?.(report("PostToolUse", { toolUseId: order[1] }));
    socket.onmessage?.(report("PostToolUse", { toolUseId: order[1] }));
    expect(open(registry)).toEqual([]);
    expect(repliesOf(socket)).toEqual(released(...order));
  });

  it("applies an exact settlement that later activity overtook, without moving the badge back", async () => {
    const { registry, socket, serverId } = await connect();
    socket.onmessage?.(ask("r1", { toolUseId: "call-1", at: 50 }));
    socket.onmessage?.(report("PreToolUse", { toolUseId: "call-2", tool: "Read", at: 200 }));
    socket.onmessage?.(report("PostToolUse", { toolUseId: "call-1", at: 100 }));

    expect(open(registry)).toEqual([]);
    expect(Object.values(registry.get(serverId)?.agentStates ?? {})).toMatchObject([{ activity: "tool", tool: "Read", updatedAt: 200 }]);
  });

  it.each([
    ["approved", "PreToolUse", "call_1"],
    ["approved", "PreToolUse", undefined],
    ["denied", "PermissionDenied", "call_1"],
    ["denied", "PermissionDenied", undefined],
  ])("settles one %s OpenCode request on %s with tool call %s and keeps the pane's other one", async (permissionDecision, event, toolUseId) => {
    const { registry, socket, serverId } = await connect();
    socket.onmessage?.(ask("r1", { ...openCode, permissionId: "per_1", toolUseId, at: 50 }));
    socket.onmessage?.(ask("r2", { ...openCode, permissionId: "per_2", toolUseId, at: 51 }));
    socket.onmessage?.(report("PermissionRequest", { ...openCode, permissionId: "per_1", toolUseId, tool: "Bash", at: 50 }));
    socket.onmessage?.(report(event, { ...openCode, permissionId: "per_1", toolUseId, permissionDecision }));

    expect(open(registry)).toEqual(["r2"]);
    expect(repliesOf(socket)).toEqual(released("r1"));
    expect(Object.values(registry.get(serverId)?.agentStates ?? {})).toMatchObject([{ activity: permissionDecision === "denied" ? "busy" : "tool" }]);
  });

  it("releases a question whose settlement arrived first, without calling for attention", async () => {
    const onAttention = vi.fn();
    const { registry, socket } = await connect({ onAttention });
    socket.onmessage?.(report("PermissionDenied", { ...openCode, permissionId: "per_1", permissionDecision: "denied" }));
    socket.onmessage?.(ask("r1", { ...openCode, permissionId: "per_1", at: 50 }));
    expect(open(registry)).toEqual([]);
    expect(repliesOf(socket)).toEqual(released("r1"));
    expect(onAttention).not.toHaveBeenCalled();

    socket.onmessage?.(ask("r2", { ...openCode, permissionId: "per_2", at: 60 }));
    expect(open(registry)).toEqual(["r2"]);
    expect(onAttention).toHaveBeenCalledTimes(1);
  });

  it("retries the release of a question settled first when the connection comes back", async () => {
    const { registry, sockets, socket, serverId } = await connect();
    socket.onmessage?.(report("PostToolUse", { toolUseId: "call-1" }));
    socket.readyState = 3;
    socket.onmessage?.(ask("r1", { toolUseId: "call-1", at: 50 }));
    expect(open(registry)).toEqual([]);
    expect(socket.sent).toEqual([]);

    socket.onclose?.({ code: 1006, reason: "dropped" });
    await vi.waitFor(() => expect(sockets).toHaveLength(2), { timeout: 3000 });
    sockets[1]?.onopen?.();
    expect(repliesOf(sockets[1]!)).toEqual(released("r1"));
    await registry.removeServer(serverId);
  });

  it("asks about a second permission of a tool call whose first one was approved", async () => {
    const { registry, socket } = await connect();
    socket.onmessage?.(ask("r1", { ...openCode, permissionId: "per_1", toolUseId: "call_1", at: 50 }));
    socket.onmessage?.(report("PreToolUse", { ...openCode, permissionId: "per_1", toolUseId: "call_1", permissionDecision: "approved" }));
    socket.onmessage?.(ask("r2", { ...openCode, permissionId: "per_2", toolUseId: "call_1", at: 110 }));

    expect(open(registry)).toEqual(["r2"]);
  });

  it("keeps the record of one server from settling a question on another", async () => {
    const { registry, sockets } = await connect({ servers: 2 });
    sockets[0]?.onmessage?.(report("PostToolUse", { toolUseId: "call-1" }));
    sockets[1]?.onmessage?.(ask("r1", { toolUseId: "call-1", at: 50 }));
    sockets[0]?.onmessage?.(report("Stop"));

    expect(open(registry)).toEqual(["r1"]);
  });

  it("forgets settled requests when their session exits", async () => {
    const { registry, socket } = await connect();
    socket.onmessage?.(report("PostToolUse", { toolUseId: "call-1" }));
    socket.onmessage?.(sessionExited);
    socket.onmessage?.(ask("r1", { toolUseId: "call-1", at: 50 }));

    expect(open(registry)).toEqual(["r1"]);
  });

  it("forgets settled requests when the event stream closes", async () => {
    const client = clientWith();
    const { registry, sockets, socket, serverId } = await connect({ client });
    socket.onmessage?.(report("PostToolUse", { toolUseId: "call-1" }));
    client.getInfo.mockResolvedValueOnce({ protocol: PROTOCOL_VERSION + 1 });
    registry.refresh(serverId);
    await vi.waitFor(() => expect(socket.closed).toBe(true));
    registry.refresh(serverId);
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    sockets[1]?.onmessage?.(ask("r1", { toolUseId: "call-1", at: 50 }));

    expect(open(registry)).toEqual(["r1"]);
  });

  it("does not republish the questions for reports that settle nothing", async () => {
    const { registry, socket } = await connect();
    socket.onmessage?.(ask("r1", { toolUseId: "call-1", at: 50 }));
    const before = registry.pendingQuestions;
    socket.onmessage?.(report("PostToolUse", { toolUseId: "call-2" }));
    socket.onmessage?.(report("Stop", { at: 10 }));

    expect(registry.pendingQuestions).toBe(before);
  });
});
