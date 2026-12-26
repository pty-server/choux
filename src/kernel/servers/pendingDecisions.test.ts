import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPendingDecisions, decisionId, SEND_TIMEOUT_MS, SETTLED_RECORD_LIMIT } from "./pendingDecisions.svelte";
import type { ReplyDelivery } from "../transport/events";
import type { QuestionResponse } from "../../registry/types";

type SendReply = (response: QuestionResponse) => Promise<ReplyDelivery>;
type NewQuestion = Parameters<ReturnType<typeof createPendingDecisions>["add"]>[0];

const allow: QuestionResponse = { answer: "allow" };
const cancelled: QuestionResponse = { cancelled: true };

function question(requestId: string, overrides: Partial<NewQuestion> = {}): NewQuestion {
  const serverId = overrides.serverId ?? "server-1";
  return {
    id: decisionId(serverId, requestId),
    serverId,
    serverLabel: "Local",
    sessionId: "session-1",
    sessionLabel: "Agent",
    message: "Allow?",
    options: [{ id: "allow", label: "Allow" }],
    notes: true,
    blocks: [],
    ...overrides,
  };
}

function controlledSend() {
  const settlers: { resolve: (delivery: ReplyDelivery) => void; reject: (error: Error) => void }[] = [];
  const send = vi.fn<SendReply>(() => new Promise((resolve, reject) => {
    settlers.push({ resolve, reject });
  }));
  return {
    send,
    settle: (index: number, delivery: ReplyDelivery) => settlers[index]?.resolve(delivery),
    fail: (index: number) => settlers[index]?.reject(new Error("write failed")),
  };
}

const delivers = (delivery: ReplyDelivery) => vi.fn<SendReply>(() => Promise.resolve(delivery));

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("pending decisions delivery", () => {
  it("moves from pending through sending to a settled record", async () => {
    const decisions = createPendingDecisions();
    const link = controlledSend();
    const asked = question("r1");
    decisions.add(asked, link.send);
    expect(decisions.questions.map(({ status }) => status)).toEqual(["pending"]);

    const result = decisions.submit(asked.id, allow);
    expect(link.send).toHaveBeenCalledWith(allow);
    expect(decisions.questions).toMatchObject([{ status: "sending", submitted: allow }]);

    link.settle(0, "sent");
    expect(await result).toEqual({ ok: true });
    expect(decisions.questions).toEqual([]);
    expect(decisions.settledAs(asked.id)).toBe("sent");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses a second submission while the first is being sent", async () => {
    const decisions = createPendingDecisions();
    const link = controlledSend();
    const asked = question("r1");
    decisions.add(asked, link.send);

    const first = decisions.submit(asked.id, allow);
    expect(await decisions.submit(asked.id, cancelled)).toMatchObject({ ok: false });
    expect(link.send).toHaveBeenCalledTimes(1);

    link.settle(0, "sent");
    expect(await first).toEqual({ ok: true });
  });

  it("returns an answer that was never sent to pending, so the user can try again", async () => {
    const decisions = createPendingDecisions();
    const send = delivers("sent").mockResolvedValueOnce("unsent");
    const asked = question("r1");
    decisions.add(asked, send);

    expect(await decisions.submit(asked.id, allow)).toEqual({
      ok: false,
      error: "Unable to send the answer. Reconnect to the server and try again.",
    });
    expect(decisions.questions).toMatchObject([{ status: "pending", submitted: undefined }]);

    expect(await decisions.submit(asked.id, allow)).toEqual({ ok: true });
    expect(decisions.questions).toEqual([]);
  });

  it("marks a send that breaks without a result uncertain and never sends it again", async () => {
    const decisions = createPendingDecisions();
    const link = controlledSend();
    const asked = question("r1");
    decisions.add(asked, link.send);

    const result = decisions.submit(asked.id, allow);
    link.fail(0);

    expect(await result).toMatchObject({ ok: false });
    expect(decisions.questions).toMatchObject([{ status: "uncertain", submitted: allow }]);
    expect(await decisions.submit(asked.id, allow)).toMatchObject({ ok: false });
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS * 10);
    expect(link.send).toHaveBeenCalledTimes(1);
    expect(decisions.questions).toHaveLength(1);
  });

  it("bounds a send that never settles and ignores its late result", async () => {
    const decisions = createPendingDecisions();
    const link = controlledSend();
    const asked = question("r1");
    decisions.add(asked, link.send);

    const result = decisions.submit(asked.id, allow);
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1);
    expect(decisions.questions).toMatchObject([{ status: "sending" }]);
    await vi.advanceTimersByTimeAsync(1);

    expect(await result).toMatchObject({ ok: false });
    expect(decisions.questions).toMatchObject([{ status: "uncertain" }]);
    link.settle(0, "unsent");
    await vi.advanceTimersByTimeAsync(0);
    expect(decisions.questions).toMatchObject([{ status: "uncertain" }]);
  });
});

