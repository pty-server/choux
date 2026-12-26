import { describe, expect, it } from "vitest";
import type { IMarker } from "@xterm/xterm";
import { RowMarkers } from "./rowMarkers";

function erasableMarkers() {
  const erasers = new Map<number, () => void>();
  let registered = 0;
  const markers = new RowMarkers((row) => {
    registered++;
    const marker = { id: row, line: row, isDisposed: false, onDispose: () => ({ dispose() {} }), dispose: () => {} };
    marker.dispose = () => {
      marker.isDisposed = true;
      marker.line = -1;
    };
    erasers.set(row, marker.dispose);
    return marker satisfies IMarker;
  });
  return { markers, erase: (row: number) => erasers.get(row)?.(), registeredCount: () => registered };
}

describe("row markers", () => {
  it("shares one terminal marker between highlights on a row", () => {
    const { markers, registeredCount } = erasableMarkers();
    expect(markers.at(4)).toBe(markers.at(4));
    expect(registeredCount()).toBe(1);
  });

  it("keeps lines in row order after rows are erased, whatever the order of registration", () => {
    const { markers, erase } = erasableMarkers();
    const [eight, two, five] = [markers.at(8), markers.at(2), markers.at(5)];
    erase(5);
    expect([two.line, five.line, eight.line]).toEqual([2, 2, 8]);
    erase(8);
    expect([two.line, five.line, eight.line]).toEqual([2, 2, 2]);
    erase(2);
    expect([two.line, five.line, eight.line]).toEqual([-1, -1, -1]);
  });
});
