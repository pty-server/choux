import { describe, expect, it } from "vitest";
import { LinkClickDetector, maximumClickMovementPx, type MousePress } from "./linkClick";

const at = (changes: Partial<MousePress> = {}): MousePress => ({ button: 0, ctrlKey: false, clientX: 40, clientY: 60, ...changes });

function isClick(press: MousePress, release: MousePress, isMac = false): boolean {
  const clicks = new LinkClickDetector(isMac);
  clicks.pressed(press);
  return clicks.isPlainLeftClick(release);
}

describe("link click detector", () => {
  it("accepts a left click", () => {
    expect(isClick(at(), at())).toBe(true);
  });

  it("accepts a click with a slightly unsteady hand", () => {
    expect(isClick(at(), at({ clientX: 40 + maximumClickMovementPx }))).toBe(true);
  });

  it.each([
    ["middle", 1],
    ["right", 2],
    ["back", 3],
  ])("rejects the %s button", (_name, button) => {
    expect(isClick(at({ button }), at({ button }))).toBe(false);
  });

  it.each([
    ["sideways", { clientX: 40 + maximumClickMovementPx + 1 }],
    ["down", { clientY: 60 + maximumClickMovementPx + 1 }],
    ["back over the start of the link", { clientX: 40 - maximumClickMovementPx - 1 }],
  ])("rejects a drag %s", (_direction, end) => {
    expect(isClick(at(), at(end))).toBe(false);
  });

  it("rejects releasing one button after pressing another", () => {
    expect(isClick(at({ button: 2 }), at())).toBe(false);
    expect(isClick(at(), at({ button: 2 }))).toBe(false);
  });

  it("treats Control as the context menu click on macOS only", () => {
    expect(isClick(at({ ctrlKey: true }), at({ ctrlKey: true }), true)).toBe(false);
    expect(isClick(at({ ctrlKey: true }), at({ ctrlKey: true }), false)).toBe(true);
  });

  it("rejects a release without a press", () => {
    expect(new LinkClickDetector(false).isPlainLeftClick(at())).toBe(false);
  });

  it("compares with the latest press", () => {
    const clicks = new LinkClickDetector(false);
    clicks.pressed(at({ clientX: 200 }));
    clicks.pressed(at());
    expect(clicks.isPlainLeftClick(at())).toBe(true);
  });
});
