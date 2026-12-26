import { describe, expect, it } from "vitest";
import { hasHiddenCharacters, visibleParts } from "./visibleText";

const shown = (text: string, marksWhitespace = false): string => visibleParts(text, marksWhitespace)
  .map((part) => (part.isMark ? `[${part.text}]` : part.text))
  .join("");

describe("visibleParts", () => {
  it.each([
    ["a bidirectional override", "a\u202eb", "a[U+202E]b"],
    ["a bidirectional isolate", "a\u2066b", "a[U+2066]b"],
    ["a zero-width space", "a\u200bb", "a[U+200B]b"],
    ["a byte order mark", "\ufeffa", "[U+FEFF]a"],
    ["an escape character", "\u001b[2K", "[U+001B][2K"],
    ["a carriage return", "a\rb", "a[CR]b"],
    ["a no-break space", "a\u00a0b", "a[U+00A0]b"],
    ["a line separator", "a\u2028b", "a[U+2028]b"],
    ["a Hangul filler", "a\u3164b", "a[U+3164]b"],
    ["a tag character", "a\u{e0041}b", "a[U+E0041]b"],
    ["a lone surrogate", "a\ud83db", "a[U+D83D]b"],
    ["a run of them", "a\u200b\u200b\u200b\u202eb", "a[U+200B x3 U+202E]b"],
  ])("names %s", (_, text, expected) => {
    expect(shown(text)).toBe(expected);
    expect(hasHiddenCharacters(text)).toBe(true);
  });

  it("leaves ordinary text alone", () => {
    const text = "if (a) {\n\tcafe\u0301 żółć 日本語 😀  \n}";
    expect(shown(text)).toBe(text);
    expect(hasHiddenCharacters(text)).toBe(false);
  });

  it.each([
    ["an emoji with a presentation selector", "⚠\ufe0f done ✔\ufe0f"],
    ["a joined emoji", "👨\u200d👩\u200d👧 👩🏽\u200d💻 ❤\ufe0f\u200d🔥"],
    ["a keycap", "1\ufe0f\u20e3"],
    ["a Persian word", "می\u200cخواهم"],
    ["a Hindi word", "क्\u200dष"],
  ])("leaves %s readable, but names its parts in changed text", (_, text) => {
    expect(shown(text)).toBe(text);
    expect(hasHiddenCharacters(text)).toBe(false);
    expect(shown(text, true)).toMatch(/U\+(?:FE0F|200C|200D)/);
  });

  it.each([
    ["a joiner between Latin letters", "ad\u200dmin", "ad[U+200D]min"],
    ["a joiner at the end of an emoji", "👨\u200d", "👨[U+200D]"],
    ["a second presentation selector", "⚠\ufe0f\ufe0f", "⚠\ufe0f[U+FE0F]"],
    ["a selector after a letter", "a\ufe0f", "a[U+FE0F]"],
    ["a bidirectional mark next to a joiner", "\u061c\u200cم", "[U+061C U+200C]م"],
  ])("still names %s", (_, text, expected) => {
    expect(shown(text)).toBe(expected);
  });

  it("stays quick on a long run of spaces inside a line", () => {
    const startedAt = performance.now();
    expect(shown(`${" ".repeat(60_000)}x`, true)).toBe(`${" ".repeat(60_000)}x`);
    expect(performance.now() - startedAt).toBeLessThan(200);
  });

  it("marks line ends, tabs and trailing spaces in changed text", () => {
    expect(shown("a b  \n\n\tc ", true)).toBe("a b[··][↵\n↵\n][→\t]c[·]");
    expect(shown("a \r\n", true)).toBe("a[·][CR][↵\n]");
  });
});
