import { describe, expect, it } from "vitest";
import { linkDestination, maximumHostLength, maximumRestLength } from "./linkDestination";

function shown(uri: string): string | undefined {
  const destination = linkDestination(uri);
  return destination && `${destination.scheme}${destination.host}${destination.rest}`;
}

describe("link destination", () => {
  it.each([
    ["https://example.com", "https://example.com"],
    ["http://example.com:8080/a?b=c#d", "http://example.com:8080/a?b=c#d"],
    ["HTTPS://EXAMPLE.com:443/A", "https://example.com/A"],
    ["http://2130706433/", "http://127.0.0.1"],
    ["http://[::1]:3000/x", "http://[::1]:3000/x"],
  ])("shows %s as %s", (uri, expected) => {
    expect(shown(uri)).toBe(expected);
  });

  it.each(["javascript:alert(1)", "file:///a%0Ab", "vscode://file/a", "not a url", ""])("has none for %s", (uri) => {
    expect(linkDestination(uri)).toBeUndefined();
  });

  it.each([
    ["https://github.com@evil.example/x", "https://evil.example/x"],
    ["https://github.com:secret@evil.example/x", "https://evil.example/x"],
    ["https://github.com%2Flogin@evil.example/x", "https://evil.example/x"],
    ["https://:secret@evil.example/x", "https://evil.example/x"],
  ])("leaves the credentials of %s out of the address and reports them", (uri, expected) => {
    expect(shown(uri)).toBe(expected);
    expect(linkDestination(uri)?.hasCredentials).toBe(true);
  });

  it("does not report credentials for an at sign in the path", () => {
    expect(linkDestination("https://example.com/@user")?.hasCredentials).toBe(false);
  });

  it("shows lookalike international host names in ASCII", () => {
    expect(linkDestination("https://\u0430pple.com/")?.host).toBe("xn--pple-43d.com");
    expect(linkDestination("https://github.com\u2215login.evil.example/")?.host ?? "").not.toContain("\u2215");
  });

  it("shows only printable ASCII for control characters and bidirectional overrides", () => {
    const hostile = "https://example.com/\u202Egnp.exe\u2066\u200B\u0085\u007F\u0001 <b>?\u202E\n#\u2069\t";
    expect(shown(hostile)).toMatch(/^[\x21-\x7E]+$/);
    expect(shown(hostile)).toContain("%E2%80%AEgnp.exe");
  });

  it("keeps the whole host while cutting a long path", () => {
    const destination = linkDestination(`https://example.com/${"a".repeat(5000)}`)!;
    expect(destination.host).toBe("example.com");
    expect(destination.rest).toHaveLength(maximumRestLength);
    expect(destination.rest.endsWith("\u2026")).toBe(true);
  });

  it("shows the path of a file and keeps it whole for copying", () => {
    expect(shown("file:///home/me/a%20b.md")).toBe("file:///home/me/a b.md");
    expect(shown("file://build-box/srv/a")).toBe("file://build-box/srv/a");
    const long = `/${"folder/".repeat(50)}name.md`;
    const destination = linkDestination(`file://${long}`)!;
    expect(destination.filePath).toBe(long);
    expect(destination.rest).toHaveLength(maximumRestLength);
    expect(destination.rest.endsWith("/name.md")).toBe(true);
  });

  it("has no file path for a web address", () => {
    expect(linkDestination("https://example.com/a")?.filePath).toBeUndefined();
  });

  it("keeps the owning end of a host that is too long", () => {
    const destination = linkDestination(`https://github.com.${"a.".repeat(100)}evil.example/x`)!;
    expect(destination.host).toHaveLength(maximumHostLength);
    expect(destination.host.startsWith("\u2026")).toBe(true);
    expect(destination.host.endsWith("a.evil.example")).toBe(true);
    expect(destination.host).not.toContain("github");
  });
});
