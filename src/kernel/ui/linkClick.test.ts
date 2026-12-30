import { describe, expect, it } from "vitest";
import { LinkClickDetector, maximumClickMovementPx, type LinkAction, type MousePress } from "./linkClick";

const at = (changes: Partial<MousePress> = {}): MousePress => ({ button: 0, ctrlKey: false, metaKey: false, clientX: 40, clientY: 60, ...changes });

function actionOf(press: MousePress, release: MousePress, isMac = false): LinkAction | undefined {
  const clicks = new LinkClickDetector(isMac);
  clicks.pressed(press);
  return clicks.actionFor(release);
}

describe("link click detector", () => {
  it("shows the menu for a plain left click", () => {
    expect(actionOf(at(), at())).toBe("menu");
  });

  it("accepts a click with a slightly unsteady hand", () => {
    expect(actionOf(at(), at({ clientX: 40 + maximumClickMovementPx }))).toBe("menu");
  });

  it.each([
    ["middle", 1],
    ["right", 2],
    ["back", 3],
  ])("rejects the %s button", (_name, button) => {
    expect(actionOf(at({ button }), at({ button }))).toBeUndefined();
  });

  it.each([
    ["sideways", { clientX: 40 + maximumClickMovementPx + 1 }],
    ["down", { clientY: 60 + maximumClickMovementPx + 1 }],
    ["back over the start of the link", { clientX: 40 - maximumClickMovementPx - 1 }],
  ])("rejects a drag %s", (_direction, end) => {
    expect(actionOf(at(), at(end))).toBeUndefined();
  });

  it("rejects releasing one button after pressing another", () => {
    expect(actionOf(at({ button: 2 }), at())).toBeUndefined();
    expect(actionOf(at(), at({ button: 2 }))).toBeUndefined();
  });

  it("opens with Control, or with Command on macOS", () => {
    expect(actionOf(at({ ctrlKey: true }), at({ ctrlKey: true }))).toBe("open");
    expect(actionOf(at({ metaKey: true }), at({ metaKey: true }), true)).toBe("open");
    expect(actionOf(at({ metaKey: true }), at({ metaKey: true }))).toBe("menu");
  });

  it("leaves Control+click on macOS to the system's context menu", () => {
    expect(actionOf(at({ ctrlKey: true }), at({ ctrlKey: true }), true)).toBeUndefined();
  });

  it("shows the menu when the modifier is not held for the whole click", () => {
    expect(actionOf(at({ ctrlKey: true }), at())).toBe("menu");
    expect(actionOf(at(), at({ ctrlKey: true }))).toBe("menu");
  });

  it("does not open at the end of a drag with Control held", () => {
    expect(actionOf(at({ ctrlKey: true }), at({ ctrlKey: true, clientX: 90 }))).toBeUndefined();
  });

  it("rejects a release without a press", () => {
    expect(new LinkClickDetector(false).actionFor(at())).toBeUndefined();
  });

  it("compares with the latest press", () => {
    const clicks = new LinkClickDetector(false);
    clicks.pressed(at({ clientX: 200 }));
    clicks.pressed(at());
    expect(clicks.actionFor(at())).toBe("menu");
  });
});
