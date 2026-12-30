import { Terminal } from "@xterm/headless";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ILinkHandler } from "@xterm/xterm";
import type { LinkAction } from "./linkClick";
import { TerminalLinks, type HoveredLink } from "./terminalLinks";

const range = { start: { x: 1, y: 1 }, end: { x: 4, y: 1 } };
const click = {} as MouseEvent;
const safe = "https://example.com/a";

type RenderListener = (rows: { start: number; end: number }) => void;

class RenderedTerminal {
  readonly terminal = new Terminal({ cols: 20, rows: 5, scrollback: 100, allowProposedApi: true });
  readonly options: { linkHandler?: ILinkHandler | null } = {};
  private readonly renderListeners = new Set<RenderListener>();

  get buffer() { return this.terminal.buffer; }
  get parser() { return this.terminal.parser; }

  onRender = (listener: RenderListener) => {
    this.renderListeners.add(listener);
    return { dispose: () => void this.renderListeners.delete(listener) };
  };

  render(): void {
    for (const listener of this.renderListeners) listener({ start: 0, end: this.terminal.rows - 1 });
  }

  async write(data: string): Promise<void> {
    await new Promise<void>((resolve) => this.terminal.write(data, resolve));
    this.render();
  }

  underlined(row: number): string {
    const line = this.buffer.active.getLine(row)!;
    return Array.from({ length: line.length }, (_, x) => line.getCell(x)!)
      .map((cell) => (cell.isUnderline() ? cell.getChars() : ""))
      .join("");
  }
}