describe("pending decisions queue", () => {
  it("moves an uncertain decision behind the ones that can still be answered", async () => {
    const decisions = createPendingDecisions();
    const first = question("r1");
    const second = question("r2");
    decisions.add(first, delivers("uncertain"));
    decisions.add(second, delivers("sent"));

    await decisions.submit(first.id, allow);
    expect(decisions.questions.map(({ id, status }) => [id, status])).toEqual([
      [second.id, "pending"],
      [first.id, "uncertain"],
    ]);

    expect(await decisions.submit(second.id, allow)).toEqual({ ok: true });
    expect(decisions.questions.map(({ id }) => id)).toEqual([first.id]);
  });

  it("tells about every change of the questions after making it", async () => {
    const seen: string[][] = [];
    const decisions = createPendingDecisions({ onChange: () => seen.push(decisions.questions.map(({ status }) => status)) });
    const asked = question("r1");
    decisions.add(asked, delivers("uncertain"));
    await decisions.submit(asked.id, allow);
    decisions.dismiss(asked.id);
    expect(seen).toEqual([["pending"], ["sending"], ["uncertain"], []]);
  });

  it("dismisses only an uncertain decision, without sending anything", async () => {
    const decisions = createPendingDecisions();
    const send = delivers("uncertain");
    const asked = question("r1");
    decisions.add(asked, send);

    decisions.dismiss(asked.id);
    expect(decisions.questions).toHaveLength(1);

    await decisions.submit(asked.id, allow);
    decisions.dismiss(asked.id);
    expect(decisions.questions).toEqual([]);
    decisions.add(asked, send);
    expect(decisions.questions).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("still releases the sender when a dismissed question is answered elsewhere", async () => {
    const decisions = createPendingDecisions();
    const send = delivers("sent").mockResolvedValueOnce("uncertain");
    const asked = question("r1");
    decisions.add(asked, send);
    await decisions.submit(asked.id, allow);
    decisions.dismiss(asked.id);

    decisions.withdraw(() => true);
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.calls).toEqual([[allow], [cancelled]]);
    expect(decisions.settledAs(asked.id)).toBe("withdrawn");
  });

  it("forgets a dismissed question when it expires", async () => {
    const decisions = createPendingDecisions();
    const asked = question("r1", { ttlMs: 1000 });
    decisions.add(asked, delivers("uncertain"));
    await decisions.submit(asked.id, allow);
    decisions.dismiss(asked.id);
    await vi.advanceTimersByTimeAsync(1000);
    expect(decisions.isKnown(asked.id)).toBe(false);
  });

  it("keeps two servers that share a request ID apart", async () => {
    const decisions = createPendingDecisions();
    const one = controlledSend();
    const two = controlledSend();
    const onServerOne = question("shared", { serverId: "server-1" });
    const onServerTwo = question("shared", { serverId: "server-2" });
    decisions.add(onServerOne, one.send);
    decisions.add(onServerTwo, two.send);

    const result = decisions.submit(onServerOne.id, allow);
    decisions.dropServer("server-1");
    one.settle(0, "sent");

    expect(await result).toMatchObject({ ok: false });
    expect(two.send).not.toHaveBeenCalled();
    expect(decisions.questions).toMatchObject([{ id: onServerTwo.id, status: "pending" }]);
    expect(decisions.isKnown(onServerTwo.id)).toBe(true);
  });
});

describe("pending decisions record", () => {
  it("ignores a request delivered again while it is queued or after it was sent", async () => {
    const decisions = createPendingDecisions();
    const asked = question("r1");
    decisions.add(asked, delivers("sent"));
    decisions.add(asked, delivers("sent"));
    expect(decisions.questions).toHaveLength(1);

    await decisions.submit(asked.id, allow);
    decisions.add(asked, delivers("sent"));
    expect(decisions.questions).toEqual([]);
  });

  it("forgets the oldest settled decisions beyond its limit", async () => {
    const decisions = createPendingDecisions();
    for (let index = 0; index <= SETTLED_RECORD_LIMIT; index += 1) {
      const asked = question(`r${index}`);
      decisions.add(asked, delivers("sent"));
      await decisions.submit(asked.id, allow);
    }

    expect(decisions.settledAs(decisionId("server-1", "r0"))).toBeUndefined();
    expect(decisions.settledAs(decisionId("server-1", "r1"))).toBe("sent");
    expect(decisions.settledAs(decisionId("server-1", `r${SETTLED_RECORD_LIMIT}`))).toBe("sent");
  });
});

describe("pending decisions cleanup", () => {
  it("expires a pending decision", async () => {
    const decisions = createPendingDecisions();
    decisions.add(question("r1", { ttlMs: 1000 }), delivers("sent"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(decisions.questions).toEqual([]);
  });

  it("expires an uncertain decision", async () => {
    const decisions = createPendingDecisions();
    const asked = question("r1", { ttlMs: 1000 });
    decisions.add(asked, delivers("uncertain"));
    await decisions.submit(asked.id, allow);
    await vi.advanceTimersByTimeAsync(1000);
    expect(decisions.questions).toEqual([]);
  });

  it.each<[string, (decisions: ReturnType<typeof createPendingDecisions>) => Promise<unknown> | void]>([
    ["expiry", () => vi.advanceTimersByTimeAsync(1000)],
    ["session exit", (decisions) => decisions.dropSession("server-1", "session-1")],
    ["server removal", (decisions) => decisions.dropServer("server-1")],
  ])("does not let a late result bring back a decision that ended through %s", async (_ending, end) => {
    const decisions = createPendingDecisions();
    const link = controlledSend();
    const asked = question("r1", { ttlMs: 1000 });
    decisions.add(asked, link.send);

    const result = decisions.submit(asked.id, allow);
    await end(decisions);
    expect(await result).toEqual({ ok: false, error: "This question is no longer available." });
    expect(vi.getTimerCount()).toBe(0);

    link.settle(0, "unsent");
    await vi.advanceTimersByTimeAsync(0);
    expect(decisions.questions).toEqual([]);
    expect(decisions.settledAs(asked.id)).toBeUndefined();
  });

  it("does not let a late result touch a replacement with the same ID", async () => {
    const decisions = createPendingDecisions();
    const link = controlledSend();
    const asked = question("r1");
    decisions.add(asked, link.send);
    const result = decisions.submit(asked.id, allow);
    decisions.dropServer("server-1");
    decisions.add(asked, link.send);

    link.settle(0, "sent");
    await result;
    expect(decisions.questions).toMatchObject([{ id: asked.id, status: "pending" }]);
  });

  it("leaves other sessions and servers alone", () => {
    const decisions = createPendingDecisions();
    decisions.add(question("r1"), delivers("sent"));
    decisions.add(question("r2", { sessionId: "session-2" }), delivers("sent"));
    decisions.add(question("r3", { serverId: "server-2" }), delivers("sent"));

    decisions.dropSession("server-1", "session-1");
    expect(decisions.questions.map(({ id }) => id)).toEqual(["server-1:r2", "server-2:r3"]);
    decisions.dropServer("server-1");
    expect(decisions.questions.map(({ id }) => id)).toEqual(["server-2:r3"]);
  });
});

describe("pending decisions withdrawal", () => {
  const withdrawAll = (): boolean => true;

  it("releases the sender of a pending question and remembers it", async () => {
    const decisions = createPendingDecisions();
    const send = delivers("sent");
    const asked = question("r1", { ttlMs: 1000 });
    decisions.add(asked, send);

    decisions.withdraw(withdrawAll);

    expect(send.mock.calls).toEqual([[cancelled]]);
    expect(decisions.questions).toEqual([]);
    expect(decisions.isKnown(asked.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(decisions.settledAs(asked.id)).toBe("withdrawn");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets a reply in flight finish instead of cancelling over it", async () => {
    const decisions = createPendingDecisions();
    const link = controlledSend();
    const asked = question("r1");
    decisions.add(asked, link.send);

    const result = decisions.submit(asked.id, allow);
    decisions.withdraw(withdrawAll);
    expect(decisions.questions).toEqual([]);
    expect(link.send).toHaveBeenCalledTimes(1);

    link.settle(0, "sent");
    expect(await result).toEqual({ ok: true });
    expect(link.send).toHaveBeenCalledTimes(1);
    expect(decisions.settledAs(asked.id)).toBe("sent");
  });

  it.each<ReplyDelivery>(["unsent", "uncertain"])("releases the sender once a withdrawn reply ends %s", async (delivery) => {
    const decisions = createPendingDecisions();
    const link = controlledSend();
    const asked = question("r1");
    decisions.add(asked, link.send);

    const result = decisions.submit(asked.id, allow);
    decisions.withdraw(withdrawAll);
    decisions.withdraw(withdrawAll);
    link.settle(0, delivery);
    await result;

    expect(link.send.mock.calls).toEqual([[allow], [cancelled]]);
    expect(decisions.questions).toEqual([]);
  });

  it("does not cancel a withdrawn reply whose session ended before it settled", async () => {
    const decisions = createPendingDecisions();
    const link = controlledSend();
    const asked = question("r1");
    decisions.add(asked, link.send);

    const result = decisions.submit(asked.id, allow);
    decisions.withdraw(withdrawAll);
    decisions.dropSession("server-1", "session-1");
    await result;
    link.settle(0, "uncertain");
    await vi.advanceTimersByTimeAsync(0);
    expect(link.send).toHaveBeenCalledTimes(1);
  });

  it("sends a cancellation that could not leave again once the server is back, until it is sent", async () => {
    const decisions = createPendingDecisions();
    const send = delivers("sent").mockResolvedValueOnce("uncertain").mockResolvedValueOnce("unsent");
    const asked = question("r1");
    decisions.add(asked, send);
    const result = decisions.submit(asked.id, allow);
    decisions.withdraw(withdrawAll);
    await result;
    await vi.advanceTimersByTimeAsync(0);
    expect(send.mock.calls).toEqual([[allow], [cancelled]]);

    decisions.releaseWithdrawnSenders("server-2");
    expect(send).toHaveBeenCalledTimes(2);
    decisions.releaseWithdrawnSenders("server-1");
    decisions.releaseWithdrawnSenders("server-1");
    await vi.advanceTimersByTimeAsync(0);
    decisions.releaseWithdrawnSenders("server-1");

    expect(send.mock.calls).toEqual([[allow], [cancelled], [cancelled]]);
    expect(decisions.questions).toEqual([]);
    expect(decisions.settledAs(asked.id)).toBe("withdrawn");
  });

  it.each<[string, (decisions: ReturnType<typeof createPendingDecisions>) => Promise<unknown> | void]>([
    ["expiry", () => vi.advanceTimersByTimeAsync(1000)],
    ["session exit", (decisions) => decisions.dropSession("server-1", "session-1")],
    ["server removal", (decisions) => decisions.dropServer("server-1")],
  ])("gives up on an unsent cancellation after %s", async (_ending, end) => {
    const decisions = createPendingDecisions();
    const send = delivers("unsent");
    decisions.add(question("r1", { ttlMs: 1000 }), send);
    decisions.withdraw(withdrawAll);
    await vi.advanceTimersByTimeAsync(0);
    await end(decisions);

    decisions.releaseWithdrawnSenders("server-1");
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases the sender of an uncertain decision", async () => {
    const decisions = createPendingDecisions();
    const send = delivers("uncertain");
    const asked = question("r1");
    decisions.add(asked, send);
    await decisions.submit(asked.id, allow);

    decisions.withdraw(withdrawAll);

    expect(send.mock.calls).toEqual([[allow], [cancelled]]);
    expect(decisions.questions).toEqual([]);
  });
});
