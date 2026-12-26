import { ChouxAgentState } from "./choux-agent-state.js";
import { ChouxPermission } from "./choux-permission.js";

const TICK_MS = 250;
const AUTOMATIC_REPLY_GRACE_MS = 250;
const QUIET_TICKS_WHEN_IDLE = 2;
const TICKS_UNTIL_CHECKED = 8;
const UNLOAD_LIMIT_MS = 1_000;
const PENDING_LOOKUP_LIMIT_MS = 1_000;
const MAX_REMEMBERED = 512;

const TOOL_NAMES_1X = { shell: "bash", subagent: "task" };

function toolName(name) {
  return Object.hasOwn(TOOL_NAMES_1X, name) ? TOOL_NAMES_1X[name] : name;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function remember(entries, key, value) {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > MAX_REMEMBERED) entries.delete(entries.keys().next().value);
}

function pause(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function permissionRequest({ id, sessionID, action, resources, save, metadata, message, source }) {
  return {
    id,
    sessionID,
    permission: toolName(action),
    patterns: resources,
    always: save ?? [],
    metadata: metadata ?? {},
    message,
    ...(source?.type === "tool" ? { tool: { messageID: source.messageID, callID: source.id } } : {}),
  };
}

function reportedArguments(args) {
  return { filePath: args.path, name: args.id, ...args };
}

function connect(context) {
  const { session: sessions, location } = context.data;
  const plugins = new Map();
  const parents = new Map();
  const calls = new Map();
  const seen = new Map();
  const open = new Map();
  const runningSubagents = new Map();
  const endedRuns = new Map();
  let shown;
  let announced;
  let busy = false;
  let quietTicks = 0;
  let hasAnnounced = false;
  let isTicking = false;
  let delivered = Promise.resolve();
  let queue = Promise.resolve();

  const callKey = (sessionID, callID) => `${sessionID}\n${callID}`;

  const rootOf = (sessionID) => {
    let root = sessionID;
    for (let depth = 0; parents.has(root) && depth < MAX_REMEMBERED; depth += 1) root = parents.get(root);
    return sessions.root(root) ?? root;
  };
  const main = () => (shown === undefined ? undefined : rootOf(shown));
  const isShown = (sessionID) => shown !== undefined && rootOf(sessionID) === main();
  const family = () => (shown === undefined ? [] : [...new Set([main(), ...(sessions.family(main()) ?? [])])]);
  const isRunning = () => family().some((sessionID) => sessions.status(sessionID) === "running");
  const forwarded = () => [...open.values()].filter((entry) => entry.plugins !== undefined);
  const isFollowed = (sessionID) => isShown(sessionID) || forwarded().some(({ request }) => request.sessionID === sessionID);

  const client = {
    permission: {
      reply({ requestID, reply, ...note }) {
        const { sessionID } = open.get(requestID).request;
        return context.client.permission.reply({ sessionID, requestID, decision: reply, ...note });
      },
    },
  };

  const pluginsFor = async (sessionID) => {
    const known = sessionID === undefined ? undefined : sessions.get(sessionID)?.location?.directory;
    const directory = known ?? context.location?.directory ?? location.default()?.directory;
    if (!plugins.has(directory)) {
      plugins.set(directory, {
        reporter: await ChouxAgentState({ directory, trackDelivery: (delivery) => { delivered = delivery; } }),
        bridge: await ChouxPermission({ client, directory }),
      });
    }
    return plugins.get(directory);
  };

  const reportEvent = async (type, properties, { reporter } = {}) => {
    const target = reporter ?? (await pluginsFor(properties.sessionID)).reporter;
    await target.event({ event: { type, properties } });
    await delivered;
  };
  const reportHook = async (name, input, output) => {
    const { reporter } = await pluginsFor(input.sessionID);
    await reporter[name](input, output);
    await delivered;
  };

  const activeSubagents = () => [
    ...runningSubagents.values(),
    ...[...calls.values()].filter(({ tool, args }) => tool === "task" && args !== undefined),
  ].filter(({ sessionID }) => isShown(sessionID));

  const announce = async () => {
    hasAnnounced = true;
    announced = main();
    busy = isRunning();
    quietTicks = 0;
    await reportEvent("session.idle", {});
    if (busy) {
      for (const call of activeSubagents()) await reportHook("tool.execute.before", call, { args: call.args });
      await reportHook("chat.message", { sessionID: main() });
    }
    for (const entry of forwarded()) {
      if (isShown(entry.request.sessionID)) await reportEvent("permission.asked", entry.request, entry.plugins);
    }
  };

  const reportFrom = async (sessionID, report) => {
    if (!isShown(sessionID)) return;
    busy = true;
    quietTicks = 0;
    await report();
  };

  const storedCall = (sessionID, source) => {
    const content = sessions.message.get(sessionID, source.messageID)?.content;
    const part = Array.isArray(content) ? content.find(({ type, id }) => type === "tool" && id === source.id) : undefined;
    return part === undefined ? undefined : { tool: toolName(part.name), args: isRecord(part.state?.input) ? part.state.input : {} };
  };

  const callAsking = ({ sessionID, source }) => {
    if (source?.type !== "tool") return undefined;
    const known = calls.get(callKey(sessionID, source.id));
    return known?.args === undefined ? storedCall(sessionID, source) ?? known : known;
  };

  const stillPending = async (sessionID) => {
    try {
      const listed = await Promise.race([context.client.permission.list({ sessionID }), pause(PENDING_LOOKUP_LIMIT_MS)]);
      return listed === undefined ? undefined : new Set(listed.map(({ id }) => id));
    } catch {
      return undefined;
    }
  };

  const forward = async (asked) => {
    const entry = open.get(asked.id);
    if (entry === undefined) return;
    const pending = await stillPending(asked.sessionID);
    if (pending?.has(asked.id) === false) {
      open.delete(asked.id);
      return;
    }
    if (!isShown(asked.sessionID)) {
      open.delete(asked.id);
      seen.delete(asked.id);
      return;
    }
    entry.plugins = await pluginsFor(asked.sessionID);
    const call = callAsking(asked);
    if (call !== undefined) {
      await entry.plugins.bridge["tool.execute.before"]({ tool: call.tool, sessionID: asked.sessionID, callID: asked.source.id }, { args: call.args });
    }
    await reportEvent("permission.asked", entry.request, entry.plugins);
    void entry.plugins.bridge.event({ event: { type: "permission.asked", properties: entry.request } }).catch(() => undefined);
  };

  const permissionAsked = (asked) => {
    if (seen.has(asked.id) || !isShown(asked.sessionID)) return;
    remember(seen, asked.id, true);
    const timer = setTimeout(() => enqueue(() => forward(asked)), AUTOMATIC_REPLY_GRACE_MS);
    open.set(asked.id, { request: permissionRequest(asked), timer });
  };

  const forget = (id) => {
    const entry = open.get(id);
    clearTimeout(entry?.timer);
    open.delete(id);
    void entry?.plugins?.bridge.event({ event: { type: "permission.replied", properties: { requestID: id } } });
  };

  const permissionReplied = async (replied) => {
    const entry = open.get(replied.requestID);
    remember(seen, replied.requestID, true);
    const wasFollowed = isFollowed(replied.sessionID);
    forget(replied.requestID);
    if (entry?.plugins === undefined || !wasFollowed) return;
    await reportEvent("permission.replied", replied, entry.plugins);
    if (!busy || !isShown(replied.sessionID)) await announce();
  };

  const toolCalled = async ({ sessionID, assistantMessageID, id, input }) => {
    const key = callKey(sessionID, id);
    const args = isRecord(input) ? input : {};
    const tool = calls.get(key)?.tool ?? storedCall(sessionID, { messageID: assistantMessageID, id })?.tool;
    remember(calls, key, { tool, args, sessionID, callID: id });
    if (tool === "task") endedRuns.delete(args.sessionID);
    await reportFrom(sessionID, () => reportHook("tool.execute.before", { tool, sessionID, callID: id }, { args: reportedArguments(args) }));
  };

  const abandon = async ({ request, plugins: asking }) => {
    forget(request.id);
    if (asking === undefined) return;
    await reportEvent("permission.abandoned", { id: request.id, sessionID: request.sessionID, callID: request.tool?.callID }, asking);
  };

  const abandonEnded = async (sessionID, callID) => {
    const candidates = [...open.values()].filter(({ request }) => (
      request.sessionID === sessionID && (callID === undefined || request.tool?.callID === callID)
    ));
    if (candidates.length === 0) return;
    const pending = await stillPending(sessionID);
    if (pending === undefined) {
      for (const entry of candidates) entry.isUnverified = true;
      return;
    }
    const ended = candidates.filter(({ request }) => !pending.has(request.id));
    for (const entry of ended) await abandon(entry);
    if (ended.some(({ plugins: asking }) => asking !== undefined)) await announce();
  };

  const toolEnded = async ({ sessionID, assistantMessageID, id, metadata }) => {
    const key = callKey(sessionID, id);
    const { tool, args } = calls.get(key) ?? storedCall(sessionID, { messageID: assistantMessageID, id }) ?? {};
    calls.delete(key);
    await abandonEnded(sessionID, id);
    const child = tool === "task" && metadata?.status === "running" ? metadata.sessionID : undefined;
    const startsSubagent = child !== undefined && !runningSubagents.has(child) && !endedRuns.delete(child);
    const isStillAsking = forwarded().some(({ request }) => request.sessionID === sessionID && request.tool?.callID === id);
    if (startsSubagent) remember(runningSubagents, child, { tool, args, sessionID, callID: id });
    else if (!isStillAsking) await reportFrom(sessionID, () => reportHook("tool.execute.after", { tool, sessionID, callID: id }));
  };

  const runEnded = async ({ sessionID }) => {
    const call = runningSubagents.get(sessionID);
    if (call === undefined) remember(endedRuns, sessionID, true);
    else await reportFrom(call.sessionID, () => reportHook("tool.execute.after", call));
    runningSubagents.delete(sessionID);
    await abandonEnded(sessionID);
  };

  const handlers = {
    "session.created": ({ sessionID, parentID }) => {
      if (parentID) remember(parents, sessionID, parentID);
    },
    "session.execution.started": ({ sessionID }) => reportFrom(sessionID, () => reportHook("chat.message", { sessionID })),
    "session.execution.succeeded": runEnded,
    "session.execution.failed": runEnded,
    "session.execution.interrupted": runEnded,
    "session.tool.input.started": ({ sessionID, id, name }) => remember(calls, callKey(sessionID, id), { tool: toolName(name), sessionID, callID: id }),
    "session.tool.called": toolCalled,
    "session.tool.success": toolEnded,
    "session.tool.failed": toolEnded,
    "session.compaction.started": ({ sessionID }) => reportFrom(sessionID, () => reportHook("experimental.session.compacting", { sessionID })),
    "session.deleted": async ({ sessionID }) => {
      const wasFollowed = isFollowed(sessionID);
      for (const [requestID, { request }] of open) if (request.sessionID === sessionID) forget(requestID);
      if (!wasFollowed) return;
      await reportEvent("session.deleted", { sessionID });
      if (sessionID !== main()) await announce();
    },
    "permission.asked": permissionAsked,
    "permission.replied": permissionReplied,
  };

  const followRoute = async () => {
    const route = context.ui.router.current();
    if (route.type === "session") shown = route.sessionID;
    else if (route.type === "home") shown = undefined;
    if (!hasAnnounced || main() !== announced) await announce();
    for (const sessionID of family()) {
      for (const asked of sessions.permission.list(sessionID) ?? []) permissionAsked(asked);
    }
  };

  const isUnlisted = ({ request }) => {
    const listed = sessions.permission.list(request.sessionID);
    return isShown(request.sessionID) && listed !== undefined && !listed.some(({ id }) => id === request.id);
  };

  const dropMissed = async () => {
    for (const entry of open.values()) {
      const isDoubtful = entry.isUnverified === true || isUnlisted(entry);
      entry.doubtfulTicks = isDoubtful ? (entry.doubtfulTicks ?? 0) + 1 : 0;
      if (entry.doubtfulTicks < TICKS_UNTIL_CHECKED) continue;
      entry.doubtfulTicks = 0;
      const pending = await stillPending(entry.request.sessionID);
      if (pending === undefined) continue;
      entry.isUnverified = false;
      if (pending.has(entry.request.id)) continue;
      await abandon(entry);
      await announce();
    }
  };

  const noticeIdle = async () => {
    const running = isRunning();
    quietTicks = running ? 0 : quietTicks + 1;
    if (running && !busy) await announce();
    if (busy && quietTicks >= QUIET_TICKS_WHEN_IDLE) {
      busy = false;
      for (const [child, call] of runningSubagents) if (isShown(call.sessionID)) runningSubagents.delete(child);
      for (const [key, call] of calls) if (isShown(call.sessionID)) calls.delete(key);
      if (forwarded().some(({ request }) => isShown(request.sessionID))) await announce();
      else await reportEvent("session.idle", { sessionID: main() });
    }
  };

  function enqueue(work) {
    queue = queue.then(work).catch(() => undefined);
    return queue;
  }

  return {
    received({ type, data }) {
      if (!Object.hasOwn(handlers, type) || !isRecord(data)) return;
      void enqueue(async () => {
        await followRoute();
        await handlers[type](data);
      });
    },
    tick() {
      if (isTicking) return;
      isTicking = true;
      void enqueue(async () => {
        isTicking = false;
        await followRoute();
        await dropMissed();
        await noticeIdle();
      });
    },
    disconnect() {
      for (const { timer } of open.values()) clearTimeout(timer);
      const farewell = enqueue(async () => {
        const left = new Set([main(), ...forwarded().map(({ request }) => request.sessionID)]);
        for (const id of open.keys()) forget(id);
        for (const sessionID of left) await reportEvent("session.deleted", { sessionID });
      });
      return Promise.race([farewell, pause(UNLOAD_LIMIT_MS)]);
    },
  };
}

export default {
  id: "choux",
  setup(context) {
    const connection = connect(context);
    const stopListening = context.data.listen(({ details }) => connection.received(details));
    const timer = setInterval(() => connection.tick(), TICK_MS);
    connection.tick();
    return async () => {
      stopListening();
      clearInterval(timer);
      await connection.disconnect();
    };
  },
};
