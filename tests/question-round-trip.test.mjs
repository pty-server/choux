import { test, beforeAll, afterAll, afterEach } from "vitest";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { createApiClient } from "../src/kernel/transport/api.ts";
import { createServerRegistry } from "../src/kernel/servers/serverRegistry.svelte.ts";

const cliPath = fileURLToPath(new URL("../../ptys/dist/cli.js", import.meta.url));
const integrations = fileURLToPath(new URL("../integrations", import.meta.url));
const token = "choux-question-token";
const options = [{ id: "allow", label: "Yes" }, { id: "deny", label: "No" }];
const processes = new Set();
const connections = [];

let home;
let baseUrl;
let api;
let workspaceId;

function tempDirectory(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

async function waitFor(predicate, timeoutMs = 5000, intervalMs = 20) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await predicate();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("waitFor: timed out");
}

function isolatedEnv(overrides = {}) {
  const inherited = Object.entries(process.env).filter(([name]) => !/^(PTYS_|TMUX|XDG_RUNTIME_DIR$)/.test(name));
  return { ...Object.fromEntries(inherited), HOME: home, ...overrides };
}

function start(command, args, env, input = "") {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: isolatedEnv(env) });
  child.stdin.end(input);
  processes.add(child);
  const output = { child, stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => (output.stdout += chunk));
  child.stderr.on("data", (chunk) => (output.stderr += chunk));
  output.finished = new Promise((resolve) => child.once("close", (code) => {
    processes.delete(child);
    resolve(code);
  }));
  return output;
}

function ptys(args, env) {
  return start(process.execPath, [cliPath, ...args], env);
}

function commandsForHooks() {
  const directory = tempDirectory("choux-question-bin-");
  writeFileSync(join(directory, "ptys"), `#!/bin/sh\nexec '${process.execPath}' '${cliPath}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(directory, "tmux"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return directory;
}

async function startApp() {
  const endpointFile = join(tempDirectory("choux-question-app-"), "endpoint");
  const session = await api.createSession({
    workspaceId,
    cmd: "sh",
    args: ["-c", "printf %s \"$PTYS_EVENT_ENDPOINT\" > \"$ENDPOINT_FILE\"; exec cat"],
    env: { ENDPOINT_FILE: endpointFile },
    cols: 80,
    rows: 24,
  });
  const endpoint = await waitFor(() => {
    try {
      return readFileSync(endpointFile, "utf8") || undefined;
    } catch {
      return undefined;
    }
  });
  const env = { PTYS_EVENT_ENDPOINT: endpoint };
  return {
    sessionId: session.id,
    ask(message, { timeoutSeconds = 20, origin } = {}) {
      const event = { type: "choux.question", data: { message, options, ...(origin === undefined ? {} : { origin }) } };
      const sender = ptys(["event", "--request", "--timeout", String(timeoutSeconds), JSON.stringify(event)], env);
      return {
        async reply() {
          const code = await sender.finished;
          assert.equal(code, 0, sender.stderr);
          return JSON.parse(sender.stdout);
        },
        async failure() {
          assert.notEqual(await sender.finished, 0, sender.stdout);
          return sender.stderr;
        },
      };
    },
    runHook(script, payload) {
      const hookEnv = { ...env, PATH: `${commandsForHooks()}:/usr/bin:/bin`, PYTHONDONTWRITEBYTECODE: "1" };
      return start("python3", [join(integrations, script)], hookEnv, JSON.stringify(payload));
    },
    async report(data) {
      const sender = ptys(["event", JSON.stringify({ type: "choux.agent.state", data: { agent: "opencode", ...data } })], env);
      assert.equal(await sender.finished, 0, sender.stderr);
    },
  };
}

async function connectClient() {
  const sockets = [];
  const registry = createServerRegistry({
    createEventSocket: (url, protocols) => {
      const socket = new WebSocket(url, protocols);
      const connection = { socket, sent: [], received: [] };
      socket.on("message", (data) => connection.received.push(JSON.parse(data.toString())));
      const send = socket.send.bind(socket);
      socket.send = (frame) => {
        connection.sent.push(JSON.parse(frame));
        send(frame);
      };
      sockets.push(connection);
      return socket;
    },
  });
  const conn = await registry.addServer({ url: baseUrl, token });
  const connection = { registry, serverId: conn.config.id };
  connections.push(connection);
  await waitFor(() => (sockets[0]?.socket.readyState === WebSocket.OPEN ? true : undefined));
  return {
    registry,
    connection: sockets[0],
    questions: () => registry.pendingQuestions,
    question: (message) => waitFor(() => registry.pendingQuestions.find((question) => question.message === message)),
    gone: (message) => waitFor(() => (registry.pendingQuestions.some((question) => question.message === message) ? undefined : true)),
  };
}

beforeAll(async () => {
  home = tempDirectory("choux-question-home-");
  const port = 20000 + Math.floor(Math.random() * 40000);
  const server = ptys(["server", "--listen", `127.0.0.1:${port}`, "--token", token]);
  await waitFor(() => (server.stdout.includes("listening") ? true : undefined));
  baseUrl = `http://127.0.0.1:${port}`;
  api = createApiClient({ baseUrl, token });
  workspaceId = (await api.createWorkspace({ path: tempDirectory("choux-question-workspace-") })).id;
});

