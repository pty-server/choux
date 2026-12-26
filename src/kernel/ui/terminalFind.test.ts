import { Terminal } from "@xterm/headless";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IDecoration, IDecorationOptions, IMarker } from "@xterm/xterm";
import { maximumWrappedRows, preferredWrappedRows, searchRows } from "./searchRows";
import {
  TerminalFind,
  matchLimit,
  maximumRefreshDelayMs,
  minimumRefreshDelayMs,
  refreshDelayMs,
  type FindState,
  type FindTerminal,
} from "./terminalFind";

const colors = { match: "#404000", matchText: "#ffffff", active: "#ffff00", activeText: "#000000" };

interface Highlight {
  text: string;
  row: number;
  active: boolean;
}

interface MarkedBuffer {
  ybase: number;
  y: number;
  addMarker(row: number): IMarker;
}

class LineOrderedDecorations {
  readonly items: IDecorationOptions[] = [];

  insert(added: IDecorationOptions): void {
    this.items.splice(this.firstAt(added.marker.line), 0, added);
  }

  remove(removed: IDecorationOptions): void {
    const { line } = removed.marker;
    for (let index = this.firstAt(line); this.items[index]?.marker.line === line; index++) {
      if (this.items[index] === removed) {
        this.items.splice(index, 1);
        return;
      }
    }
  }

  private firstAt(line: number): number {
    let low = 0;
    let high = this.items.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.items[middle].marker.line < line) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}

class DecoratedTerminal {
  readonly terminal: Terminal;
  readonly decorations = new LineOrderedDecorations();
  readonly scrolls: number[] = [];

  constructor(cols: number, rows: number, scrollback = 1000) {
    this.terminal = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
  }

  get cols() { return this.terminal.cols; }
  get rows() { return this.terminal.rows; }
  get buffer() { return this.terminal.buffer; }
  get onWriteParsed() { return this.terminal.onWriteParsed; }
  get onResize() { return this.terminal.onResize; }
  get onLineFeed() { return this.terminal.onLineFeed; }
  get onCursorMove() { return this.terminal.onCursorMove; }

  registerMarker(offset?: number) {
    const { buffer } = (this.terminal as unknown as { _core: { buffer: MarkedBuffer } })._core;
    return buffer.addMarker(buffer.ybase + buffer.y + (offset ?? 0));
  }

  registerDecoration(options: IDecorationOptions): IDecoration | undefined {
    if (options.marker.isDisposed) return undefined;
    const { x = 0, width = 1 } = options;
    if (x < 0 || width < 1) throw new Error("This API only accepts positive integers");
    this.decorations.insert(options);
    const removal = options.marker.onDispose(() => this.decorations.remove(options));
    const ignored = () => ({ dispose() {} });
    const decoration = {
      marker: options.marker,
      element: undefined,
      isDisposed: false,
      options: {},
      onRender: ignored,
      onDispose: ignored,
      dispose: () => {
        this.decorations.remove(options);
        removal.dispose();
      },
    };
    return decoration;
  }

  scrollLines(amount: number) {
    this.scrolls.push(amount);
    this.terminal.scrollLines(amount);
  }

  async write(data: string): Promise<void> {
    const parsed = new Promise<void>((resolve) => this.terminal.write(data, resolve));
    vi.advanceTimersByTime(0);
    await parsed;
  }

  highlights(): Highlight[] {
    return this.decorations.items
      .map(({ marker, x = 0, width = 1, layer }) => ({
        row: marker.line,
        x,
        active: layer === "top",
        text: this.terminal.buffer.active.getLine(marker.line)?.translateToString(false, x, x + width) ?? "",
      }))
      .sort((a, b) => a.row - b.row || a.x - b.x)
      .map(({ row, active, text }) => ({ row, active, text }));
  }

  activeHighlight(): Highlight | undefined {
    return this.highlights().find((highlight) => highlight.active);
  }
}

function withCols(buffer: Terminal["buffer"]["active"], cols: number) {
  return { cols, length: buffer.length, getLine: (row: number) => buffer.getLine(row) };
}

