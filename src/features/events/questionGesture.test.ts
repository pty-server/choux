import { beforeEach, describe, expect, it } from "vitest";
import { createQuestionGestureGuard, SETTLE_MS, wrapIndex, type QuestionGestureGuard } from "./questionGesture";

const ALLOW = "option:allow";
const DENY = "option:deny";

let clock: number;
let guard: QuestionGestureGuard;

function wait(ms: number): void {
  clock += ms;
}

function showPainted(questionId: string): void {
  guard.show(questionId);
  guard.painted(questionId);
}

function showSettled(questionId: string): void {
  showPainted(questionId);
  wait(SETTLE_MS);
}

function pointerDown(control: string | undefined, overrides: { button?: number; isPrimary?: boolean } = {}): void {
  guard.pointerDown({ control, button: 0, isPrimary: true, ...overrides });
}

function click(control: string, clickCount = 1): string | undefined {
  return guard.activate({ control, clickCount });
}

function press(control: string, clickCount = 1): string | undefined {
  pointerDown(control);
  guard.pointerUp({ isPrimary: true });
  return click(control, clickCount);
}

function keyDown(key: string, control: string | undefined, overrides: { code?: string; repeat?: boolean; isComposing?: boolean } = {}): void {
  guard.keyDown({ key, code: key === " " ? "Space" : key, repeat: false, isComposing: false, control, ...overrides });
}

function keyUp(key: string, code = key === " " ? "Space" : key): void {
  guard.keyUp({ key, code });
}

function assistiveClick(control: string): string | undefined {
  return click(control, 0);
}

beforeEach(() => {
  clock = 10_000;
  guard = createQuestionGestureGuard(() => clock);
});

describe("pointer gestures", () => {
  it("answers the displayed question for a fresh press", () => {
    showSettled("A");
    expect(press(ALLOW)).toBe("A");
  });

  it("answers after a long press", () => {
    showSettled("A");
    pointerDown(ALLOW);
    wait(5_000);
    guard.pointerUp({ isPrimary: true });
    expect(click(ALLOW)).toBe("A");
  });

  it("discards a press when the question is replaced before release", () => {
    showSettled("A");
    pointerDown(ALLOW);
    showPainted("B");
    wait(2_000);
    guard.pointerUp({ isPrimary: true });
    expect(click(ALLOW)).toBeUndefined();
  });

  it("discards a press whose click is delivered late and without a click count", () => {
    showSettled("A");
    pointerDown(ALLOW);
    showPainted("B");
    wait(2_000);
    guard.pointerUp({ isPrimary: true });
    wait(100);
    expect(click(ALLOW, 0)).toBeUndefined();
  });

  it("discards a counted click that lags well behind a stale release", () => {
    showSettled("A");
    pointerDown(ALLOW);
    guard.pointerUp({ isPrimary: true });
    showPainted("B");
    wait(1_500);
    expect(click(ALLOW)).toBeUndefined();
  });

  it("discards a press when the question is withdrawn and the same one returns", () => {
    showSettled("A");
    pointerDown(ALLOW);
    guard.show(undefined);
    showPainted("A");
    wait(2_000);
    guard.pointerUp({ isPrimary: true });
    expect(click(ALLOW)).toBeUndefined();
  });

  it("answers nothing while no question is displayed", () => {
    showSettled("A");
    pointerDown(ALLOW);
    guard.show(undefined);
    guard.pointerUp({ isPrimary: true });
    expect(click(ALLOW)).toBeUndefined();
    wait(2_000);
    expect(assistiveClick(ALLOW)).toBeUndefined();
  });

  it("discards a press that began before the dialog appeared", () => {
    pointerDown(undefined);
    showSettled("A");
    guard.pointerUp({ isPrimary: true });
    expect(click(ALLOW)).toBeUndefined();
  });

  it("discards a press released on another control", () => {
    showSettled("A");
    pointerDown(ALLOW);
    guard.pointerUp({ isPrimary: true });
    expect(click(DENY)).toBeUndefined();
  });

  it("discards a cancelled press", () => {
    showSettled("A");
    pointerDown(ALLOW);
    guard.pointerCancel({ isPrimary: true });
    expect(click(ALLOW)).toBeUndefined();
  });

  it("discards a press interrupted by the window losing focus", () => {
    showSettled("A");
    pointerDown(ALLOW);
    guard.windowBlurred();
    guard.windowFocused();
    guard.pointerUp({ isPrimary: true });
    expect(click(ALLOW)).toBeUndefined();
  });

  it("discards a press still down after the window lost focus and another question settled", () => {
    showSettled("A");
    pointerDown(ALLOW);
    guard.windowBlurred();
    guard.windowFocused();
    showSettled("B");
    wait(2_000);
    guard.pointerUp({ isPrimary: true });
    expect(click(ALLOW, 0)).toBeUndefined();
  });

  it("ignores secondary buttons and additional touches", () => {
    showSettled("A");
    pointerDown(ALLOW, { button: 2 });
    guard.pointerUp({ isPrimary: true });
    expect(click(ALLOW)).toBeUndefined();
    wait(2_000);
    pointerDown(ALLOW);
    pointerDown(DENY, { isPrimary: false });
    guard.pointerUp({ isPrimary: false });
    guard.pointerUp({ isPrimary: true });
    expect(click(ALLOW)).toBe("A");
  });

  it("uses one press for one answer", () => {
    showSettled("A");
    expect(press(ALLOW)).toBe("A");
    expect(click(ALLOW)).toBeUndefined();
    wait(2_000);
    expect(press(ALLOW)).toBe("A");
  });
});