afterEach(async () => {
  for (const { registry, serverId } of connections.splice(0)) await registry.removeServer(serverId);
});

afterAll(() => {
  for (const child of processes) child.kill();
});

test("the app that asked receives exactly the answer and note given in Choux", async () => {
  const app = await startApp();
  const client = await connectClient();
  const asked = app.ask("Apply the change?");

  const question = await client.question("Apply the change?");
  assert.equal(question.sessionId, app.sessionId);
  assert.equal(question.status, "pending");
  assert.deepEqual(question.options, options);
  assert.equal(question.ttlMs, 20_000);
  assert.deepEqual(await client.registry.answerQuestion(question.id, { answer: "allow", note: "Only this file - zażółć" }), { ok: true });

  assert.deepEqual(await asked.reply(), { answer: "allow", note: "Only this file - zażółć" });
  assert.deepEqual(client.questions(), []);
});

test("a cancelled question returns the sender to its own prompt", async () => {
  const app = await startApp();
  const client = await connectClient();
  const asked = app.ask("Cancel me?");

  const question = await client.question("Cancel me?");
  await client.registry.answerQuestion(question.id, { cancelled: true });

  assert.deepEqual(await asked.reply(), { cancelled: true });
});

test("an expired question leaves the queue, times out its sender and takes no late answer", async () => {
  const app = await startApp();
  const client = await connectClient();
  const asked = app.ask("Quickly?", { timeoutSeconds: 1 });

  const question = await client.question("Quickly?");
  await client.gone("Quickly?");
  const late = await client.registry.answerQuestion(question.id, { answer: "allow" });

  assert.equal(late.ok, false);
  assert.match(await asked.failure(), /timed out/);
  assert.deepEqual(client.connection.sent, []);
});

test("a settled permission withdraws its question and no other", async () => {
  const app = await startApp();
  const client = await connectClient();
  const origin = { agent: "opencode", agentSessionId: "ses_1", toolUseId: "call_1", at: Date.now() };
  const first = app.ask("First permission?", { origin: { ...origin, permissionId: "per_1" } });
  const second = app.ask("Second permission?", { origin: { ...origin, permissionId: "per_2" } });
  await client.question("First permission?");
  const remaining = await client.question("Second permission?");

  await app.report({ event: "PermissionDenied", at: Date.now(), agentSessionId: "ses_1", toolUseId: "call_1", permissionId: "per_1", permissionDecision: "denied" });

  assert.deepEqual(await first.reply(), { cancelled: true });
  assert.deepEqual(client.questions().map(({ id }) => id), [remaining.id]);
  await client.registry.answerQuestion(remaining.id, { answer: "deny" });
  assert.deepEqual(await second.reply(), { answer: "deny" });
});

test("a question that arrives after its settlement is released at once", async () => {
  const app = await startApp();
  const client = await connectClient();
  const run = { agentSessionId: "ses_2", permissionId: "per_3" };

  await app.report({ ...run, event: "PreToolUse", at: Date.now(), permissionDecision: "approved" });
  const asked = app.ask("Already settled?", { origin: { ...run, agent: "opencode", at: Date.now() } });

  assert.deepEqual(await asked.reply(), { cancelled: true });
  assert.deepEqual(client.questions(), []);
});

