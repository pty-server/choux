import { describe, expect, it } from "vitest";
import { parseFileUrl } from "./fileLink";

describe("file links", () => {
  it.each([
    ["file:///home/me/a.md", "", "/home/me/a.md"],
    ["file:///home/me/", "", "/home/me/"],
    ["file://localhost/a", "", "/a"],
    ["file://build-box/srv/a", "build-box", "/srv/a"],
    ["file:///a%20b/%C5%BC%C3%B3%C5%82w.md", "", "/a b/\u017C\u00F3\u0142w.md"],
    ["file:///a/../etc/passwd", "", "/etc/passwd"],
    ["file:///src/a.ts#L10", "", "/src/a.ts"],
    ["file:///a%23b%3Fc", "", "/a#b?c"],
  ])("reads %s", (uri, host, path) => {
    expect(parseFileUrl(uri)).toEqual({ host, path });
  });

  it.each([
    ["another kind of link", "https://example.com/a"],
    ["text that is not a link", "/home/me/a.md"],
    ["a broken escape", "file:///a%E0%A4"],
    ["a line break that would run a pasted command", "file:///a%0Arm%20-rf%20b"],
    ["a terminal escape", "file:///a%1B%5B2J"],
    ["a bidirectional override", "file:///a%E2%80%AEgnp.sh"],
    ["an invisible character", "file:///a%E2%80%8Bb"],
  ])("refuses %s", (_case, uri) => {
    expect(parseFileUrl(uri)).toBeUndefined();
  });
});
