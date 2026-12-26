import type { IBuffer, IBufferCell, IBufferLine } from "@xterm/xterm";

type BufferLines = Pick<IBuffer, "length" | "getLine">;
export type SearchableBuffer = BufferLines & { cols: number };

export type SearchCell = Pick<IBufferCell, "getWidth" | "getCode" | "getChars">;

export interface SearchRows {
  lineStarts: ReadonlySet<number>;
  paddedRows: ReadonlySet<number>;
}

export const preferredWrappedRows = 16;
export const maximumWrappedRows = 64;

export function lineWithin(buffer: BufferLines, row: number): IBufferLine | undefined {
  return row >= 0 && row < buffer.length ? buffer.getLine(row) : undefined;
}

function isPaddedForWideCharacter(line: IBufferLine, next: IBufferLine, cols: number): boolean {
  const lastCell = line.getCell(cols - 1);
  return lastCell?.getCode() === 0 && lastCell.getWidth() === 1 && next.getCell(0)?.getWidth() === 2;
}

function wrappedRowText(line: IBufferLine, next: IBufferLine | undefined, cols: number): string {
  const padded = next !== undefined && isPaddedForWideCharacter(line, next, cols);
  return line.translateToString(false, 0, padded ? cols - 1 : cols);
}

export function foldCase(text: string): string {
  return text.replaceAll("\u0130", "i").toLowerCase().replaceAll("\u03c2", "\u03c3");
}

export function cellMatchingText(line: IBufferLine, blank: IBufferCell, cols: number): (col: number) => SearchCell | undefined {
  let widthsInText: Uint8Array | undefined;
  function readWidths(): Uint8Array {
    const widths = new Uint8Array(cols);
    for (let col = 0; col < cols; ) {
      const width = line.getCell(col, blank)?.getWidth() || 1;
      widths[col] = width;
      col += width;
    }
    return widths;
  }
  return (col) => {
    if (col >= cols) return undefined;
    const cell = line.getCell(col);
    if (cell === undefined) return undefined;
    widthsInText ??= readWidths();
    const width = widthsInText[col];
    if (cell.getWidth() === width) return cell;
    return { getWidth: () => width, getCode: () => cell.getCode(), getChars: () => (width === 0 ? "" : cell.getChars()) };
  };
}

export function cellsUsedInRow(buffer: SearchableBuffer, row: number): number {
  const line = lineWithin(buffer, row);
  const next = lineWithin(buffer, row + 1);
  const padded = line !== undefined && next?.isWrapped && isPaddedForWideCharacter(line, next, buffer.cols);
  return padded ? buffer.cols - 1 : buffer.cols;
}

function textBefore(buffer: SearchableBuffer, row: number, length: number): string {
  let text = "";
  let next = lineWithin(buffer, row);
  for (let y = row - 1; text.length < length && next?.isWrapped; y--) {
    const line = lineWithin(buffer, y);
    if (line === undefined) break;
    text = wrappedRowText(line, next, buffer.cols) + text;
    next = line;
  }
  return length === 0 ? "" : text.slice(-length);
}

function textFrom(buffer: SearchableBuffer, row: number, length: number): string {
  let text = "";
  let line = lineWithin(buffer, row);
  for (let y = row + 1; text.length < length && line !== undefined; y++) {
    const next = lineWithin(buffer, y);
    const wrapped = next?.isWrapped ? next : undefined;
    text += wrappedRowText(line, wrapped, buffer.cols);
    line = wrapped;
  }
  return text.slice(0, length);
}

function matchCrossesInto(buffer: SearchableBuffer, row: number, query: string, caseSensitive: boolean): boolean {
  const reach = query.length - 1;
  const joined = textBefore(buffer, row, reach) + textFrom(buffer, row, reach);
  return caseSensitive ? joined.includes(query) : foldCase(joined).includes(foldCase(query));
}

export function searchRows(buffer: SearchableBuffer, query: string, caseSensitive: boolean): SearchRows {
  const lineStarts = new Set<number>();
  const paddedRows = new Set<number>();
  let lineStart = 0;
  let previous: IBufferLine | undefined;
  for (let row = 0; row < buffer.length; row++) {
    const line = lineWithin(buffer, row);
    if (!line?.isWrapped) {
      lineStart = row;
      previous = line;
      continue;
    }
    if (previous !== undefined && isPaddedForWideCharacter(previous, line, buffer.cols)) paddedRows.add(row - 1);
    previous = line;
    const length = row - lineStart;
    const splitsHere =
      row === 0
      || length >= maximumWrappedRows
      || (length >= preferredWrappedRows && !matchCrossesInto(buffer, row, query, caseSensitive));
    if (!splitsHere) continue;
    lineStarts.add(row);
    lineStart = row;
  }
  return { lineStarts, paddedRows };
}
