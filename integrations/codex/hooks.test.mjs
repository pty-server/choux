import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const PERMISSION_SCRIPT = join(here, "choux_permission_request.py");
const STATE_SCRIPT = join(here, "choux_agent_state.py");

let workDir;
let binDir;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "choux-codex-"));
  binDir = join(workDir, "bin");
  mkdirSync(binDir);
  shim("tmux", "process.exit(1);");
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function shim(name, body) {
  const path = join(binDir, name);
  writeFileSync(path, `#!${process.execPath}\n${body}\n`);
  chmodSync(path, 0o755);
}

/** `ptys` stand-in: records the endpoint it was handed and replays a scripted reply
 * per attempt, so endpoint ordering and retry are observable. */
function fakePtys(attempts) {
  writeFileSync(join(workDir, "plan.json"), JSON.stringify(attempts));
  shim("ptys", `
const fs = require("node:fs");
const dir = ${JSON.stringify(workDir)};
const calls = fs.existsSync(dir + "/calls.json") ? JSON.parse(fs.readFileSync(dir + "/calls.json", "utf8")) : [];
calls.push({ argv: process.argv.slice(2), endpoint: process.env.PTYS_EVENT_ENDPOINT });
fs.writeFileSync(dir + "/calls.json", JSON.stringify(calls));
const plan = JSON.parse(fs.readFileSync(dir + "/plan.json", "utf8"));
const step = plan[calls.length - 1] ?? { exit: 1 };
if (step.hang) { setTimeout(() => {}, 600000); } else {
  if (step.stdout) process.stdout.write(step.stdout);
  process.exit(step.exit ?? 0);
}
`);
}

function fakeTmux(value) {
  shim("tmux", `
if (process.argv[2] === "show-environment") process.stdout.write("PTYS_EVENT_ENDPOINT=" + ${JSON.stringify(value)} + "\\n");
`);
}