describe("double-click across promotion", () => {
  it.each([[1], [2], [0]])("leaves the next question alone when the engine reports click count %i", (clickCount) => {
    showSettled("A");
    expect(press(ALLOW)).toBe("A");
    showPainted("B");
    wait(200);
    expect(press(ALLOW, clickCount)).toBeUndefined();
  });

  it("leaves the next question alone for every press of a longer burst", () => {
    showSettled("A");
    expect(press(ALLOW)).toBe("A");
    showPainted("B");
    for (let extraPress = 0; extraPress < 4; extraPress += 1) {
      wait(300);
      expect(press(ALLOW)).toBeUndefined();
    }
    wait(SETTLE_MS + 1);
    expect(press(ALLOW)).toBe("B");
  });

  it("honours a slower system double-click interval through the click count", () => {
    showSettled("A");
    expect(press(ALLOW)).toBe("A");
    showPainted("B");
    wait(800);
    expect(press(ALLOW, 2)).toBeUndefined();
  });

  it("ignores the second click when the first one landed outside the dialog", () => {
    pointerDown(undefined);
    guard.pointerUp({ isPrimary: true });
    wait(100);
    showPainted("A");
    wait(200);
    expect(press(ALLOW, 2)).toBeUndefined();
  });

  it("accepts a double-click made entirely on one settled question", () => {
    showSettled("A");
    pointerDown(undefined);
    guard.pointerUp({ isPrimary: true });
    wait(200);
    expect(press(ALLOW, 2)).toBe("A");
  });
});

