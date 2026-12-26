import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import type { PendingQuestion, QuestionBlock } from "../../registry/types";
import QuestionDialog from "./QuestionDialog.svelte";

function dialogHtml(blocks: readonly QuestionBlock[], overrides: Partial<PendingQuestion> = {}): string {
  const question: PendingQuestion = {
    id: "question-1",
    status: "pending",
    serverId: "server-1",
    serverLabel: "Server",
    sessionId: "session-1",
    sessionLabel: "Session",
    message: "Allow this?",
    options: [{ id: "allow", label: "Allow" }],
    notes: false,
    blocks,
    ...overrides,
  };
  return render(QuestionDialog, {
    props: { question, onRespond: async () => ({ ok: true }), onDismiss: () => undefined },
  }).body;
}

function marked(html: string, tag: "ins" | "del"): string {
  const elements = html.matchAll(new RegExp(`<${tag}[^>]*>(.*?)</${tag}>`, "gs"));
  return Array.from(elements, ([, content]) => content!.replace(/<[^>]*>/g, "")).join("");
}

describe("QuestionDialog content", () => {
  it("marks text added next to a regex named group", () => {
    const html = dialogHtml([{
      kind: "diff",
      before: "/^(?<role>.+)$/.test(x);",
      after: "/^(?<role>.*)$/.test(x) || true;",
    }]);
    expect(marked(html, "ins")).toContain("|| true");
    expect(marked(html, "ins")).toContain("*");
    expect(marked(html, "del")).toBe("+");
  });

  it("draws an edit that repeats a group name", () => {
    const html = dialogHtml([{ kind: "diff", before: "(?<a>x)|(?<a>y)", after: "(?<a>x)|(?<a>z)" }]);
    expect(marked(html, "del")).toBe("y");
    expect(marked(html, "ins")).toBe("z");
  });

  it("shows both texts when the change cannot be drawn", () => {
    const manyCharacters = Array.from({ length: 3_000 }, (_, index) => String.fromCodePoint(0x20000 + index)).join("");
    const html = dialogHtml([{ kind: "diff", before: "const a = 1;", after: `const a = 2;${manyCharacters}` }]);
    const text = html.replace(/<!--.*?-->|<[^>]*>/gs, "");
    expect(text).toContain("The changes could not be marked.");
    expect(text).toContain("const a = 1;");
    expect(text).toContain(`const a = 2;${manyCharacters}`);
  });

  it("says so when the shown texts do not differ", () => {
    expect(dialogHtml([{ kind: "diff", before: "same", after: "same" }])).toContain("the same before and after");
    expect(dialogHtml([{ kind: "diff", before: "one", after: "two" }])).not.toContain("the same before and after");
  });

  it("renders markup in a change as text", () => {
    const html = dialogHtml([{ kind: "diff", before: "<b>one</b>", after: "<img src=x onerror=alert(1)>" }]);
    expect(html).not.toMatch(/<img|<b>/);
  });

  it("names characters that would not be seen, wherever they are", () => {
    const hidden = "a\u202eb";
    const html = dialogHtml([
      { kind: "command", command: `echo ${hidden}`, cwd: hidden, badges: [hidden] },
      { kind: "diff", before: hidden, after: hidden, path: hidden },
      { kind: "fields", title: hidden, fields: [{ label: hidden, value: hidden }] },
    ], { title: hidden, message: hidden, options: [{ id: "allow", label: hidden, description: hidden, preview: hidden }] });
    expect(html).not.toContain("\u202e");
    expect(html.match(/U\+202E/g)).toHaveLength(13);
  });

  it("shows every field when two of them share a label", () => {
    const html = dialogHtml([{ kind: "fields", fields: [{ label: "Path", value: "first" }, { label: "Path", value: "second" }] }]);
    expect(html).toContain("first");
    expect(html).toContain("second");
  });
});