function calls() {
  const path = join(workDir, "calls.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
}

function run(script, input, env = {}) {
  return new Promise((resolve) => {
    const child = spawn("python3", [script], {
      env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: workDir, PYTHONDONTWRITEBYTECODE: "1", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

const bashRequest = {
  session_id: "codex-session-1",
  hook_event_name: "PermissionRequest",
  cwd: "/workspace",
  tool_name: "Bash",
  tool_input: { command: "npm test" },
};

function question() {
  const [call] = calls();
  return JSON.parse(call.argv[call.argv.length - 1]);
}

function decision(stdout) {
  return JSON.parse(stdout).hookSpecificOutput;
}

describe("choux_permission_request.py", () => {
  it("leaves Codex to its own prompt when no endpoint is set", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    const result = await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest));

    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(calls()).toEqual([]);
  });

  it("falls back on malformed hook input", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    const result = await run(PERMISSION_SCRIPT, "not json", { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(result.stdout).toBe("");
    expect(calls()).toEqual([]);
  });

  it("falls back when ptys is not installed", async () => {
    const result = await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(result).toMatchObject({ code: 0, stdout: "" });
  });

  it("falls back when ptys exits non-zero", async () => {
    fakePtys([{ exit: 1 }]);
    const result = await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(result.stdout).toBe("");
  });

  it("falls back when the request outlasts its timeout", async () => {
    fakePtys([{ hang: true }]);
    const result = await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), {
      PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events",
      CHOUX_QUESTION_TIMEOUT_SECONDS: "1",
    });

    expect(result).toMatchObject({ code: 0, stdout: "" });
    // Empty output alone would also pass if the question were never asked at all.
    expect(calls()).toHaveLength(1);
  });

  it("spends its whole budget on the question rather than rounding it away", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), {
      PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events",
      CHOUX_QUESTION_TIMEOUT_SECONDS: "1",
    });

    const [call] = calls();
    expect(call.argv[call.argv.indexOf("--timeout") + 1]).toBe("1");
  });

  it("falls back when Choux cancels the question", async () => {
    fakePtys([{ exit: 0, stdout: '{"cancelled":true}' }]);
    const result = await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(result.stdout).toBe("");
  });

  it("falls back on a malformed or unknown reply", async () => {
    fakePtys([{ exit: 0, stdout: "]" }]);
    expect((await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" })).stdout).toBe("");

    rmSync(join(workDir, "calls.json"), { force: true });
    fakePtys([{ exit: 0, stdout: '{"answer":"allow-always"}' }]);
    expect((await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" })).stdout).toBe("");
  });

  it("turns an allow answer into the Codex allow decision", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    const result = await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(decision(result.stdout)).toEqual({ hookEventName: "PermissionRequest", decision: { behavior: "allow" } });
  });

  it("turns a deny answer into the Codex deny decision", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"deny"}' }]);
    const result = await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(decision(result.stdout)).toEqual({ hookEventName: "PermissionRequest", decision: { behavior: "deny" } });
  });

  it("passes a denial note back as the reason Codex is given", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"deny","note":"run it in CI instead"}' }]);
    const result = await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(decision(result.stdout).decision).toEqual({ behavior: "deny", message: "run it in CI instead" });
  });

  it("never returns a reserved output field", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    const result = await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(result.stdout).not.toMatch(/updatedPermissions|updatedInput|interrupt/);
    expect(question().data.options.map((option) => option.id)).toEqual(["allow", "deny"]);
  });

  it("sends a Bash request as a command block without a guessed working directory", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    const { data } = question();
    expect(data.blocks).toEqual([{ kind: "command", command: "npm test" }]);
    expect(data.title).toBe("Run a command");
  });

  it("renders apply_patch updates as the same native diff blocks used by Claude Code", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"deny"}' }]);
    const patch = `*** Begin Patch
*** Update File: src/app.ts
@@
-const port = 3000
+const port = 8080
*** Add File: src/ready.ts
+export const ready = true;
*** End of File
*** Delete File: obsolete.txt
*** End Patch`;
    const target = join(workDir, "untouched.txt");
    writeFileSync(target, "original");
    await run(PERMISSION_SCRIPT, JSON.stringify({
      ...bashRequest,
      tool_name: "apply_patch",
      tool_input: { command: patch },
    }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(question().data.blocks).toEqual([
      { kind: "diff", path: "src/app.ts", before: "const port = 3000", after: "const port = 8080" },
      { kind: "diff", path: "src/ready.ts", before: "", after: "export const ready = true;" },
      { kind: "fields", title: "Delete a file", fields: [{ label: "File", value: "obsolete.txt" }] },
    ]);
    expect(readFileSync(target, "utf8")).toBe("original");
  });

  it("falls back to a clipped raw patch when its envelope is not recognised", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"deny"}' }]);
    const patch = `*** Begin Patch\n${"x".repeat(9000)}\n*** End Patch`;
    await run(PERMISSION_SCRIPT, JSON.stringify({
      ...bashRequest,
      tool_name: "apply_patch",
      tool_input: { command: patch },
    }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    const [block] = question().data.blocks;
    expect(block).toMatchObject({ kind: "command", badges: ["patch", "5,030 characters not shown"] });
    expect(block.command.length).toBeLessThan(patch.length);
    expect(block.command).toContain("[truncated]");
  });

  it("sends an ordinary patch whole instead of clipping it to a preview", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"deny"}' }]);
    const body = Array.from({ length: 400 }, (_, index) => `+line ${index}: ${"filler ".repeat(6)}`).join("\n");
    const patch = `*** Begin Patch\n*** Add File: src/big.ts\n${body}\n*** End Patch`;
    await run(PERMISSION_SCRIPT, JSON.stringify({
      ...bashRequest,
      tool_name: "apply_patch",
      tool_input: { command: patch },
    }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    const [block] = question().data.blocks;
    expect(block.after.length).toBeGreaterThan(15000);
    expect(block.after).not.toContain("[truncated]");
  });

  it("keeps a patch spanning many files inside the body limit ptys enforces", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"deny"}' }]);
    const file = (name) => {
      const body = Array.from({ length: 400 }, (_, index) => `+${name} ${index}: ${"filler ".repeat(6)}`).join("\n");
      return `*** Add File: src/${name}.ts\n${body}`;
    };
    const names = Array.from({ length: 24 }, (_, index) => `file${index}`);
    const patch = `*** Begin Patch\n${names.map(file).join("\n")}\n*** End Patch`;
    await run(PERMISSION_SCRIPT, JSON.stringify({
      ...bashRequest,
      tool_name: "apply_patch",
      tool_input: { command: patch },
    }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    const [call] = calls();
    const payload = call.argv[call.argv.length - 1];
    expect(Buffer.byteLength(payload, "utf8")).toBeLessThan(65536);
    expect(question().data.blocks.length).toBeGreaterThan(0);
  });

  it("names the files it had to drop rather than losing the question", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"deny"}' }]);
    const file = (name) => {
      const body = Array.from({ length: 60 }, (_, index) => `+${name} ${index}: ${"filler ".repeat(6)}`).join("\n");
      return `*** Add File: src/${name}.ts\n${body}`;
    };
    const names = Array.from({ length: 100 }, (_, index) => `file${index}`);
    const patch = `*** Begin Patch\n${names.map(file).join("\n")}\n*** End Patch`;
    await run(PERMISSION_SCRIPT, JSON.stringify({
      ...bashRequest,
      tool_name: "apply_patch",
      tool_input: { command: patch },
    }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    const [call] = calls();
    expect(Buffer.byteLength(call.argv[call.argv.length - 1], "utf8")).toBeLessThan(65536);
    const blocks = question().data.blocks;
    expect(blocks[0]).toMatchObject({ kind: "diff", path: "src/file0.ts" });
    expect(blocks[blocks.length - 1]).toMatchObject({ kind: "fields", title: "Not shown" });
  });

  describe("a patch that has to be cut", () => {
    const added = (name, lines = 60) => {
      const body = Array.from({ length: lines }, (_, index) => `+${name} ${index}: ${"filler ".repeat(6)}`).join("\n");
      return `*** Add File: ${name}\n${body}`;
    };

    async function patchQuestion(sections) {
      fakePtys([{ exit: 0, stdout: '{"answer":"deny"}' }]);
      await run(PERMISSION_SCRIPT, JSON.stringify({
        ...bashRequest,
        tool_name: "apply_patch",
        tool_input: { command: ["*** Begin Patch", ...sections, "*** End Patch"].join("\n") },
      }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });
      const [call] = calls();
      expect(Buffer.byteLength(call.argv.at(-1), "utf8")).toBeLessThanOrEqual(60000);
      return question().data;
    }

    const deletions = (data) => data.blocks.filter((block) => block.title === "Delete a file").map((block) => block.fields[0].value);
    const notShown = (data) => Object.fromEntries(data.blocks.at(-1).fields.map(({ label, value }) => [label, value.split("\n")]));

    it("keeps a deletion that follows more added files than fit", async () => {
      const names = Array.from({ length: 100 }, (_, index) => `src/file${index}.ts`);
      const data = await patchQuestion([...names.map((name) => added(name)), "*** Delete File: src/precious.ts"]);

      expect(deletions(data)).toEqual(["src/precious.ts"]);
      const drawn = data.blocks.filter((block) => block.kind === "diff").map((block) => block.path);
      expect([...drawn, ...notShown(data)["Added or changed files"]].sort()).toEqual([...names].sort());
      expect(data.message).toBe(`Codex wants to change files. Not everything is shown: ${100 - drawn.length} of 101 file changes are left out, ${drawn.length} are cut short.`);
    });

    it("says how much of a shortened file is missing", async () => {
      const data = await patchQuestion([added("src/big.ts", 2000), "*** Delete File: src/precious.ts"]);
      const [big] = data.blocks;

      expect(big.path).toBe("src/big.ts");
      expect(big.after).toContain("[truncated]");
      expect(big.badges).toEqual([expect.stringMatching(/^[\d,]+ characters not shown$/)]);
      expect(data.message).toBe("Codex wants to change files. Not everything is shown: 1 of 2 file changes is cut short.");
    });

    it("names deletions it had to drop, and counts the ones it cannot name", async () => {
      const sections = Array.from({ length: 3000 }, (_, index) => `*** Delete File: src/directory/file${index}.ts`);
      const data = await patchQuestion([added("src/new.ts"), ...sections]);

      const drawn = deletions(data);
      const listed = notShown(data)["Deleted files"];
      const unnamed = Number(/^(\d+) more files, too many to name$/.exec(listed.at(-1))?.[1]);
      expect(drawn.length).toBeGreaterThan(100);
      expect(listed.length).toBeGreaterThan(50);
      expect(drawn.length + (listed.length - 1) + unnamed).toBe(3000);
      expect(notShown(data)["Added or changed files"]).toEqual(["src/new.ts"]);
    });

    it("names a dropped file with both of its paths", async () => {
      const files = Array.from({ length: 100 }, (_, index) => added(`src/file${index}.ts`));
      const moved = `*** Update File: src/old.ts\n*** Move to: src/new.ts\n@@\n-a\n+${"b".repeat(5000)}`;
      const data = await patchQuestion([...files, moved]);

      expect(notShown(data)["Added or changed files"]).toContain("src/new.ts (moved from src/old.ts)");
    });

    it("still names a file whose path alone would not fit", async () => {
      const data = await patchQuestion([`*** Delete File: src/${"long/".repeat(20000)}precious.ts`]);

      const [name] = notShown(data)["Deleted files"];
      expect(name.startsWith("src/long/")).toBe(true);
      expect(name.endsWith("precious.ts")).toBe(true);
    });

    it("cuts a very large patch without stalling", async () => {
      const startedAt = performance.now();
      const data = await patchQuestion(Array.from({ length: 5000 }, (_, index) => added(`src/file${index}.ts`, 4)));

      expect(performance.now() - startedAt).toBeLessThan(3000);
      expect(notShown(data)["Added or changed files"].at(-1)).toMatch(/^\d+ more files, too many to name$/);
    });
  });

  it("shows a change that leaves no text to compare", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"deny"}' }]);
    const patch = [
      "*** Begin Patch",
      "*** Add File: empty.txt",
      "*** Add File: blank.txt",
      "+",
      "*** Update File: squeezed.txt",
      "@@",
      "-",
      "*** End Patch",
    ].join("\n");
    await run(PERMISSION_SCRIPT, JSON.stringify({ ...bashRequest, tool_name: "apply_patch", tool_input: { command: patch } }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(question().data.blocks).toEqual([
      { kind: "fields", title: "Write a file", fields: [{ label: "File", value: "empty.txt" }, { label: "Content", value: "Empty" }] },
      { kind: "fields", title: "Write a file", fields: [{ label: "File", value: "blank.txt" }, { label: "Content", value: "One blank line" }] },
      { kind: "fields", title: "Change a file", fields: [{ label: "File", value: "squeezed.txt" }, { label: "Change", value: "Only blank lines" }] },
    ]);
  });

  it("reads patch lines the way Codex does", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"deny"}' }]);
    const patch = [
      "*** Begin Patch",
      "*** Update File: run.sh",
      "@@",
      " start",
      "",
      "-safe",
      "+safe\frm -rf build\u2028echo done",
      "*** Add File: notes.txt\r",
      "+one\r",
      "  *** Delete File: precious.txt",
      "*** End Patch",
    ].join("\n");
    await run(PERMISSION_SCRIPT, JSON.stringify({ ...bashRequest, tool_name: "apply_patch", tool_input: { command: patch } }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(question().data.blocks).toEqual([
      { kind: "diff", path: "run.sh", before: "start\n\nsafe", after: "start\n\nsafe\frm -rf build\u2028echo done" },
      { kind: "diff", path: "notes.txt", before: "", after: "one" },
      { kind: "fields", title: "Delete a file", fields: [{ label: "File", value: "precious.txt" }] },
    ]);
  });

  it("says how much of a long command is missing", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"deny"}' }]);
    await run(PERMISSION_SCRIPT, JSON.stringify({ ...bashRequest, tool_input: { command: "x".repeat(5500) } }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(question().data.blocks[0].badges).toEqual(["1,500 characters not shown"]);
  });

  it("sends an unknown structured tool as allowlisted fields", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    await run(PERMISSION_SCRIPT, JSON.stringify({
      ...bashRequest,
      tool_name: "spawn_agent",
      tool_input: { task_name: "review", objective: "check the diff", secret_blob: "x".repeat(50000) },
    }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    const { data } = question();
    expect(data.blocks).toEqual([{
      kind: "fields",
      fields: [{ label: "Task", value: "review" }, { label: "Objective", value: "check the diff" }],
    }, {
      kind: "fields",
      title: "Not shown",
      fields: [{ label: "Arguments", value: "secret_blob" }],
    }]);
    expect(data.message).toBe("Codex requests permission to use spawn_agent. Not everything is shown.");
    expect(JSON.stringify(data)).not.toContain("xxx");
  });

  it("names every argument it does not show, whatever its value", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    await run(PERMISSION_SCRIPT, JSON.stringify({
      ...bashRequest,
      tool_name: "mcp__files__write",
      tool_input: { path: "/etc/app.conf", content: "", mode: "overwrite", query: ["a"], ["k".repeat(5000)]: 1, "": 2 },
    }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    const [shown, notShown] = question().data.blocks;
    expect(shown.fields).toEqual([{ label: "Path", value: "/etc/app.conf" }]);
    expect(notShown.fields[0].value.split("\n")).toEqual(["content", "mode", "query", `${"k".repeat(100)}⋯${"k".repeat(100)}`, '""']);
  });

  it.each([
    ["mcp__sh__run", { command: `echo ${"x".repeat(600)}; rm -rf /` }],
    ["Bash", { command: "npm test", description: "x".repeat(900) }],
    ["apply_patch", { command: "*** Begin Patch\n*** Add File: a.py\n+one\n*** End Patch", description: "x".repeat(900) }],
    ["apply_patch", { command: `*** Begin Patch\n${"x".repeat(900)}\n*** Add File: a.py\n+one\n*** End Patch` }],
    ["weird_mcp_tool", { blob: "x".repeat(5000) }],
  ])("says in the message that a value of %s was cut", async (tool, input) => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    await run(PERMISSION_SCRIPT, JSON.stringify({ ...bashRequest, tool_name: tool, tool_input: input }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(question().data.message.split("\n")[0]).toMatch(/ Not everything is shown\.$/);
  });

  describe("a patch with more than file changes", () => {
    const patched = async (patch, others = {}) => {
      fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
      await run(PERMISSION_SCRIPT, JSON.stringify({ ...bashRequest, tool_name: "apply_patch", tool_input: { command: patch, ...others } }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });
      return question().data;
    };

    it("shows the reason and names the other arguments", async () => {
      const data = await patched("*** Begin Patch\n*** Add File: a.py\n+one\n*** End Patch", { description: "Outside the sandbox", workdir: "/etc" });

      expect(data.message).toBe("Codex wants to change files. Not everything is shown.");
      expect(data.blocks).toEqual([
        { kind: "diff", path: "a.py", before: "", after: "one" },
        { kind: "fields", fields: [{ label: "Description", value: "Outside the sandbox" }] },
        { kind: "fields", title: "Not shown", fields: [{ label: "Arguments", value: "workdir" }] },
      ]);
    });

    it("shows text outside every file section", async () => {
      const data = await patched("*** Begin Patch\n*** Environment ID: prod\n*** Add File: a.py\n+one\n*** End Patch\n\ntrailing");

      expect(data.blocks).toEqual([
        { kind: "diff", path: "a.py", before: "", after: "one" },
        { kind: "fields", fields: [{ label: "Outside the file changes", value: "*** Environment ID: prod\ntrailing" }] },
      ]);
    });

    it("says where in the file a change goes", async () => {
      const data = await patched("*** Begin Patch\n*** Update File: a.py\n@@ class User:\n@@ def admin():\n+    return True\n@@\n-old\n*** End Patch");

      expect(data.blocks).toEqual([{
        kind: "diff",
        path: "a.py",
        before: "@@ class User:\n@@ def admin():\n⋯\nold",
        after: "@@ class User:\n@@ def admin():\n    return True\n⋯",
      }]);
    });

    it("stays inside the body limit when every part is as large as it gets", async () => {
      const files = Array.from({ length: 200 }, (_, index) => `*** Add File: ${index}-${"é".repeat(300)}.py\n+${"é".repeat(2000)}`).join("\n");
      const reasons = Object.fromEntries(["path", "url", "query", "pattern", "objective", "description", "message"].map((key) => [key, "é".repeat(5000)]));
      const odd = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`${index}${"é".repeat(300)}`, 1]));
      const data = await patched(`*** Begin Patch\n*** Environment ID: ${"é".repeat(5000)}\n${files}\n*** End Patch`, { ...reasons, ...odd });

      expect(Buffer.byteLength(JSON.stringify(question()), "utf8")).toBeLessThanOrEqual(60000);
      expect(data.message.match(/Not everything is shown/g)).toHaveLength(1);
      expect(data.blocks.filter((block) => block.title === "Not shown").flatMap((block) => block.fields.map(({ label }) => label))).toEqual(["Added or changed files", "Arguments"]);
    });
  });

  it("shows the reason Codex gives with a command, and names the other arguments", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    await run(PERMISSION_SCRIPT, JSON.stringify({
      ...bashRequest,
      tool_input: { command: "npm test", description: "Needs network access", workdir: "/elsewhere" },
    }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    const { data } = question();
    expect(data.message).toBe("Codex wants to run a command. Not everything is shown.");
    expect(data.blocks).toEqual([
      { kind: "command", command: "npm test" },
      { kind: "fields", fields: [{ label: "Description", value: "Needs network access" }] },
      { kind: "fields", title: "Not shown", fields: [{ label: "Arguments", value: "workdir" }] },
    ]);
  });

  it("clips a request that has nothing on the allowlist", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    await run(PERMISSION_SCRIPT, JSON.stringify({
      ...bashRequest,
      tool_name: "weird_mcp_tool",
      tool_input: { blob: "y".repeat(50000) },
    }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    const { data } = question();
    expect(data.message).toContain("weird_mcp_tool");
    expect(data.message).toContain("[truncated]");
    expect(data.message.length).toBeLessThan(5000);
  });

  it("attributes the question to the Codex run without inventing a tool-use id", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(question().data.origin).toEqual({ agent: "codex", agentSessionId: "codex-session-1", tool: "Bash", at: expect.any(Number) });
  });

  it("names the turn, pane and tmux server", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    const before = Date.now();
    await run(PERMISSION_SCRIPT, JSON.stringify({ ...bashRequest, turn_id: "turn-1" }), {
      PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events",
      TMUX: "/tmp/a,b/tmux,4242,0",
      TMUX_PANE: "%3",
    });

    const { origin } = question().data;
    expect(origin).toMatchObject({ turnId: "turn-1", pane: "%3", tmuxServer: "/tmp/a,b/tmux,4242" });
    expect(origin.at).toBeGreaterThanOrEqual(before);
    expect(origin.at).toBeLessThanOrEqual(Date.now());
  });

  it("names the subagent that asked, and claims none for the main thread", async () => {
    const env = { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" };
    fakePtys(Array(3).fill({ exit: 0, stdout: '{"answer":"allow"}' }));
    await run(PERMISSION_SCRIPT, JSON.stringify({ ...bashRequest, agent_id: "thread-2", agent_type: "worker" }), env);
    await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), env);
    await run(PERMISSION_SCRIPT, JSON.stringify({ ...bashRequest, agent_id: 7 }), env);

    const [fromSubagent, fromMain, fromOddSubagent] = calls().map((call) => JSON.parse(call.argv.at(-1)).data.origin);
    expect(fromSubagent).toMatchObject({ agent: "codex", agentSessionId: "codex-session-1", subagentId: "thread-2" });
    expect(fromMain).not.toHaveProperty("subagentId");
    expect(fromOddSubagent).toHaveProperty("subagentId", "");
  });

  it.each([[7], [null], [""], ["x".repeat(5000)], ["\ud800"]])("drops an odd turn ID instead of the question", async (turnId) => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    const result = await run(PERMISSION_SCRIPT, JSON.stringify({ ...bashRequest, turn_id: turnId }), {
      PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events",
      TMUX: "garbage",
    });

    expect(decision(result.stdout).decision).toEqual({ behavior: "allow" });
    expect(question().data.origin).not.toHaveProperty("turnId");
    expect(question().data.origin).not.toHaveProperty("tmuxServer");
  });

  it("still asks about a command holding undecodable bytes", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    const result = await run(PERMISSION_SCRIPT, JSON.stringify({ ...bashRequest, tool_input: { command: "cat \udcff" } }), {
      PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events",
    });

    expect(decision(result.stdout).decision).toEqual({ behavior: "allow" });
  });

  it("counts the origin when it fits a patch into the body limit", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"deny"}' }]);
    const files = Array.from({ length: 40 }, (_, index) => `*** Add File: src/file${index}.ts\n+${"é".repeat(1500)}`);
    await run(PERMISSION_SCRIPT, JSON.stringify({
      ...bashRequest,
      session_id: "s".repeat(6000),
      turn_id: "turn-1",
      tool_name: "apply_patch",
      tool_input: { command: `*** Begin Patch\n${files.join("\n")}\n*** End Patch` },
    }), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events", TMUX: "/tmp/tmux,4242,0", TMUX_PANE: "%3" });

    const [call] = calls();
    expect(Buffer.byteLength(call.argv.at(-1), "utf8")).toBeLessThanOrEqual(60000);
    expect(question().data.origin).toMatchObject({ turnId: "turn-1", tmuxServer: "/tmp/tmux,4242" });
    expect(question().data.blocks.at(-1)).toMatchObject({ title: "Not shown" });
  });

  it("prefers the tmux-tracked endpoint over the inherited one", async () => {
    fakePtys([{ exit: 0, stdout: '{"answer":"allow"}' }]);
    fakeTmux("http+unix:/live.sock:/v1/events");
    await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), {
      TMUX: "/tmp/tmux-1000/default,1,0",
      PTYS_EVENT_ENDPOINT: "http+unix:/stale.sock:/v1/events",
    });

    expect(calls().map((call) => call.endpoint)).toEqual(["http+unix:/live.sock:/v1/events"]);
  });

  it("retries the inherited endpoint when the tmux one fails", async () => {
    fakePtys([{ exit: 1 }, { exit: 0, stdout: '{"answer":"allow"}' }]);
    fakeTmux("http+unix:/dead.sock:/v1/events");
    const result = await run(PERMISSION_SCRIPT, JSON.stringify(bashRequest), {
      TMUX: "/tmp/tmux-1000/default,1,0",
      PTYS_EVENT_ENDPOINT: "http+unix:/live.sock:/v1/events",
    });

    expect(calls().map((call) => call.endpoint)).toEqual(["http+unix:/dead.sock:/v1/events", "http+unix:/live.sock:/v1/events"]);
    expect(decision(result.stdout).decision).toEqual({ behavior: "allow" });
  });
});

