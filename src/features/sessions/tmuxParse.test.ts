import { describe, expect, it } from "vitest";
import { parsePanes, parseServerListing, parseTty, parseWindows, windowDetail, type TmuxWindow } from "./tmuxParse";

function window(overrides: Partial<TmuxWindow> = {}): TmuxWindow {
  return { id: "@1", index: "0", name: "editor", active: false, command: "nvim", paneTitle: "", ...overrides };
}

describe("parseTty", () => {
  it("reads the bare device from ps output", () => {
    expect(parseTty("pts/5\n")).toBe("pts/5");
  });

  it("strips a /dev prefix", () => {
    expect(parseTty("/dev/pts/5\n")).toBe("pts/5");
  });

  it("returns undefined when the process has no controlling terminal", () => {
    expect(parseTty("?\n")).toBeUndefined();
  });

  it("returns undefined for empty output", () => {
    expect(parseTty("")).toBeUndefined();
  });
});

describe("parseServerListing", () => {
  const listed = "server\t/tmp/a,7\nclient\t/dev/pts/3\t$1\nclient\t\t$1\nclient\t/dev/pts/5\t$12\nwindow\t$1\t@1\t0\tone\t1\tzsh\t\nwindow\t$12\t@2\t0\ttwo\t1\tzsh\t\npane\t%1\t@1\tzsh\t101\n";

  it("matches a client across the /dev prefix mismatch", () => {
    expect(parseServerListing(listed).windowsOnTty("pts/5")).toMatchObject([{ id: "@2", name: "two" }]);
    expect(parseServerListing(listed).windowsOnTty("/dev/pts/3")).toMatchObject([{ id: "@1", name: "one" }]);
  });

  it("knows no windows for a tty that no client holds", () => {
    expect(parseServerListing(listed).windowsOnTty("pts/9")).toBeUndefined();
    expect(parseServerListing("").windowsOnTty("pts/5")).toBeUndefined();
  });

  it("keeps an unusual socket path whole", () => {
    const path = "/tmp/a,1 \"ż\"\tpane\t%1,7";
    expect(parseServerListing(listed.replace("/tmp/a,7", path)).tmuxServer).toBe(path);
  });

  it("knows no server without a socket path and pid", () => {
    expect(parseServerListing(listed.replace("/tmp/a,7", ",7")).tmuxServer).toBeUndefined();
    expect(parseServerListing(listed.replace("/tmp/a,7", "/tmp/a,")).tmuxServer).toBeUndefined();
  });
});

describe("parseWindows", () => {
  it("parses a listing and marks the active window", () => {
    const stdout = "@1\t0\teditor\t1\tnvim\tnvim src/main.ts\n@2\t1\tserver\t0\tnpm\tnpm run dev\n";

    expect(parseWindows(stdout)).toEqual([
      { id: "@1", index: "0", name: "editor", active: true, command: "nvim", paneTitle: "nvim src/main.ts" },
      { id: "@2", index: "1", name: "server", active: false, command: "npm", paneTitle: "npm run dev" },
    ]);
  });

  it("keeps a tab inside the pane title, which is arbitrary program-set text", () => {
    expect(parseWindows("@1\t0\teditor\t1\tnvim\tone\ttwo\n")).toEqual([
      { id: "@1", index: "0", name: "editor", active: true, command: "nvim", paneTitle: "one\ttwo" },
    ]);
  });

  it("tolerates a missing pane command and title", () => {
    expect(parseWindows("@1\t0\tshell\t1\n")).toEqual([
      { id: "@1", index: "0", name: "shell", active: true, command: "", paneTitle: "" },
    ]);
  });

  it("skips malformed lines", () => {
    expect(parseWindows("garbage\n@1\t0\tshell\t1\tzsh\tzsh\n")).toEqual([
      { id: "@1", index: "0", name: "shell", active: true, command: "zsh", paneTitle: "zsh" },
    ]);
  });

  it("returns an empty list for empty output", () => {
    expect(parseWindows("")).toEqual([]);
  });
});

describe("windowDetail", () => {
  it("prefers the pane title over the process name", () => {
    expect(windowDetail(window({ paneTitle: "nvim src/main.ts" }))).toBe("nvim src/main.ts");
  });

  it("falls back to the command when no title is set", () => {
    expect(windowDetail(window({ paneTitle: "" }))).toBe("nvim");
  });

  it("drops a title that only repeats the window name", () => {
    expect(windowDetail(window({ name: "bash", command: "bash", paneTitle: "bash" }))).toBe("");
  });

  it("drops a repeat regardless of case or padding", () => {
    expect(windowDetail(window({ name: "Bash", command: "bash", paneTitle: " BASH " }))).toBe("");
  });

  it("returns nothing when neither title nor command is set", () => {
    expect(windowDetail(window({ command: "", paneTitle: "" }))).toBe("");
  });

  it("keeps the active window's detail, which the session row does not always carry", () => {
    expect(windowDetail(window({ active: true, paneTitle: "* detect-session-views" }))).toBe("* detect-session-views");
  });
});

describe("parsePanes", () => {
  it("maps every pane to its window, command and pid", () => {
    expect(parsePanes("%1\t@0\tbash\t101\n%2\t@0\tclaude\t102\n%3\t@1\tnvim\t103\n")).toEqual([
      { id: "%1", windowId: "@0", command: "bash", pid: "101" },
      { id: "%2", windowId: "@0", command: "claude", pid: "102" },
      { id: "%3", windowId: "@1", command: "nvim", pid: "103" },
    ]);
  });

  it("keeps a pane whose command is empty", () => {
    expect(parsePanes("%1\t@0\t\t101")).toEqual([{ id: "%1", windowId: "@0", command: "", pid: "101" }]);
  });

  it("keeps a pane whose pid is missing", () => {
    expect(parsePanes("%1\t@0\tbash")).toEqual([{ id: "%1", windowId: "@0", command: "bash", pid: "" }]);
  });

  it("skips blank and truncated lines", () => {
    expect(parsePanes("\n%1\n%2\t@0\tbash\t102\n")).toEqual([{ id: "%2", windowId: "@0", command: "bash", pid: "102" }]);
  });

  it("returns nothing for empty output", () => {
    expect(parsePanes("")).toEqual([]);
  });
});