describe("terminal links", () => {
  let screen: RenderedTerminal;
  let links: TerminalLinks;
  let handler: ILinkHandler;
  let hovered: HoveredLink | undefined;
  const open = vi.fn();
  const openMenu = vi.fn();
  const actionFor = vi.fn((): LinkAction | undefined => "open");

  function hoverAndDisplay(uri: string): void {
    handler.hover!(click, uri, range);
    links.destinationDisplayed(true);
  }

  beforeEach(() => {
    open.mockReset();
    openMenu.mockReset();
    actionFor.mockReturnValue("open");
    hovered = undefined;
    screen = new RenderedTerminal();
    links = new TerminalLinks({ terminal: screen, actionFor, open, openMenu, onHover: (link) => (hovered = link) });
    handler = screen.options.linkHandler!;
  });

  afterEach(() => {
    links.dispose();
    screen.terminal.dispose();
  });

  it.each(["open", "menu"] as const)("shows the path of a file link but does nothing on a click that means %s", (action) => {
    const file = "file:///home/me/a.md";
    actionFor.mockReturnValue(action);
    hoverAndDisplay(file);
    expect(hovered?.destination.filePath).toBe("/home/me/a.md");
    links.pressStarted();
    handler.activate(click, file, range);
    expect(open).not.toHaveBeenCalled();
    expect(openMenu).not.toHaveBeenCalled();
  });

  it("shows the destination on hover and opens it on a click that asks for it", () => {
    hoverAndDisplay(safe);
    expect(hovered?.destination).toMatchObject({ host: "example.com", rest: "/a" });
    expect(hovered?.range).toBe(range);
    links.pressStarted();
    handler.activate(click, safe, range);
    expect(open).toHaveBeenCalledExactlyOnceWith(safe);
  });

  it("opens nothing and changes nothing when the gesture is not a click", () => {
    hoverAndDisplay(safe);
    const shown = hovered;
    links.pressStarted();
    actionFor.mockReturnValue(undefined);
    handler.activate(click, safe, range);
    expect(actionFor).toHaveBeenLastCalledWith(click);
    expect(open).not.toHaveBeenCalled();
    expect(openMenu).not.toHaveBeenCalled();
    expect(hovered).toBe(shown);
  });

  it("opens the menu instead of the link, even before the destination is on display", () => {
    actionFor.mockReturnValue("menu");
    links.pressStarted();
    handler.activate(click, safe, range);
    expect(openMenu).toHaveBeenCalledExactlyOnceWith(click, safe);
    expect(open).not.toHaveBeenCalled();
  });

  it("hides the destination on leave", () => {
    handler.hover!(click, safe, range);
    handler.leave!(click, safe, range);
    expect(hovered).toBeUndefined();
  });

  it("shows nothing and opens nothing for a blocked scheme", () => {
    handler.hover!(click, "javascript:alert(1)", range);
    links.pressStarted();
    handler.activate(click, "javascript:alert(1)", range);
    expect(hovered).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  it("shows the destination instead of opening one that is not on display", () => {
    hoverAndDisplay(safe);
    links.pressStarted();
    links.dismiss();
    handler.activate(click, safe, range);
    expect(hovered?.uri).toBe(safe);
    links.pressStarted();
    handler.activate(click, "https://other.example/", range);
    expect(hovered?.destination.host).toBe("other.example");
    expect(open).not.toHaveBeenCalled();
  });

  it("needs a second click where the first one is also the first hover", () => {
    links.pressStarted();
    hoverAndDisplay(safe);
    handler.activate(click, safe, range);
    expect(open).not.toHaveBeenCalled();
    expect(hovered?.uri).toBe(safe);
    links.destinationDisplayed(true);
    links.pressStarted();
    handler.activate(click, safe, range);
    expect(open).toHaveBeenCalledExactlyOnceWith(safe);
  });

  it("does not open a destination that has no room to be displayed", () => {
    handler.hover!(click, safe, range);
    links.destinationDisplayed(false);
    links.pressStarted();
    handler.activate(click, safe, range);
    expect(open).not.toHaveBeenCalled();
  });

  it("opens when the row is redrawn during the click", () => {
    hoverAndDisplay(safe);
    links.pressStarted();
    handler.leave!(click, safe, range);
    handler.hover!(click, safe, range);
    handler.activate(click, safe, range);
    expect(open).toHaveBeenCalledExactlyOnceWith(safe);
  });

  it("keeps the hint through output that does not move the view", async () => {
    handler.hover!(click, safe, range);
    await screen.write("more");
    expect(hovered?.uri).toBe(safe);
  });

  it("hides the hint when the view scrolls", async () => {
    await screen.write("line\r\n".repeat(20));
    handler.hover!(click, safe, range);
    screen.terminal.scrollLines(-3);
    screen.render();
    expect(hovered).toBeUndefined();
  });

  it("hides the hint when a program switches the screen", async () => {
    handler.hover!(click, safe, range);
    await screen.write("\x1b[?1049h");
    expect(hovered).toBeUndefined();
  });

  it("hides the hint and detaches when disposed", () => {
    handler.hover!(click, safe, range);
    links.dispose();
    expect(hovered).toBeUndefined();
    expect(screen.options.linkHandler).toBeNull();
  });

  it("marks only web and file links", async () => {
    await screen.write("\x1b]8;;https://example.com\x07web\x1b]8;;\x07 \x1b]8;id=1;file:///etc/passwd\x07file\x1b]8;;\x07 \x1b]8;;javascript:alert(1)\x07js\x1b]8;;\x07 \x1b]8;;file:///a%0Ab\x07nl\x1b]8;;\x07 \x1b]8;;http://[\x07bad\x1b]8;;\x07");
    expect(screen.buffer.active.getLine(0)!.translateToString(true)).toBe("web file js nl bad");
    expect(screen.underlined(0)).toBe("webfile");
  });

  it.each([
    ["an unclosed link", "\x1b]8;;https://example.com\x07a"],
    ["a link that an id without an address did not close", "\x1b]8;;https://example.com\x07a\x1b]8;id=1;\x07"],
  ])("does not extend %s over the text of a blocked one", async (_case, before) => {
    links.dispose();
    const passed: string[] = [];
    screen.terminal.parser.registerOscHandler(8, (data) => {
      passed.push(data);
      return false;
    });
    links = new TerminalLinks({ terminal: screen, actionFor, open, openMenu, onHover: () => {} });
    await screen.write(`${before}\x1b]8;;vscode://b\x07b\x1b]8;;\x07\x1b]8;;vscode://c\x07c`);
    expect(passed).toContain(";vscode://b");
    expect(passed).not.toContain(";vscode://c");
  });
});