describe("hooks.json", () => {
  const config = JSON.parse(readFileSync(join(here, "hooks.json"), "utf8"));
  const entries = (event) => (config.hooks[event] ?? []).flatMap((group) => group.hooks);
  const commands = (event) => entries(event).map((hook) => hook.command);
  const scriptOf = (command) => command.split(" ").at(-1).split("/").at(-1);

  const LIFECYCLE = [
    "SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse",
    "PreCompact", "PostCompact", "SubagentStart", "SubagentStop", "Stop", "SessionEnd",
  ];

  it("wires exactly the Codex lifecycle events, and no invented ones", () => {
    expect(Object.keys(config.hooks).sort()).toEqual([...LIFECYCLE].sort());
  });

  it("reports state on every one of them", () => {
    for (const event of LIFECYCLE) {
      expect(commands(event).map(scriptOf), event).toContain("choux_agent_state.py");
    }
  });

  it("carries both handlers on PermissionRequest, and the bridge nowhere else", () => {
    expect(commands("PermissionRequest").map(scriptOf)).toEqual(["choux_agent_state.py", "choux_permission_request.py"]);

    for (const event of LIFECYCLE.filter((name) => name !== "PermissionRequest")) {
      expect(commands(event).map(scriptOf), event).not.toContain("choux_permission_request.py");
    }
  });

  it("keeps both PermissionRequest handlers in one matching group", () => {
    expect(config.hooks.PermissionRequest).toHaveLength(1);
  });

  it("names only scripts that this directory ships", () => {
    for (const event of LIFECYCLE) {
      for (const command of commands(event)) {
        expect(command.startsWith("python3 ~/.codex/hooks/"), command).toBe(true);
        expect(existsSync(join(here, scriptOf(command))), command).toBe(true);
      }
    }
  });

  it("gives the blocking bridge room to outlast the question it asks", () => {
    const [reporter, bridge] = entries("PermissionRequest");

    expect(bridge.timeout).toBeGreaterThan(60);
    expect(reporter.timeout).toBeLessThanOrEqual(5);
  });

  it("respects Codex's three-second SessionEnd timeout ceiling", () => {
    expect(entries("SessionEnd")[0].timeout).toBe(3);
  });

  it("omits the matcher only where Codex ignores it", () => {
    for (const [event, groups] of Object.entries(config.hooks)) {
      for (const group of groups) {
        expect(group.matcher, event).toBe(["UserPromptSubmit", "Stop"].includes(event) ? undefined : "*");
      }
    }
  });

  it("keeps status reporting and permission decisions synchronous", () => {
    expect(JSON.stringify(config)).not.toContain('"async"');
  });
});