describe("keyboard gestures", () => {
  it("answers on Enter keydown", () => {
    showSettled("A");
    keyDown("Enter", ALLOW);
    expect(click(ALLOW, 0)).toBe("A");
  });

  it("answers on Space keyup", () => {
    showSettled("A");
    keyDown(" ", ALLOW);
    wait(80);
    keyUp(" ");
    expect(click(ALLOW, 0)).toBe("A");
  });

  it("answers once when Space is held long enough to repeat", () => {
    showSettled("A");
    keyDown(" ", ALLOW);
    for (let repeats = 0; repeats < 20; repeats += 1) {
      wait(100);
      keyDown(" ", ALLOW, { repeat: true });
    }
    keyUp(" ");
    expect(click(ALLOW, 0)).toBe("A");
    expect(click(ALLOW, 0)).toBeUndefined();
  });

  it("discards repeating Space when the question is replaced before release", () => {
    showSettled("A");
    keyDown(" ", ALLOW);
    showPainted("B");
    for (let repeats = 0; repeats < 20; repeats += 1) {
      wait(100);
      keyDown(" ", ALLOW, { repeat: true });
    }
    keyUp(" ");
    expect(click(ALLOW, 0)).toBeUndefined();
  });

  it("ignores Enter pressed elsewhere and still held when focus reaches a control", () => {
    showSettled("A");
    keyDown("Enter", undefined);
    keyDown("Enter", ALLOW, { repeat: true });
    expect(click(ALLOW, 0)).toBeUndefined();
  });

  it("reports whether an activation key is held", () => {
    keyDown("a", undefined);
    expect(guard.holdsActivationKey()).toBe(false);
    keyDown("Enter", undefined);
    expect(guard.holdsActivationKey()).toBe(true);
    keyUp("Enter");
    expect(guard.holdsActivationKey()).toBe(false);
  });

  it("ignores Enter held from one question into the next", () => {
    showSettled("A");
    keyDown("Enter", ALLOW);
    expect(click(ALLOW, 0)).toBe("A");
    showPainted("B");
    for (let repeats = 0; repeats < 50; repeats += 1) {
      wait(30);
      keyDown("Enter", ALLOW, { repeat: true });
      expect(click(ALLOW, 0)).toBeUndefined();
    }
    keyUp("Enter");
    wait(30);
    keyDown("Enter", ALLOW);
    expect(click(ALLOW, 0)).toBe("B");
  });

  it("ignores a held key even when the engine does not flag repeats", () => {
    keyDown("Enter", undefined);
    showSettled("A");
    keyDown("Enter", ALLOW);
    expect(click(ALLOW, 0)).toBeUndefined();
  });

  it("ignores a flagged repeat whose first press was never seen", () => {
    showSettled("A");
    keyDown("Enter", ALLOW, { repeat: true });
    expect(click(ALLOW, 0)).toBeUndefined();
  });

  it("discards Space when the question is replaced before release", () => {
    showSettled("A");
    keyDown(" ", ALLOW);
    showPainted("B");
    wait(2_000);
    keyUp(" ");
    expect(click(ALLOW, 0)).toBeUndefined();
  });

  it("ignores Space held since before the dialog appeared", () => {
    keyDown(" ", undefined);
    showSettled("A");
    keyDown(" ", ALLOW, { repeat: true });
    keyUp(" ");
    expect(click(ALLOW, 0)).toBeUndefined();
  });

  it("ignores Space released on another control", () => {
    showSettled("A");
    keyDown(" ", ALLOW);
    keyUp(" ");
    expect(click(DENY, 0)).toBeUndefined();
  });

  it("ignores typing already under way when the question appears", () => {
    showPainted("A");
    wait(100);
    keyDown("Enter", ALLOW);
    expect(click(ALLOW, 0)).toBeUndefined();
  });

  it("ignores a key that arrives together with window focus", () => {
    showSettled("A");
    guard.windowBlurred();
    wait(5_000);
    guard.windowFocused();
    wait(50);
    keyDown("Enter", ALLOW);
    expect(click(ALLOW, 0)).toBeUndefined();
    keyUp("Enter");
    wait(SETTLE_MS);
    keyDown("Enter", ALLOW);
    expect(click(ALLOW, 0)).toBe("A");
  });

  it("accepts a fresh key after its release was lost to another window", () => {
    keyDown("Enter", undefined);
    guard.windowBlurred();
    guard.windowFocused();
    showSettled("A");
    keyDown("Enter", ALLOW);
    expect(click(ALLOW, 0)).toBe("A");
  });

  it("accepts a fresh key after macOS withheld its release during a Command chord", () => {
    showSettled("A");
    keyDown("Enter", undefined);
    keyUp("Meta", "MetaLeft");
    wait(SETTLE_MS + 1);
    expect(assistiveClick(ALLOW)).toBe("A");
    keyDown("Enter", ALLOW);
    expect(click(ALLOW, 0)).toBe("A");
  });

  it("tracks the numeric keypad separately from the main Enter key", () => {
    keyDown("Enter", undefined);
    showSettled("A");
    keyDown("Enter", ALLOW, { code: "NumpadEnter" });
    expect(click(ALLOW, 0)).toBe("A");
  });

  it("ignores Enter that confirms composed text", () => {
    showSettled("A");
    keyDown("Enter", ALLOW, { isComposing: true });
    expect(click(ALLOW, 0)).toBeUndefined();
  });

  it("leaves a pointer press alone when an unrelated key is used", () => {
    showSettled("A");
    pointerDown(ALLOW);
    keyDown("Escape", ALLOW);
    keyUp("Escape");
    guard.pointerUp({ isPrimary: true });
    expect(click(ALLOW)).toBe("A");
  });
});

