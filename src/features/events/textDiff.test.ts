import { describe, expect, it } from "vitest";
import { DiffOp } from "diff-match-patch-ts";
import { diffSegments, type DiffSegment } from "./textDiff";

function sides(segments: readonly DiffSegment[] | undefined): { before: string; after: string } {
  if (segments === undefined) throw new Error("No diff was drawn");
  return {
    before: segments.filter(({ kind }) => kind !== "added").map(({ text }) => text).join(""),
    after: segments.filter(({ kind }) => kind !== "removed").map(({ text }) => text).join(""),
  };
}

function textOf(kind: DiffSegment["kind"], segments: readonly DiffSegment[] | undefined): string {
  return (segments ?? []).filter((segment) => segment.kind === kind).map(({ text }) => text).join("");
}

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

describe("diffSegments", () => {
  it("marks what changes next to a regex named group", () => {
    const segments = diffSegments("/^(?<role>.+)$/.test(x);", "/^(?<role>.*)$/.test(x) || true;");
    expect(textOf("removed", segments)).toBe("+");
    expect(textOf("added", segments)).toBe("* || true");
  });

  it("compares text that repeats a group name", () => {
    const segments = diffSegments("(?<a>x)|(?<a>y)", "(?<a>x)|(?<a>z)");
    expect(textOf("removed", segments)).toBe("y");
    expect(textOf("added", segments)).toBe("z");
  });

  it.each([
    ["a line ending", "one\r\ntwo\r\n", "one\ntwo\n", "\r\r", ""],
    ["a missing final newline", "one\n", "one", "\n", ""],
    ["trailing whitespace", "one\ntwo", "one  \ntwo", "", "  "],
    ["a zero-width character", "admin", "ad\u200bmin", "", "\u200b"],
    ["all of the text", "gone\n", "", "gone\n", ""],
  ])("marks a change of only %s", (_, before, after, removed, added) => {
    const segments = diffSegments(before, after);
    expect(textOf("removed", segments)).toBe(removed);
    expect(textOf("added", segments)).toBe(added);
  });

  it("never splits a character between two marks", () => {
    expect(diffSegments("ok 😀", "ok 😁")).toEqual([
      { kind: "same", text: "ok " },
      { kind: "removed", text: "😀" },
      { kind: "added", text: "😁" },
    ]);
    expect(diffSegments("cafe", "cafe\u0301")).toEqual([
      { kind: "same", text: "caf" },
      { kind: "removed", text: "e" },
      { kind: "added", text: "e\u0301" },
    ]);
  });

  it("accounts for every character of any two texts", () => {
    const random = seededRandom(7);
    const pieces = ["(?<a>", ")", "\\d", "$1", "__proto__", "hasOwnProperty", "\n", "\r\n", " ", "\t", "\0", "\ud83d", "\ude00", "😀", "e\u0301", "\u202e", "<b>", "&amp;", "x"];
    const randomText = (): string => Array.from({ length: Math.floor(random() * 80) }, () => pieces[Math.floor(random() * pieces.length)]).join("");
    for (let round = 0; round < 500; round += 1) {
      const before = randomText();
      const after = randomText();
      expect(sides(diffSegments(before, after))).toEqual({ before, after });
    }
  });

  it("draws nothing when the engine loses text or throws", () => {
    expect(diffSegments("one", "two", () => [[DiffOp.Equal, "one"]])).toBeUndefined();
    expect(diffSegments("one", "two", () => { throw new Error("broken"); })).toBeUndefined();
  });

  it("draws nothing when there are too many different characters to tell apart", () => {
    const emoji = Array.from({ length: 3_000 }, (_, index) => String.fromCodePoint(0x20000 + index)).join("");
    expect(diffSegments("", emoji)).toBeUndefined();
  });

  it("stays quick on large texts with nothing in common", () => {
    const random = seededRandom(3);
    const noise = (alphabet: string): string => Array.from({ length: 60_000 }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
    const before = noise("abcdefgh \n");
    const after = noise("hgfedcba \n");
    const startedAt = performance.now();
    const segments = diffSegments(before, after);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(sides(segments)).toEqual({ before, after });
  });
});
