export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface VisibleArea extends Point, Size {}

export const contextMenuGapPx = 4;

function placeAlongAxis(pointer: number, size: number, start: number, length: number): number {
  const lastFitting = start + length - contextMenuGapPx - size;
  const after = pointer + contextMenuGapPx;
  if (after <= lastFitting) return after;
  const before = Math.min(pointer - contextMenuGapPx - size, lastFitting);
  if (before >= start) return before;
  return Math.max(start, lastFitting);
}

export function contextMenuPlacement(pointer: Point, menu: Size, visible: VisibleArea): Point {
  return {
    x: placeAlongAxis(pointer.x, menu.width, visible.x, visible.width),
    y: placeAlongAxis(pointer.y, menu.height, visible.y, visible.height),
  };
}

export function visibleWindowArea(): VisibleArea {
  const viewport = window.visualViewport;
  if (!viewport) return { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  return { x: viewport.offsetLeft, y: viewport.offsetTop, width: viewport.width, height: viewport.height };
}