describe("assistive technology", () => {
  it("activates a control without any preceding event", () => {
    showSettled("A");
    expect(assistiveClick(ALLOW)).toBe("A");
  });

  it("activates a control whatever click count the engine reports", () => {
    showSettled("A");
    expect(click(ALLOW, 1)).toBe("A");
  });

  it("activates with a counted click once an earlier press is long finished", () => {
    pointerDown(undefined);
    guard.pointerUp({ isPrimary: true });
    showSettled("A");
    wait(5_000);
    expect(click(ALLOW, 1)).toBe("A");
  });

  it("keeps working after earlier pointer and key use has finished", () => {
    showSettled("A");
    press(ALLOW);
    keyDown("Enter", ALLOW);
    keyUp("Enter");
    showPainted("B");
    wait(SETTLE_MS + 1);
    expect(assistiveClick(ALLOW)).toBe("B");
  });

  it("cannot answer a question that has only just appeared", () => {
    showSettled("A");
    expect(assistiveClick(ALLOW)).toBe("A");
    showPainted("B");
    wait(50);
    expect(assistiveClick(ALLOW)).toBeUndefined();
  });
});

describe("painting", () => {
  it("ignores input delivered before the question has been painted", () => {
    guard.show("A");
    wait(5_000);
    expect(press(ALLOW)).toBeUndefined();
    keyDown("Enter", ALLOW);
    expect(click(ALLOW, 0)).toBeUndefined();
    keyUp("Enter");
    wait(2_000);
    expect(assistiveClick(ALLOW)).toBeUndefined();
  });

  it("starts the settling time at the first paint", () => {
    guard.show("A");
    wait(700);
    guard.painted("A");
    expect(press(ALLOW)).toBeUndefined();
    wait(SETTLE_MS + 1);
    expect(press(ALLOW)).toBe("A");
  });

  it("does not count the paint of a question that is no longer displayed", () => {
    guard.show("A");
    guard.show("B");
    guard.painted("A");
    wait(2_000);
    expect(press(ALLOW)).toBeUndefined();
  });
});

describe("a control that replaces another", () => {
  const CANCEL = "cancel";
  const DISMISS = "dismiss";

  it("ignores the rest of the click burst that replaced it", () => {
    showSettled("A");
    expect(press(CANCEL)).toBe("A");
    guard.controlReplacedBy(DISMISS);
    wait(300);
    expect(press(DISMISS, 2)).toBeUndefined();
    wait(300);
    expect(press(DISMISS, 3)).toBeUndefined();
  });

  it("ignores a press that began on the control it replaced", () => {
    showSettled("A");
    pointerDown(CANCEL);
    guard.controlReplacedBy(DISMISS);
    wait(2_000);
    guard.pointerUp({ isPrimary: true });
    expect(click(DISMISS)).toBeUndefined();
  });

  it("ignores a held key and one pressed before it settled", () => {
    showSettled("A");
    keyDown("Enter", CANCEL);
    expect(click(CANCEL, 0)).toBe("A");
    guard.controlReplacedBy(DISMISS);
    wait(2_000);
    keyDown("Enter", DISMISS, { repeat: true });
    expect(click(DISMISS, 0)).toBeUndefined();
    keyUp("Enter");

    guard.controlReplacedBy(DISMISS);
    keyDown("Enter", DISMISS);
    expect(click(DISMISS, 0)).toBeUndefined();
  });

  it("accepts a fresh press, key or assistive click once settled", () => {
    showSettled("A");
    guard.controlReplacedBy(DISMISS);
    expect(assistiveClick(DISMISS)).toBeUndefined();
    wait(SETTLE_MS);
    expect(assistiveClick(DISMISS)).toBe("A");
    expect(press(DISMISS)).toBe("A");
    wait(SETTLE_MS + 1);
    keyDown("Enter", DISMISS);
    expect(click(DISMISS, 0)).toBe("A");
  });

  it("does not hold back the other controls", () => {
    showSettled("A");
    guard.controlReplacedBy(DISMISS);
    expect(press(ALLOW)).toBe("A");
  });
});

describe("show", () => {
  it("keeps a gesture in progress when the same question is shown again", () => {
    showSettled("A");
    pointerDown(ALLOW);
    guard.show("A");
    guard.pointerUp({ isPrimary: true });
    expect(click(ALLOW)).toBe("A");
  });
});

describe("wrapIndex", () => {
  it("steps and wraps in both directions", () => {
    expect(wrapIndex(0, 1, 3)).toBe(1);
    expect(wrapIndex(2, 1, 3)).toBe(0);
    expect(wrapIndex(0, -1, 3)).toBe(2);
  });

  it("enters from outside at the end nearest the direction of travel", () => {
    expect(wrapIndex(-1, 1, 3)).toBe(0);
    expect(wrapIndex(-1, -1, 3)).toBe(2);
  });
});