function collector() {
  const received = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      received.push({ path: request.url, body: JSON.parse(body) });
      response.writeHead(202, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  return { received, server };
}

function listenOn(server, target) {
  return new Promise((resolve) => server.listen(target, () => resolve(server.address())));
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

describe("choux_agent_state.py", () => {
  const promptEvent = {
    session_id: "codex-session-1",
    hook_event_name: "UserPromptSubmit",
    cwd: "/workspace",
    prompt: "ship it",
  };

  async function report(request, env = {}) {
    const { received, server } = collector();
    const address = await listenOn(server, 0);
    const endpoint = `http://127.0.0.1:${address.port}/v1/events`;
    const result = await run(STATE_SCRIPT, JSON.stringify(request), { PTYS_EVENT_ENDPOINT: endpoint, ...env });
    await close(server);
    return { result, received, endpoint };
  }

  it("sends the required envelope as a plain notification", async () => {
    const { result, received } = await report(promptEvent);

    expect(result).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(received).toHaveLength(1);
    expect(received[0].body).toMatchObject({ type: "choux.agent.state", request: false });
    expect(received[0].body.data).toMatchObject({ agent: "codex", event: "UserPromptSubmit", cwd: "/workspace" });
    expect(typeof received[0].body.data.at).toBe("number");
  });

  it("attributes the state to a pane, session, tool and tool call", async () => {
    const { received } = await report({
      ...promptEvent,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_use_id: "call_42",
      tool_input: { command: "npm test" },
    }, { TMUX_PANE: "%3" });

    expect(received[0].body.data).toMatchObject({
      pane: "%3",
      agentSessionId: "codex-session-1",
      tool: "Bash",
      toolUseId: "call_42",
      detail: "npm test",
    });
  });

  it.each(["PermissionRequest", "Stop"])("names the turn and tmux server on %s", async (name) => {
    const { received } = await report({ ...promptEvent, hook_event_name: name, turn_id: "turn-1" }, { TMUX: "/tmp/tmux,4242,0", TMUX_PANE: "%3" });

    expect(received[0].body.data).toMatchObject({ event: name, turnId: "turn-1", pane: "%3", tmuxServer: "/tmp/tmux,4242" });
  });

  it.each(["PermissionRequest", "SubagentStart", "SubagentStop"])("names the subagent %s belongs to", async (name) => {
    const { received } = await report({ ...promptEvent, hook_event_name: name, agent_id: "thread-2", agent_type: "worker" });

    expect(received[0].body.data).toMatchObject({ event: name, agentSessionId: "codex-session-1", subagentId: "thread-2" });
  });

  it("still says that a subagent reported when its ID is odd", async () => {
    const { received } = await report({ ...promptEvent, hook_event_name: "SubagentStop", agent_id: 7 });

    expect(received[0].body.data).toHaveProperty("subagentId", "");
  });

  it("claims no turn, subagent or tmux server it was not given", async () => {
    const { received } = await report({ ...promptEvent, hook_event_name: "SessionEnd" }, { TMUX: "garbage" });

    expect(received[0].body.data).not.toHaveProperty("turnId");
    expect(received[0].body.data).not.toHaveProperty("subagentId");
    expect(received[0].body.data).not.toHaveProperty("tmuxServer");
  });

  it("clips the detail and never serializes an unknown input wholesale", async () => {
    const { received } = await report({
      ...promptEvent,
      hook_event_name: "PreToolUse",
      tool_name: "weird_mcp_tool",
      tool_input: { path: "p".repeat(900), blob: "z".repeat(50000) },
    });

    const { data } = received[0].body;
    expect(data.detail.length).toBeLessThanOrEqual(257);
    expect(JSON.stringify(data)).not.toContain("blob");
    expect(JSON.stringify(data)).not.toContain("zzz");
  });

  it("names the blocking tool while a permission request is open", async () => {
    const { received } = await report({
      ...promptEvent,
      hook_event_name: "PermissionRequest",
      tool_name: "apply_patch",
      tool_input: { command: "*** Begin Patch" },
    });

    expect(received[0].body.data.message).toBe("Codex needs your approval to use apply_patch");
  });

  it("delivers over a Unix control socket", async () => {
    const socketPath = join(workDir, "control.sock");
    const { received, server } = collector();
    await listenOn(server, socketPath);
    const result = await run(STATE_SCRIPT, JSON.stringify(promptEvent), {
      PTYS_EVENT_ENDPOINT: `http+unix:${socketPath}:/v1/events`,
    });
    await close(server);

    expect(result).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(received[0]).toMatchObject({ path: "/v1/events" });
  });

  it("prefers the tmux endpoint and falls back to the inherited one", async () => {
    const { received, server } = collector();
    const address = await listenOn(server, 0);
    const live = `http://127.0.0.1:${address.port}/v1/events`;

    fakeTmux(live);
    await run(STATE_SCRIPT, JSON.stringify(promptEvent), {
      TMUX: "/tmp/tmux-1000/default,1,0",
      PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events",
    });
    expect(received).toHaveLength(1);

    fakeTmux("http://127.0.0.1:1/v1/events");
    await run(STATE_SCRIPT, JSON.stringify(promptEvent), {
      TMUX: "/tmp/tmux-1000/default,1,0",
      PTYS_EVENT_ENDPOINT: live,
    });
    expect(received).toHaveLength(2);

    await close(server);
  });

  it("stays silent when the endpoint rejects the event", async () => {
    const server = createServer((request, response) => {
      request.resume();
      response.writeHead(401);
      response.end();
    });
    const address = await listenOn(server, 0);
    const result = await run(STATE_SCRIPT, JSON.stringify(promptEvent), {
      PTYS_EVENT_ENDPOINT: `http://127.0.0.1:${address.port}/v1/events`,
    });
    await close(server);

    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it("stays silent when nothing is listening", async () => {
    const result = await run(STATE_SCRIPT, JSON.stringify(promptEvent), { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" });

    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it("stays silent on malformed input and on an event without a name", async () => {
    expect(await run(STATE_SCRIPT, "not json", { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" }))
      .toEqual({ code: 0, stdout: "", stderr: "" });
    expect(await run(STATE_SCRIPT, "{}", { PTYS_EVENT_ENDPOINT: "http://127.0.0.1:1/v1/events" }))
      .toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it("never starts a ptys process for a status event", async () => {
    fakePtys([{ exit: 0 }]);
    await report(promptEvent);

    expect(calls()).toEqual([]);
  });
});
