import { afterEach, describe, expect, it, vi } from "vitest";
import { EventStreamController } from "./events";
import type { EventSocket, ReplyDelivery, ReportDelivery } from "./events";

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

afterEach(() => {
  vi.useRealTimers();
});

describe("EventStreamController", () => {
  it("uses the event endpoint and bearer subprotocol, then delivers valid events", () => {
    const sockets: MockEventSocket[] = [];
    const createSocket = vi.fn(() => {
      const socket = new MockEventSocket();
      sockets.push(socket);
      return socket;
    });
    const received: unknown[] = [];
    new EventStreamController({
      baseUrl: "https://example.test/ptys",
      token: "secret",
      createSocket,
      onEvent: (event) => received.push(event),
    });

    expect(createSocket).toHaveBeenCalledWith("wss://example.test/v1/events", ["ptys.bearer.secret"]);
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      event: { sessionId: "session-1", type: "session.title", data: { title: "vim" } },
    }) });
    socket.onmessage?.({ data: "not json" });
    socket.onmessage?.({ data: JSON.stringify({ t: "event", event: { sessionId: "missing-data", type: "session.title" } }) });
    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "missing-ttl",
      event: { sessionId: "session-1", type: "choux.question", data: {} },
    }) });

    expect(received).toEqual([
      { t: "event", event: { sessionId: "session-1", type: "session.title", data: { title: "vim" } } },
    ]);
  });

  it("preserves request metadata and sends a correlated reply", async () => {
    const sockets: MockEventSocket[] = [];
    const received: unknown[] = [];
    const controller = new EventStreamController({
      baseUrl: "http://example.test",
      createSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      onEvent: (event) => received.push(event),
    });
    const socket = sockets[0];
    if (!socket) throw new Error("Expected an event socket");

    socket.onmessage?.({ data: JSON.stringify({
      t: "event",
      requestId: "request-1",
      ttl: 30,
      event: { sessionId: "session-1", type: "choux.question", data: {} },
    }) });
    socket.readyState = 1;

    expect(received).toEqual([{
      t: "event",
      requestId: "request-1",
      ttl: 30,
      event: { sessionId: "session-1", type: "choux.question", data: {} },
    }]);
    expect(await controller.reply("request-1", {
      type: "choux.question.answer",
      data: { answer: "allow" },
    })).toBe("sent");
    expect(socket.sent).toEqual([JSON.stringify({
      t: "event.reply",
      requestId: "request-1",
      event: { type: "choux.question.answer", data: { answer: "allow" } },
    })]);
  });

  it("reconnects once after a failure and stops permanently when closed", async () => {
    vi.useFakeTimers();
    const sockets: MockEventSocket[] = [];
    const createSocket = vi.fn(() => {
      const socket = new MockEventSocket();
      sockets.push(socket);
      return socket;
    });
    const controller = new EventStreamController({
      baseUrl: "http://example.test",
      createSocket,
      onEvent: () => {},
      random: () => 0,
    });
    const first = sockets[0];
    if (!first) throw new Error("Expected an event socket");

    first.onerror?.(new Error("dropped"));
    first.onclose?.({ code: 1006, reason: "dropped" });
    await vi.advanceTimersByTimeAsync(250);
    expect(createSocket).toHaveBeenCalledTimes(2);

    controller.close();
    expect(sockets[1]?.closed).toBe(true);
    sockets[1]?.onclose?.({ code: 1000, reason: "closed" });
    await vi.advanceTimersByTimeAsync(8000);
    expect(createSocket).toHaveBeenCalledTimes(2);
  });

  it("reports a reconnect when a replacement socket opens, but not the first open", async () => {
    vi.useFakeTimers();
    const sockets: MockEventSocket[] = [];
    const onReconnect = vi.fn();
    new EventStreamController({
      baseUrl: "http://example.test",
      createSocket: () => {
        const socket = new MockEventSocket();
        sockets.push(socket);
        return socket;
      },
      onEvent: () => {},
      onReconnect,
      random: () => 0,
    });

    sockets[0]?.onopen?.();
    expect(onReconnect).not.toHaveBeenCalled();

    sockets[0]?.onclose?.({ code: 1006, reason: "dropped" });
    await vi.advanceTimersByTimeAsync(250);
    sockets[1]?.onopen?.();
    expect(onReconnect).toHaveBeenCalledTimes(1);

    sockets[1]?.onmessage?.({ data: "{}" });
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });
});

describe("EventStreamController reply delivery", () => {
  const answer = { type: "choux.question.answer", data: { answer: "allow" } };

  class ReportingSocket extends MockEventSocket {
    override readyState = 1;
    settle: ReportDelivery = () => {};

    sendReportingDelivery(_data: string, report: ReportDelivery): void {
      this.settle = report;
    }
  }

  function connect<Socket extends MockEventSocket>(socket: Socket) {
    const controller = new EventStreamController({
      baseUrl: "http://example.test",
      createSocket: () => socket,
      onEvent: () => {},
    });
    return { controller, socket };
  }

  it("sends nothing while the socket is not open", async () => {
    const { controller, socket } = connect(new MockEventSocket());
    expect(await controller.reply("request-1", answer)).toBe("unsent");
    expect(socket.sent).toEqual([]);
  });

  it("reports a socket that refuses the write as unsent", async () => {
    const socket = new MockEventSocket();
    socket.readyState = 1;
    socket.send = () => {
      throw new Error("InvalidStateError");
    };
    expect(await connect(socket).controller.reply("request-1", answer)).toBe("unsent");
  });

  it.each<ReplyDelivery>(["sent", "unsent", "uncertain"])("passes on a delivery the socket reports as %s", async (delivery) => {
    const { controller, socket } = connect(new ReportingSocket());
    const reply = controller.reply("request-1", answer);
    socket.settle(delivery);
    expect(await reply).toBe(delivery);
    expect(socket.sent).toEqual([]);
  });

  it("keeps a result reported just before the socket fails, then reconnects", async () => {
    vi.useFakeTimers();
    const socket = new ReportingSocket();
    const createSocket = vi.fn(() => socket);
    const controller = new EventStreamController({ baseUrl: "http://example.test", createSocket, onEvent: () => {}, random: () => 0 });
    const reply = controller.reply("request-1", answer);

    socket.settle("unsent");
    socket.onerror?.(new Error("The ptys socket is closed."));

    expect(await reply).toBe("unsent");
    await vi.advanceTimersByTimeAsync(250);
    expect(createSocket).toHaveBeenCalledTimes(2);
    controller.close();
  });

  it.each<[string, (parts: { controller: EventStreamController; socket: ReportingSocket }) => void]>([
    ["closes", ({ socket }) => socket.onclose?.({ code: 1006, reason: "dropped" })],
    ["fails", ({ socket }) => socket.onerror?.(new Error("dropped"))],
    ["is closed with its stream", ({ controller }) => controller.close()],
  ])("stops waiting for a reply in flight when the socket %s", async (_cause, lose) => {
    vi.useFakeTimers();
    const parts = connect(new ReportingSocket());
    const reply = parts.controller.reply("request-1", answer);
    lose(parts);
    expect(await reply).toBe("uncertain");
    parts.controller.close();
  });
});