let find: TerminalFind | undefined;
let changes: { state: FindState; cause: "user" | "output" }[] = [];

function openFind(screen: DecoratedTerminal, now?: () => number): TerminalFind {
  const terminal: FindTerminal = screen;
  find = new TerminalFind({
    terminal,
    colors,
    onChange: (state, cause) => changes.push({ state, cause }),
    now,
  });
  return find;
}

function lines(count: number, text: (index: number) => string): string {
  return Array.from({ length: count }, (_, index) => text(index)).join("\r\n");
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  changes = [];
});

afterEach(() => {
  find?.dispose();
  find = undefined;
  vi.useRealTimers();
});

describe("terminal find", () => {
  it("counts matches, activates the nearest one above the viewport end and steps with wrap-around", async () => {
    const screen = new DecoratedTerminal(40, 5);
    await screen.write("Error one\r\nok\r\nerror two\r\nok\r\nERROR three");
    const terminalFind = openFind(screen);

    terminalFind.search("error", false);
    expect(terminalFind.state).toEqual({ count: 3, limited: false, active: 3, alternateScreen: false });
    expect(screen.activeHighlight()).toEqual({ row: 4, text: "ERROR", active: true });

    terminalFind.navigate("next");
    expect(terminalFind.state.active).toBe(1);
    terminalFind.navigate("previous");
    expect(terminalFind.state.active).toBe(3);
    terminalFind.navigate("previous");
    expect(terminalFind.state.active).toBe(2);

    terminalFind.search("error", true);
    expect(terminalFind.state).toMatchObject({ count: 1, active: 1 });
    expect(screen.activeHighlight()?.text).toBe("error");
  });

  it("wraps backwards when every match sits on the last buffer row", async () => {
    const screen = new DecoratedTerminal(40, 3);
    await screen.write("\r\n\r\naa bb aa bb aa");
    const terminalFind = openFind(screen);
    terminalFind.search("aa", false);
    const visited = [terminalFind.state.active];
    for (let press = 0; press < 3; press++) {
      terminalFind.navigate("previous");
      visited.push(terminalFind.state.active);
    }
    expect(visited).toEqual([3, 2, 1, 3]);
  });

  it("scrolls to a match only when the user moves to it", async () => {
    const screen = new DecoratedTerminal(40, 5);
    await screen.write(`needle\r\n${lines(50, (index) => `line ${index}`)}`);
    const terminalFind = openFind(screen);
    terminalFind.search("needle", false);
    expect(screen.buffer.active.viewportY).toBe(0);
    expect(terminalFind.activeViewportRow()).toBe(0);

    screen.scrollLines(100);
    expect(terminalFind.activeViewportRow()).toBeUndefined();
    const { viewportY } = screen.buffer.active;
    const scrollsBefore = screen.scrolls.length;
    await screen.write("\x1b[Hchanged\x1b[5;1H");
    terminalFind.search("needle", false);
    screen.scrollLines(100);
    const scrollsAfterSearch = screen.scrolls.length;
    expect(scrollsAfterSearch).toBeGreaterThan(scrollsBefore);
    await screen.write("x");
    vi.advanceTimersByTime(maximumRefreshDelayMs);
    expect(changes.at(-1)?.cause).toBe("output");
    expect(screen.scrolls.length).toBe(scrollsAfterSearch);
    expect(screen.buffer.active.viewportY).toBe(viewportY);
  });

  it("keeps the active match while output adds, moves and trims lines", async () => {
    const screen = new DecoratedTerminal(40, 5, 20);
    await screen.write("\r\n\r\n\r\nhit first\r\nhit second");
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);
    terminalFind.navigate("previous");
    expect(screen.activeHighlight()).toMatchObject({ row: 3 });

    await screen.write(`\r\n${lines(22, (index) => (index === 5 ? "hit third" : "noise"))}`);
    vi.advanceTimersByTime(maximumRefreshDelayMs);
    expect(terminalFind.state).toMatchObject({ count: 3, active: 1 });
    const active = screen.activeHighlight();
    expect(screen.buffer.active.getLine(active?.row ?? -1)?.translateToString(true)).toBe("hit first");
  });

  it("drops a match that was overwritten without a line feed or a net cursor move", async () => {
    const screen = new DecoratedTerminal(40, 5);
    await screen.write("needle\x1b[3;1H");
    const terminalFind = openFind(screen);
    terminalFind.search("needle", false);
    expect(terminalFind.state.count).toBe(1);
    await screen.write("\x1b7\x1b[1;1Hgone  \x1b8");
    vi.advanceTimersByTime(maximumRefreshDelayMs);
    expect(terminalFind.state).toMatchObject({ count: 0, active: undefined });
    expect(screen.highlights()).toEqual([]);
  });

  it("refreshes on a schedule while output never pauses", async () => {
    const screen = new DecoratedTerminal(40, 5);
    await screen.write("start\r\n");
    openFind(screen, () => 0).search("tick", false);
    for (let elapsed = 0; elapsed < 1000; elapsed += 50) {
      await screen.write("tick\r\n");
      vi.advanceTimersByTime(50);
    }
    const refreshes = changes.filter(({ cause }) => cause === "output");
    expect(refreshes).toHaveLength(5);
    expect(refreshes.at(-1)?.state.count).toBeGreaterThan(15);
  });

  it("follows the same match through a reflow in both directions", async () => {
    const screen = new DecoratedTerminal(40, 6);
    const text = `${"x".repeat(50)}target-a${"y".repeat(30)}target-b`;
    await screen.write(`intro\r\n${text}\r\nend`);
    const terminalFind = openFind(screen);
    terminalFind.search("target-", false);
    terminalFind.navigate("previous");
    expect(terminalFind.state).toMatchObject({ count: 2, active: 1 });

    for (const cols of [25, 70, 33]) {
      screen.terminal.resize(cols, 6);
      vi.advanceTimersByTime(maximumRefreshDelayMs);
      expect(terminalFind.state).toMatchObject({ count: 2, active: 1 });
      expect(screen.highlights().filter(({ active }) => !active).map(({ text }) => text).join("")).toBe("target-target-");
    }
  });

  it("starts over on the new contents after a snapshot reset", async () => {
    const screen = new DecoratedTerminal(40, 5);
    await screen.write(lines(30, (index) => `old hit ${index}`));
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);
    expect(terminalFind.state.count).toBe(30);

    screen.terminal.reset();
    expect(screen.highlights()).toEqual([]);
    expect(terminalFind.state.count).toBe(0);
    await screen.write("new hit\r\nprompt");
    vi.advanceTimersByTime(maximumRefreshDelayMs);
    expect(terminalFind.state).toMatchObject({ count: 1, active: 1 });
    expect(screen.activeHighlight()).toMatchObject({ row: 0, text: "hit" });
  });

  it("clears highlights on a switch to the alternate screen and searches only that screen", async () => {
    const screen = new DecoratedTerminal(40, 5);
    await screen.write(lines(30, () => "hit"));
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);

    await screen.write("\x1b[?1049h");
    expect(changes.at(-1)).toMatchObject({ cause: "output", state: { count: 0, alternateScreen: true } });
    expect(screen.highlights()).toEqual([]);

    await screen.write("\x1b[2;1Hhit in vim");
    vi.advanceTimersByTime(maximumRefreshDelayMs);
    expect(terminalFind.state).toMatchObject({ count: 1, active: 1, alternateScreen: true });

    await screen.write("\x1b[?1049l");
    vi.advanceTimersByTime(maximumRefreshDelayMs);
    expect(terminalFind.state).toMatchObject({ count: 30, alternateScreen: false });
  });

  it("releases highlights of rows a program erases or trims", async () => {
    const screen = new DecoratedTerminal(40, 5, 30);
    await screen.write(lines(35, () => "hit hit hit"));
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);
    for (let round = 0; round < 10; round++) {
      await screen.write(`\x1b[2;1H\x1b[J\x1b[3;1Hhit\x1b[1;1H\x1b[2Khit hit\x1b[5;1H\r\nhit`);
      terminalFind.search(round % 2 ? "hit" : "hi", false);
      expect(screen.highlights().filter(({ active }) => !active)).toHaveLength(terminalFind.state.count);
    }
    await screen.write("\x1b[H\x1b[2J\x1b[3J");
    terminalFind.search("", false);
    expect(screen.decorations.items).toEqual([]);
  });

  it("ignores cells an alternate screen keeps beyond its new width", async () => {
    const screen = new DecoratedTerminal(100, 5);
    await screen.write(`\x1b[?1049h\x1b[1;81Hneedle\x1b[3;1Hneedle\x1b[4;68Hneedle`);
    const terminalFind = openFind(screen);
    terminalFind.search("needle", false);
    expect(terminalFind.state.count).toBe(3);
    screen.terminal.resize(70, 5);
    await screen.write("\x1b[1;1Hx\x1b[K");
    vi.advanceTimersByTime(maximumRefreshDelayMs);
    expect(terminalFind.state).toMatchObject({ count: 1, active: 1 });
    expect(screen.activeHighlight()).toMatchObject({ row: 2, text: "needle" });
    terminalFind.navigate("next");
    expect(terminalFind.state.active).toBe(1);
  });

  it("keeps the active match in place when an alternate screen narrows", async () => {
    const screen = new DecoratedTerminal(100, 6);
    await screen.write("\x1b[?1049h\x1b[2;50Hhit\x1b[3;1Hhit\x1b[4;1Hhit");
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);
    terminalFind.navigate("next");
    expect(terminalFind.state.active).toBe(1);
    screen.terminal.resize(60, 6);
    vi.advanceTimersByTime(maximumRefreshDelayMs);
    expect(terminalFind.state).toMatchObject({ count: 3, active: 1 });
    screen.terminal.resize(90, 6);
    vi.advanceTimersByTime(maximumRefreshDelayMs);
    expect(terminalFind.state).toMatchObject({ count: 3, active: 1 });
  });

  it.each([
    ["previous", 2],
    ["next", 3],
  ] as const)("goes to the closest %s match when output just removed the active one", async (direction, expected) => {
    const screen = new DecoratedTerminal(40, 9);
    await screen.write("\r\nhit\r\n\r\nhit\r\n\r\nhit\r\n\r\nhit");
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);
    terminalFind.navigate("previous");
    expect(terminalFind.state.active).toBe(3);
    await screen.write("\x1b7\x1b[6;1Hxxx\x1b8");
    terminalFind.navigate(direction);
    expect(terminalFind.state).toMatchObject({ count: 3, active: expected });
  });

  it("finds text behind letters that grow when lowercased", async () => {
    const screen = new DecoratedTerminal(40, 5);
    await screen.write(`${"\u0130".repeat(3)}${"x".repeat(36)}q`);
    const terminalFind = openFind(screen);
    terminalFind.search("q", false);
    expect(terminalFind.state).toMatchObject({ count: 1, active: 1 });
    expect(screen.activeHighlight()?.text).toBe("q");
    terminalFind.search("\u0130x", false);
    expect(terminalFind.state.count).toBe(1);
  });

  it("prefers a visible match to a later one in a line that continues below the viewport", async () => {
    const screen = new DecoratedTerminal(20, 5);
    await screen.write(`hit\r\n${"x".repeat(200)}hit\r\n${lines(20, () => "noise")}`);
    screen.scrollLines(-100);
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);
    expect(terminalFind.state).toMatchObject({ count: 2, active: 1 });
    expect(screen.buffer.active.viewportY).toBe(0);
  });

  it("keeps the active match when the width changes and comes back before a refresh", async () => {
    const screen = new DecoratedTerminal(40, 6);
    await screen.write(`hit\r\n${"x".repeat(50)}hit\r\nhit\r\nend`);
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);
    terminalFind.navigate("previous");
    expect(terminalFind.state.active).toBe(2);
    screen.terminal.resize(80, 6);
    screen.terminal.resize(40, 6);
    vi.advanceTimersByTime(maximumRefreshDelayMs);
    expect(terminalFind.state).toMatchObject({ count: 3, active: 2 });
  });

  it("keeps the active match through a reflow of wide characters", async () => {
    const screen = new DecoratedTerminal(41, 10);
    await screen.write(`${"漢".repeat(100)}hit漢hit漢hit\r\nend`);
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);
    terminalFind.navigate("next");
    expect(terminalFind.state.active).toBe(1);
    for (const cols of [60, 33, 41]) {
      screen.terminal.resize(cols, 10);
      vi.advanceTimersByTime(maximumRefreshDelayMs);
      expect(terminalFind.state).toMatchObject({ count: 3, active: 1 });
    }
  });

  it.each(["", "\x1b[?1049h"])("steps on through matches of a screen that is cleared and redrawn", async (enterScreen) => {
    const screen = new DecoratedTerminal(40, 5);
    const redraw = "\x1b[H\x1b[2Jhit\r\nhit\r\nhit\r\nhit";
    await screen.write(enterScreen + redraw);
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);
    const visited = [];
    for (let round = 0; round < 5; round++) {
      await screen.write(redraw);
      if (round % 2) vi.advanceTimersByTime(maximumRefreshDelayMs);
      terminalFind.navigate("next");
      visited.push(terminalFind.state.active);
    }
    expect(visited).toEqual([1, 2, 3, 4, 1]);
  });

  it("ignores the difference between the two lowercase forms of sigma", async () => {
    const screen = new DecoratedTerminal(40, 5);
    await screen.write("\u039f\u03a3 \u03bf\u03c2");
    const terminalFind = openFind(screen);
    terminalFind.search("\u03a3", false);
    expect(terminalFind.state.count).toBe(2);
    terminalFind.search("\u03a3", true);
    expect(terminalFind.state.count).toBe(1);
  });

  it("reaches every match in wide text that was reflowed several times", async () => {
    const screen = new DecoratedTerminal(87, 12);
    const words = ["接続エラー", "が発生", "しました。", "再試行", "a", "id42 "];
    const text = Array.from({ length: 21 }, (_, index) => `${words[index % 6]}${words[(index * 5 + 1) % 6]}error`).join("");
    await screen.write(`${text.repeat(2)}\r\nend`);
    for (const cols of [85, 88, 61, 64, 33, 87]) {
      screen.terminal.resize(cols, 12);
      find?.dispose();
      const terminalFind = openFind(screen);
      terminalFind.search("error", false);
      const { count } = terminalFind.state;
      for (const direction of ["previous", "next"] as const) {
        const visited = new Set<number | undefined>();
        for (let press = 0; press < count; press++) {
          terminalFind.navigate(direction);
          visited.add(terminalFind.state.active);
        }
        expect(visited.size).toBe(count);
      }
    }
  });

  it("caps the count and still steps past the cap", async () => {
    const screen = new DecoratedTerminal(80, 5);
    await screen.write(lines(300, () => "e e e e e"));
    const terminalFind = openFind(screen);
    terminalFind.search("e", false);
    expect(terminalFind.state).toEqual({ count: matchLimit, limited: true, active: undefined, alternateScreen: false });
    expect(screen.activeHighlight()).toBeDefined();
    terminalFind.navigate("next");
    expect(terminalFind.state.active).toBe(1);
    expect(terminalFind.state.limited).toBe(true);
  });

  it("does not claim more matches than the cap when the count is exactly the cap", async () => {
    const screen = new DecoratedTerminal(80, 5);
    await screen.write(lines(matchLimit / 5, () => "e e e e e"));
    const terminalFind = openFind(screen);
    terminalFind.search("e", false);
    expect(terminalFind.state).toMatchObject({ count: matchLimit, limited: false, active: matchLimit });
  });

  it("highlights the right cells next to wide characters and emoji", async () => {
    const screen = new DecoratedTerminal(20, 5);
    await screen.write("漢字 hit 😀 hit\r\n漢字漢字漢字漢字漢字hit");
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);
    expect(terminalFind.state.count).toBe(3);
    expect(screen.highlights().filter(({ active }) => !active).map(({ text }) => text)).toEqual(["hit", "hit", "hit"]);
  });

  it("counts neighbors after a wide character that wrapped to the next row", async () => {
    const screen = new DecoratedTerminal(9, 5);
    await screen.write("bba-e-ba漢A-A-aa bb");
    const terminalFind = openFind(screen);
    terminalFind.search("a", true);
    expect(terminalFind.state.count).toBe(4);
  });

  it("accepts empty, blank, long and regex-like queries", async () => {
    const screen = new DecoratedTerminal(20, 5);
    await screen.write("a (b [c \\d\r\n漢字 İx");
    const terminalFind = openFind(screen);
    for (const query of ["", " ", "(", "[", "\\", ".*", "\u0000", "\ud83d", "漢", "İ", "x".repeat(256), ""]) {
      for (const caseSensitive of [true, false]) {
        terminalFind.search(query, caseSensitive);
        terminalFind.navigate("next");
        terminalFind.navigate("previous");
      }
    }
    terminalFind.search("(", false);
    expect(terminalFind.state.count).toBe(1);
    terminalFind.search("", false);
    expect(terminalFind.state).toMatchObject({ count: 0, active: undefined });
    expect(screen.highlights()).toEqual([]);
  });

  it("does nothing on output without a query and releases every marker when disposed", async () => {
    const screen = new DecoratedTerminal(40, 5);
    await screen.write("hit hit");
    const terminalFind = openFind(screen);
    await screen.write("\r\nhit");
    expect(vi.getTimerCount()).toBe(0);
    terminalFind.search("hit", false);
    await screen.write("\r\nhit");
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    terminalFind.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(screen.highlights()).toEqual([]);
    expect(screen.terminal.markers).toHaveLength(0);
    await screen.write("\r\nhit");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("can be disposed after the terminal", async () => {
    const screen = new DecoratedTerminal(40, 5);
    await screen.write("hit");
    const terminalFind = openFind(screen);
    terminalFind.search("hit", false);
    screen.terminal.dispose();
    expect(() => terminalFind.dispose()).not.toThrow();
  });
});

