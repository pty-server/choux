import { SearchAddon, type ISearchOptions } from "@xterm/addon-search";
import type { IDecoration, IDecorationOptions, IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { RowMarkers } from "./rowMarkers";
import { cellMatchingText, cellsUsedInRow, foldCase, lineWithin, searchRows, type SearchableBuffer, type SearchRows } from "./searchRows";
import type { FindColors } from "./terminalFindColors";

export const matchLimit = 1000;
export const minimumRefreshDelayMs = 200;
export const maximumRefreshDelayMs = 3000;
const idleShareOfRefresh = 9;

export type FindDirection = "next" | "previous";

export interface FindState {
  count: number;
  limited: boolean;
  active: number | undefined;
  alternateScreen: boolean;
}

export interface FindOptions {
  terminal: FindTerminal;
  colors: FindColors;
  onChange: (state: FindState, cause: "user" | "output") => void;
  now?: () => number;
}

export type FindTerminal = Pick<
  Terminal,
  | "cols"
  | "rows"
  | "buffer"
  | "onWriteParsed"
  | "onResize"
  | "onLineFeed"
  | "onCursorMove"
  | "registerMarker"
  | "registerDecoration"
  | "scrollLines"
>;

interface Anchor {
  marker: IMarker;
  row: number;
  col: number;
  size: number;
  cols: number;
  reflowed: boolean;
  lineStart: IMarker;
  offsetInLine: number;
}

interface CellPosition {
  x: number;
  y: number;
}

export function refreshDelayMs(lastRefreshMs: number): number {
  return Math.min(maximumRefreshDelayMs, Math.max(minimumRefreshDelayMs, lastRefreshMs * idleShareOfRefresh));
}

const neverFires = (): IDisposable => ({ dispose() {} });

export class TerminalFind {
  private readonly terminal: FindTerminal;
  private readonly onChange: FindOptions["onChange"];
  private readonly now: () => number;
  private readonly subscriptions: IDisposable[];
  private readonly searchedTerminal: Terminal;
  private colors: FindColors;
  private query = "";
  private caseSensitive = false;
  private addon: SearchAddon | undefined;
  private searchedRows: SearchRows = { lineStarts: new Set(), paddedRows: new Set() };
  private readonly highlightedRows: RowMarkers;
  private anchor: Anchor | undefined;
  private followsMatch = false;
  private searchingAgain = false;
  private stale = true;
  private lastRefreshMs = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private results = { resultCount: 0, resultIndex: -1 };

  constructor({ terminal, colors, onChange, now = () => performance.now() }: FindOptions) {
    this.terminal = terminal;
    this.colors = colors;
    this.onChange = onChange;
    this.now = now;
    this.highlightedRows = new RowMarkers((row) => this.markRow(row));
    this.searchedTerminal = this.createSearchedTerminal();
    this.subscriptions = [
      terminal.onWriteParsed(() => this.markStale()),
      terminal.onResize(({ cols }) => {
        if (this.anchor !== undefined && this.anchor.cols !== cols) this.anchor.reflowed = true;
        this.markStale();
      }),
      terminal.buffer.onBufferChange(() => this.leaveBuffer()),
    ];
  }

  get state(): FindState {
    const { resultCount, resultIndex } = this.results;
    return {
      count: Math.min(resultCount, matchLimit),
      limited: resultCount > matchLimit,
      active: resultIndex >= 0 && resultIndex < matchLimit ? resultIndex + 1 : undefined,
      alternateScreen: this.terminal.buffer.active.type === "alternate",
    };
  }

  search(query: string, caseSensitive: boolean): void {
    this.query = query;
    this.caseSensitive = caseSensitive;
    if (query.length === 0) {
      this.clearHighlights();
      this.dropAnchor();
      this.cancelRefresh();
    } else {
      this.searchAgain(true);
    }
    this.onChange(this.state, "user");
  }

  navigate(direction: FindDirection): void {
    if (this.query.length === 0) return;
    if (this.stale) this.searchAgainFromSamePlace();
    if (this.results.resultCount > 0) {
      this.followsMatch = true;
      if (!this.step(direction)) {
        this.dropAnchor();
        this.step(direction);
      }
      this.followsMatch = false;
    }
    this.onChange(this.state, "user");
  }

  setColors(colors: FindColors): void {
    this.colors = colors;
    this.markStale();
  }

  activeViewportRow(): number | undefined {
    if (this.results.resultCount === 0) return undefined;
    const position = this.anchorStart();
    if (position === undefined) return undefined;
    const row = position.y - this.terminal.buffer.active.viewportY;
    return row >= 0 && row < this.terminal.rows ? row : undefined;
  }

  dispose(): void {
    this.cancelRefresh();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.clearHighlights();
    this.dropAnchor();
  }

  private markStale(): void {
    this.stale = true;
    if (this.query.length === 0 || this.refreshTimer !== undefined) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      this.searchAgain(false);
      this.onChange(this.state, "output");
    }, refreshDelayMs(this.lastRefreshMs));
  }

  private leaveBuffer(): void {
    this.clearHighlights();
    this.dropAnchor();
    this.markStale();
    this.onChange(this.state, "output");
  }

  private cancelRefresh(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  private clearHighlights(): void {
    this.addon?.dispose();
    this.addon = undefined;
    this.highlightedRows.dispose();
    this.results = { resultCount: 0, resultIndex: -1 };
    this.stale = true;
  }

  private searchAgain(followsMatch: boolean): void {
    const startedAt = this.now();
    this.cancelRefresh();
    this.clearHighlights();
    this.searchedRows = searchRows(this.searchableBuffer(), this.query, this.caseSensitive);
    if (this.anchorStart() === undefined) this.anchorAtViewportEnd();

    const addon = new SearchAddon({ highlightLimit: matchLimit + 1 });
    addon.activate(this.searchedTerminal);
    addon.onDidChangeResults((results) => {
      this.results = results;
    });
    this.addon = addon;
    this.followsMatch = followsMatch;
    this.searchingAgain = true;
    addon.findPrevious(this.searchedQuery(), this.searchOptions());
    this.searchingAgain = false;
    this.followsMatch = false;
    this.stale = false;
    this.lastRefreshMs = this.now() - startedAt;
  }

  private searchAgainFromSamePlace(): void {
    if (this.anchorStart() === undefined) this.anchorAtViewportEnd();
    const start = this.anchorStart();
    const size = this.anchor?.size;
    this.searchAgain(false);
    if (start !== undefined && size !== undefined) this.placeAnchor(start.y, start.x, size);
  }

  private step(direction: FindDirection): boolean {
    if (this.addon === undefined) return false;
    return direction === "next"
      ? this.addon.findNext(this.searchedQuery(), this.searchOptions())
      : this.addon.findPrevious(this.searchedQuery(), this.searchOptions());
  }

  private searchedQuery(): string {
    return this.caseSensitive ? this.query : foldCase(this.query);
  }

  private searchOptions(): ISearchOptions {
    return {
      caseSensitive: this.caseSensitive,
      decorations: {
        matchBackground: this.colors.match,
        matchOverviewRuler: this.colors.match,
        activeMatchBackground: this.colors.active,
        activeMatchColorOverviewRuler: this.colors.active,
      },
    };
  }

  private createSearchedTerminal(): Terminal {
    const { terminal } = this;
    const lineAt = (row: number) => {
      const buffer = terminal.buffer.active;
      const { cols } = terminal;
      const line = lineWithin(buffer, row);
      if (line === undefined) return undefined;
      const startsLine = this.searchedRows.lineStarts.has(row);
      const continues = this.searchedRows.lineStarts.has(row + 1);
      const padded = this.searchedRows.paddedRows.has(row);
      const textEnd = padded ? cols - 1 : cols;
      const cellAt = cellMatchingText(line, buffer.getNullCell(), cols);
      return {
        isWrapped: line.isWrapped && !startsLine,
        length: cols,
        getCell: (col: number) => (padded && col === textEnd ? buffer.getNullCell() : cellAt(col)),
        translateToString: (trimRight: boolean) => {
          const text = line.translateToString(trimRight && !continues, 0, textEnd);
          return this.caseSensitive ? text : foldCase(text);
        },
      };
    };
    const activeBuffer = {
      get baseY() { return terminal.buffer.active.baseY; },
      get cursorY() { return terminal.buffer.active.cursorY; },
      get viewportY() { return terminal.buffer.active.viewportY; },
      get length() { return terminal.buffer.active.length; },
      getLine: lineAt,
    };
    const view = {
      get cols() { return terminal.cols; },
      get rows() { return terminal.rows; },
      buffer: { active: activeBuffer },
      onWriteParsed: neverFires,
      onResize: neverFires,
      onLineFeed: terminal.onLineFeed,
      onCursorMove: terminal.onCursorMove,
      registerMarker: (offset: number) => this.highlightedRows.at(this.cursorRow() + offset),
      registerDecoration: (options: IDecorationOptions) => this.highlight(options),
      getSelectionPosition: () => this.anchorRange(),
      clearSelection() {},
      select: (col: number, row: number, size: number) => this.placeAnchor(row, col, size),
      scrollLines: (amount: number) => {
        if (this.followsMatch) terminal.scrollLines(amount);
      },
    };
    return view as unknown as Terminal;
  }

  private highlight(options: IDecorationOptions): IDecoration | undefined {
    const { x = 0, width = 1 } = options;
    if (width < 1 || x + width > this.terminal.cols) return undefined;
    return this.terminal.registerDecoration(this.withReadableText(options));
  }

  private withReadableText(options: IDecorationOptions): IDecorationOptions {
    return options.backgroundColor === this.colors.active
      ? { ...options, foregroundColor: this.colors.activeText, layer: "top" }
      : { ...options, foregroundColor: this.colors.matchText };
  }

  private cursorRow(): number {
    const { baseY, cursorY } = this.terminal.buffer.active;
    return baseY + cursorY;
  }

  private markRow(row: number): IMarker {
    return this.terminal.registerMarker(row - this.cursorRow());
  }

  private searchableBuffer(): SearchableBuffer {
    const buffer = this.terminal.buffer.active;
    return { cols: this.terminal.cols, length: buffer.length, getLine: (row) => buffer.getLine(row) };
  }

  private placeAnchor(row: number, col: number, size: number): void {
    this.dropAnchor();
    const buffer = this.searchableBuffer();
    let lineStart = row;
    let offsetInLine = col;
    while (lineStart > 0 && lineWithin(buffer, lineStart)?.isWrapped) {
      lineStart--;
      offsetInLine += cellsUsedInRow(buffer, lineStart);
    }
    this.anchor = {
      marker: this.markRow(row),
      row,
      col,
      size,
      cols: buffer.cols,
      reflowed: false,
      lineStart: this.markRow(lineStart),
      offsetInLine,
    };
  }

  private anchorAtViewportEnd(): void {
    this.placeAnchor(this.terminal.buffer.active.viewportY + this.terminal.rows - 1, this.terminal.cols, 0);
  }

  private dropAnchor(): void {
    this.anchor?.marker.dispose();
    this.anchor?.lineStart.dispose();
    this.anchor = undefined;
  }

  private anchorStart(): CellPosition | undefined {
    const { anchor } = this;
    if (anchor === undefined) return undefined;
    const isNormalBuffer = this.terminal.buffer.active.type === "normal";
    if (anchor.reflowed && isNormalBuffer && !anchor.lineStart.isDisposed) {
      return this.positionInLine(anchor.lineStart.line, anchor.offsetInLine);
    }
    const y = anchor.marker.isDisposed ? anchor.row : anchor.marker.line;
    return { x: Math.min(anchor.col, this.terminal.cols), y };
  }

  private positionInLine(lineStart: number, offsetInLine: number): CellPosition {
    const buffer = this.searchableBuffer();
    let y = lineStart;
    let x = offsetInLine;
    while (x >= cellsUsedInRow(buffer, y) && lineWithin(buffer, y + 1)?.isWrapped) {
      x -= cellsUsedInRow(buffer, y);
      y++;
    }
    return { x: Math.min(x, buffer.cols), y };
  }

  private anchorRange(): { start: CellPosition; end: CellPosition } | undefined {
    const start = this.anchorStart();
    if (start === undefined || this.anchor === undefined) return undefined;
    const { size } = this.anchor;
    if (size === 0) {
      const nothingToExtend = { x: 0, y: this.terminal.buffer.active.length };
      return { start: this.searchingAgain ? nothingToExtend : start, end: start };
    }
    const { cols } = this.terminal;
    const endOffset = start.x + size;
    return { start, end: { x: endOffset % cols, y: start.y + Math.floor(endOffset / cols) } };
  }
}
