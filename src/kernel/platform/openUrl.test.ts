import { afterEach, describe, expect, it, vi } from "vitest";
import { openExternalUrl, parseHttpUrl } from "./openUrl";

const blocked = [
  "javascript:alert(1)",
  "data:text/html,<b>x</b>",
  "file:///etc/passwd",
  "vscode://file/etc/passwd",
  "mailto:someone@example.com",
  "blob:https://example.com/1",
  "https://",
  "example.com",
  "",
];

describe("external urls", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(blocked)("treats %s as not openable", (uri) => {
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    openExternalUrl(uri);
    expect(parseHttpUrl(uri)).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["http://example.com/a", "HTTPS://Example.com/a"])("opens %s without an opener", (uri) => {
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    openExternalUrl(uri);
    expect(open).toHaveBeenCalledExactlyOnceWith(new URL(uri), "_blank", "noopener,noreferrer");
  });
});