describe("endless wrapped lines", () => {
  it("finds text in a line whose beginning was trimmed away", async () => {
    const screen = new DecoratedTerminal(20, 5, 10);
    await screen.write(`${"x".repeat(1000)}needle${"x".repeat(40)}`);
    const terminalFind = openFind(screen);
    terminalFind.search("needle", false);
    expect(terminalFind.state).toMatchObject({ count: 1, active: 1 });
  });

  it("finds every match wherever a long line is split", async () => {
    const screen = new DecoratedTerminal(20, 5);
    const period = "needle1234567";
    const text = period.repeat(120);
    await screen.write(text);
    const terminalFind = openFind(screen);
    terminalFind.search("needle", false);
    expect(terminalFind.state.count).toBe(120);
  });

  it("splits long lines only between matches, up to a hard limit", async () => {
    const screen = new DecoratedTerminal(10, 5);
    await screen.write("abcde".repeat(400));
    const { active } = screen.buffer;
    expect([...searchRows(withCols(active, screen.cols), "zz", false).lineStarts][0]).toBe(preferredWrappedRows);
    expect([...searchRows(withCols(active, screen.cols), "eA", false).lineStarts][0]).toBe(maximumWrappedRows);
    expect([...searchRows(withCols(active, screen.cols), "eA", true).lineStarts][0]).toBe(preferredWrappedRows);
  });

  it("leaves ordinary lines whole", async () => {
    const screen = new DecoratedTerminal(10, 5);
    await screen.write(lines(20, () => "x".repeat(35)));
    expect(searchRows(withCols(screen.buffer.active, screen.cols), "x", false).lineStarts.size).toBe(0);
  });
});

describe("refresh pacing", () => {
  it("leaves at least nine tenths of the time to everything else within its bounds", () => {
    expect(refreshDelayMs(0)).toBe(minimumRefreshDelayMs);
    expect(refreshDelayMs(100)).toBe(900);
    expect(refreshDelayMs(10_000)).toBe(maximumRefreshDelayMs);
  });
});
