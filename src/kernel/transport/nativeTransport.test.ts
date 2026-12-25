import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listen = vi.fn();
const invoke = vi.fn();

vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const ssh = { kind: "ssh", host: "box", instance: "default" } as const;

beforeEach(() => {
  Object.assign(globalThis, { window: { __TAURI_INTERNALS__: {} } });
  listen.mockReset();
  invoke.mockReset();
});

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

describe("nativeRequest", () => {
  it("sends the typed target, never an argv, with the requested lane", async () => {
    const { nativeRequest } = await import("./nativeTransport");
    invoke.mockResolvedValue({ status: 200, statusText: "OK", body: "{}" });
    const target = new Proxy({ ...ssh }, {});

    await nativeRequest(target, "/v1/sessions/s1/exec", { method: "POST", body: "{}", lane: "dedicated" });

    expect(invoke).toHaveBeenCalledWith("ptys_request", {
      target: ssh,
      path: "/v1/sessions/s1/exec",
      method: "POST",
      headers: undefined,
      body: "{}",
      lane: "dedicated",
    });
    expect(invoke.mock.calls[0][1].target).not.toBe(target);
  });

  it("rejects with an Error carrying the native command's message", async () => {
    const { nativeRequest } = await import("./nativeTransport");
    const { describeConnectionFailure } = await import("./api");
    invoke.mockRejectedValue("WSL distribution Debian is not running.");

    const error = await nativeRequest(ssh, "/v1/info").catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(Error);
    expect(describeConnectionFailure(error)).toBe("WSL distribution Debian is not running.");
  });

  it("retains and releases a transport only in the desktop app", async () => {
    const { releaseNativeTransport, retainNativeTransport } = await import("./nativeTransport");
    await retainNativeTransport(ssh);
    await releaseNativeTransport(ssh);
    expect(invoke.mock.calls).toEqual([
      ["ptys_transport_retain", { target: ssh }],
      ["ptys_transport_release", { target: ssh }],
    ]);

    delete (globalThis as { window?: unknown }).window;
    invoke.mockReset();
    await retainNativeTransport(ssh);
    await releaseNativeTransport(ssh);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("NativeSocket teardown", () => {
  it("opens the socket at the path of the requested URL", async () => {
    const { nativeSocketFactory } = await import("./nativeTransport");
    listen.mockResolvedValue(vi.fn());
    invoke.mockResolvedValue("socket-1");

    nativeSocketFactory(ssh)("ws://default.ptys.local/v1/sessions/s1/attach?lossy=1", ["ptys.v1"]);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());

    expect(invoke).toHaveBeenCalledWith("ptys_socket_open", {
      target: ssh,
      path: "/v1/sessions/s1/attach?lossy=1",
      protocols: ["ptys.v1"],
      channel: expect.stringMatching(/^ptys-native-/),
    });
  });

  it("drops the listener registered after an early close", async () => {
    const { NativeSocket } = await import("./nativeTransport");
    const unlisten = vi.fn();
    const registration = deferred<() => void>();
    listen.mockReturnValue(registration.promise);

    const socket = new NativeSocket(ssh, "/v1/attach", []);
    await vi.waitFor(() => expect(listen).toHaveBeenCalled());
    socket.close();
    registration.resolve(unlisten);
    await flush();

    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("closes a native connection that opened after the close", async () => {
    const { NativeSocket } = await import("./nativeTransport");
    listen.mockResolvedValue(vi.fn());
    const opening = deferred<string>();
    invoke.mockImplementation((command: string) => (
      command === "ptys_socket_open" ? opening.promise : Promise.resolve()
    ));

    const socket = new NativeSocket(ssh, "/v1/attach", []);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("ptys_socket_open", expect.anything()));
    socket.close();
    opening.resolve("socket-7");
    await flush();

    expect(invoke).toHaveBeenCalledWith("ptys_socket_close", { connectionId: "socket-7" });
  });
});

describe("NativeSocket reported delivery", () => {
  type NativePayload = { payload: { type: string } };

  async function openSocket(send: () => Promise<unknown>, connectionId: Promise<string> = Promise.resolve("socket-1")) {
    const { NativeSocket } = await import("./nativeTransport");
    let emit: (event: NativePayload) => void = () => {};
    listen.mockImplementation((_channel: string, handler: (event: NativePayload) => void) => {
      emit = handler;
      return Promise.resolve(vi.fn());
    });
    invoke.mockImplementation((command: string) => {
      if (command === "ptys_socket_open") return connectionId;
      return command === "ptys_socket_send" ? send() : Promise.resolve();
    });
    const socket = new NativeSocket(ssh, "/v1/events", []);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("ptys_socket_open", expect.anything()));
    await flush();
    return { socket, open: () => emit({ payload: { type: "open" } }) };
  }

  const delivery = (socket: { sendReportingDelivery(text: string, report: (result: string) => void): void }, text: string): Promise<string> => (
    new Promise((resolve) => socket.sendReportingDelivery(text, resolve))
  );

  it("reports sent once the native command accepted the frame", async () => {
    const accepted = deferred<void>();
    const { socket, open } = await openSocket(() => accepted.promise);
    open();
    const report = vi.fn();
    socket.sendReportingDelivery("hello", report);
    await flush();
    expect(report).not.toHaveBeenCalled();

    accepted.resolve();
    await flush();
    expect(report.mock.calls).toEqual([["sent"]]);
    expect(invoke).toHaveBeenCalledWith("ptys_socket_send", { connectionId: "socket-1", text: "hello" });
  });

  it("reports unsent without calling the native command before the socket opens", async () => {
    const { socket } = await openSocket(() => Promise.resolve());
    expect(await delivery(socket, "hello")).toBe("unsent");
    expect(invoke).not.toHaveBeenCalledWith("ptys_socket_send", expect.anything());
  });

  it("opens only once it can send, whichever of the open event and the connection ID comes first", async () => {
    const opening = deferred<string>();
    const { socket, open } = await openSocket(() => Promise.resolve(), opening.promise);
    const deliveries: Promise<string>[] = [];
    const onopen = vi.fn(() => { deliveries.push(delivery(socket, "hello")); });
    socket.onopen = onopen;
    open();
    expect(onopen).not.toHaveBeenCalled();
    expect(socket.readyState).toBe(0);

    opening.resolve("socket-1");
    await flush();
    expect(onopen).toHaveBeenCalledTimes(1);
    expect(await Promise.all(deliveries)).toEqual(["sent"]);
  });

  it("reports a rejected native send as unsent before failing the socket", async () => {
    const { socket, open } = await openSocket(() => Promise.reject("The ptys socket is closed."));
    open();
    const order: string[] = [];
    const onclose = vi.fn(() => { order.push("closed"); });
    socket.onerror = () => { order.push("failed"); };
    socket.onclose = onclose;

    socket.sendReportingDelivery("hello", (result) => { order.push(result); });
    await flush();
    expect(order).toEqual(["unsent", "failed", "closed"]);
    expect(onclose).toHaveBeenCalledWith({ code: 1006, reason: "The ptys socket is closed." });
    expect(await delivery(socket, "again")).toBe("unsent");
  });

  it("keeps the plain send free of a returned promise", async () => {
    const { socket, open } = await openSocket(() => Promise.resolve());
    open();
    expect(socket.send(new Uint8Array([1, 2]))).toBeUndefined();
    await flush();
    expect(invoke).toHaveBeenCalledWith("ptys_socket_send", { connectionId: "socket-1", binary: "AQI=" });
  });
});

describe("EventStreamController over a NativeSocket", () => {
  type NativePayload = { payload: { type: string; data?: string } };
  const answer = { type: "choux.question.answer", data: { answer: "allow" } };

  async function connect(send: () => Promise<unknown>) {
    vi.useFakeTimers();
    const { EventStreamController } = await import("./events");
    const { nativeSocketFactory } = await import("./nativeTransport");
    const emitters: ((event: NativePayload) => void)[] = [];
    listen.mockImplementation((_channel: string, handler: (event: NativePayload) => void) => {
      emitters.push(handler);
      return Promise.resolve(vi.fn());
    });
    invoke.mockImplementation((command: string) => {
      if (command === "ptys_socket_open") return Promise.resolve(`socket-${emitters.length}`);
      return command === "ptys_socket_send" ? send() : Promise.resolve();
    });
    const controller = new EventStreamController({
      baseUrl: "ws://default.ptys.local",
      createSocket: nativeSocketFactory(ssh),
      onEvent: () => {},
      random: () => 0,
    });
    const openLatest = async (count: number): Promise<void> => {
      await vi.waitFor(() => expect(emitters).toHaveLength(count));
      await vi.advanceTimersByTimeAsync(0);
      emitters[count - 1]?.({ payload: { type: "open" } });
    };
    await openLatest(1);
    return { controller, emitters, openLatest };
  }

  const nativelyClosed = (connectionId: string) => (
    vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("ptys_socket_close", expect.objectContaining({ connectionId })))
  );

  const sends = () => invoke.mock.calls.filter(([command]) => command === "ptys_socket_send").map(([, args]) => args.connectionId);

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports a rejected send as unsent, reconnects and sends the retry once", async () => {
    const send = vi.fn(() => Promise.resolve()).mockRejectedValueOnce("The ptys socket is closed.");
    const { controller, openLatest } = await connect(send);

    expect(await controller.reply("request-1", answer)).toBe("unsent");
    expect(await controller.reply("request-1", answer)).toBe("unsent");
    expect(sends()).toEqual(["socket-1"]);

    await vi.advanceTimersByTimeAsync(1000);
    await openLatest(2);
    expect(await controller.reply("request-1", answer)).toBe("sent");
    expect(sends()).toEqual(["socket-1", "socket-2"]);
    controller.close();
    await nativelyClosed("socket-2");
  });

  it("reports a send still unsettled when the socket is lost as uncertain", async () => {
    const pending = deferred<void>();
    const { controller, emitters } = await connect(() => pending.promise);
    const reply = controller.reply("request-1", answer);
    await vi.waitFor(() => expect(sends()).toEqual(["socket-1"]));

    emitters[0]?.({ payload: { type: "error", data: "broken pipe" } });

    expect(await reply).toBe("uncertain");
    controller.close();
    await nativelyClosed("socket-1");
  });
});