test("a second reply to one question never replaces the first", async () => {
  const app = await startApp();
  const client = await connectClient();
  const asked = app.ask("Once?");
  const question = await client.question("Once?");

  const results = await Promise.all([
    client.registry.answerQuestion(question.id, { answer: "allow" }),
    client.registry.answerQuestion(question.id, { answer: "deny" }),
  ]);

  assert.deepEqual(results.map(({ ok }) => ok), [true, false]);
  assert.deepEqual(await asked.reply(), { answer: "allow" });
  const [{ requestId }] = client.connection.sent;
  client.connection.socket.send(JSON.stringify({ t: "event.reply", requestId, event: { type: "choux.question.answer", data: { answer: "deny" } } }));
  const refusal = await waitFor(() => client.connection.received.find(({ t }) => t === "error"));
  assert.match(refusal.reason, /unknown or expired/);
});

test("of two clients the first reply wins, and the settlement clears the other one", async () => {
  const app = await startApp();
  const [desk, laptop] = await Promise.all([connectClient(), connectClient()]);
  const origin = { agent: "opencode", agentSessionId: "ses_4", permissionId: "per_4", at: Date.now() };
  const asked = app.ask("On both?", { origin });
  const [onDesk, onLaptop] = await Promise.all([desk.question("On both?"), laptop.question("On both?")]);
  assert.notEqual(onDesk.serverId, onLaptop.serverId);

  await desk.registry.answerQuestion(onDesk.id, { answer: "deny", note: "not now" });
  assert.deepEqual(await asked.reply(), { answer: "deny", note: "not now" });
  assert.deepEqual(laptop.questions().map(({ id }) => id), [onLaptop.id]);

  await app.report({ event: "PermissionDenied", at: Date.now(), agentSessionId: "ses_4", permissionId: "per_4", permissionDecision: "denied" });
  await laptop.gone("On both?");
});

test("a session that exits takes its question along", async () => {
  const app = await startApp();
  const client = await connectClient();
  const asked = app.ask("Still there?");
  await client.question("Still there?");

  await api.deleteSession(app.sessionId);

  assert.match(await asked.failure(), /session ended/);
  await client.gone("Still there?");
  assert.deepEqual(client.connection.sent, []);
});

test.each([
  ["claude-code", "claude-code/scripts", "prompt_id"],
  ["codex", "codex", "turn_id"],
])("the %s hooks bring the answer back to the agent, and end a question answered elsewhere", async (agent, scripts, turnField) => {
  const app = await startApp();
  const client = await connectClient();
  const payload = { session_id: "run-1", [turnField]: "turn-1", cwd: "/work", tool_name: "Bash", tool_input: { command: "npm test" } };
  const ask = () => app.runHook(`${scripts}/choux_permission_request.py`, { ...payload, hook_event_name: "PermissionRequest" });
  const report = async (event) => {
    const hook = app.runHook(`${scripts}/choux_agent_state.py`, { ...payload, hook_event_name: event });
    assert.equal(await hook.finished, 0, hook.stderr);
  };
  const activities = () => Object.values(client.registry.servers[0].agentStates).map((state) => [state.agent, state.activity]);

  await report("PermissionRequest");
  const denied = ask();
  const [asked] = await waitFor(() => (client.questions().length > 0 ? client.questions() : undefined));
  assert.equal(asked.blocks[0].command, "npm test");
  await waitFor(() => (activities().length > 0 ? true : undefined));
  assert.deepEqual(activities(), [[agent, "waiting"]]);
  await client.registry.answerQuestion(asked.id, { answer: "deny", note: "Run the linter first" });
  assert.equal(await denied.finished, 0, denied.stderr);
  assert.deepEqual(JSON.parse(denied.stdout).hookSpecificOutput.decision, { behavior: "deny", message: "Run the linter first" });

  const answeredElsewhere = ask();
  await waitFor(() => (client.questions().length > 0 ? true : undefined));
  await report("Stop");
  assert.equal(await answeredElsewhere.finished, 0, answeredElsewhere.stderr);
  assert.equal(answeredElsewhere.stdout, "");
  assert.deepEqual(client.questions(), []);
  assert.deepEqual(activities(), [[agent, "idle"]]);
});
