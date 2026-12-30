import { describe, expect, it } from "vitest";
import { contextMenuGapPx as gap, contextMenuPlacement, type Point } from "./contextMenuPlacement";

const menu = { width: 200, height: 100 };
const visible = { x: 0, y: 0, width: 1000, height: 600 };

function covers(place: Point, pointer: Point): boolean {
  return pointer.x >= place.x && pointer.x <= place.x + menu.width && pointer.y >= place.y && pointer.y <= place.y + menu.height;
}

describe("context menu placement", () => {
  it("opens below and to the right of the pointer", () => {
    expect(contextMenuPlacement({ x: 50, y: 60 }, menu, visible)).toEqual({ x: 50 + gap, y: 60 + gap });
  });

  it("opens on the other side of the pointer where it would not fit", () => {
    expect(contextMenuPlacement({ x: 990, y: 590 }, menu, visible)).toEqual({ x: 990 - gap - 200, y: 590 - gap - 100 });
  });

  it("never covers the pointer in a window with room for it", () => {
    for (let x = 0; x <= visible.width; x += 5) {
      for (let y = 0; y <= visible.height; y += 5) {
        const place = contextMenuPlacement({ x, y }, menu, visible);
        expect(covers(place, { x, y })).toBe(false);
        expect(place.x).toBeGreaterThanOrEqual(0);
        expect(place.y).toBeGreaterThanOrEqual(0);
        expect(place.x + menu.width).toBeLessThanOrEqual(visible.width);
        expect(place.y + menu.height).toBeLessThanOrEqual(visible.height);
      }
    }
  });

  it("stays above an on-screen keyboard, even when the pointer is behind it", () => {
    const aboveKeyboard = { ...visible, height: 300 };
    expect(contextMenuPlacement({ x: 50, y: 259 }, menu, aboveKeyboard).y).toBe(259 - gap - 100);
    expect(contextMenuPlacement({ x: 50, y: 500 }, menu, aboveKeyboard).y).toBe(300 - gap - 100);
  });

  it("follows a panned view", () => {
    const panned = { x: 400, y: 200, width: 500, height: 300 };
    expect(contextMenuPlacement({ x: 880, y: 480 }, menu, panned)).toEqual({ x: 880 - gap - 200, y: 480 - gap - 100 });
  });

  it("starts at the edge when neither side has room", () => {
    expect(contextMenuPlacement({ x: 100, y: 50 }, menu, { ...visible, width: 150, height: 80 })).toEqual({ x: 0, y: 0 });
  });
});
