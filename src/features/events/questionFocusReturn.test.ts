import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQuestionFocusReturn, HELD_KEY_SILENCE_MS, TERMINAL_WAIT_MS, UNANSWERED_PAUSE_MS, type QuestionFocusReturn } from "./questionFocusReturn";
import { SETTLE_MS } from "./questionGesture";

interface FakeElement {
  readonly name: string;
  readonly modal?: FakeElement;
  focusable: boolean;
}

interface FakeTerminal {
  readonly input: FakeElement;
  focus(): boolean;
}

let focused: FakeElement | undefined;
let openModals: FakeElement[];
let shownTerminal: FakeTerminal | undefined;
let focusReturn: QuestionFocusReturn<FakeElement>;

function element(name: string, modal?: FakeElement): FakeElement {
  return { name, modal, focusable: true };
}

function tryFocus(target: FakeElement): boolean {
  if (target.focusable) focused = target;
  return target.focusable;
}

function terminal(name: string): FakeTerminal {
  const input = element(name);
  return { input, focus: () => tryFocus(input) };
}

function showQuestion(): void {
  focusReturn.opened();
  focused = undefined;
}

function closeQuestion(): void {
  focusReturn.closed();
}

function answerQuestion(): void {
  focusReturn.answered();
  closeQuestion();
}

function keyDown(key: string, code = key): boolean {
  return focusReturn.keyDown({ key, code });
}

function keyUp(key: string, code = key): void {
  focusReturn.keyUp({ key, code });
}

function wait(ms: number): void {
  vi.advanceTimersByTime(ms);
}

function focusedName(): string | undefined {
  return focused?.name;
}

beforeEach(() => {
  vi.useFakeTimers();
  openModals = [];
  shownTerminal = terminal("terminal A");
  focused = shownTerminal.input;
  focusReturn = createQuestionFocusReturn<FakeElement>({
    focused: () => focused,
    focus: tryFocus,
    modalFor: (target) => target?.modal ?? openModals.at(-1),
    contains: (container, target) => target === container || target.modal === container,
    terminal: () => shownTerminal,
  });
});

afterEach(() => {
  focusReturn.dispose();
  vi.useRealTimers();
});

describe("where focus returns", () => {
  it("goes back to the terminal once the last question closes", () => {
    showQuestion();
    wait(2_000);
    expect(focusedName()).toBeUndefined();
    answerQuestion();
    wait(0);
    expect(focusedName()).toBe("terminal A");
  });

  it("goes back to another element that was focused before", () => {
    focused = element("filter");
    showQuestion();
    answerQuestion();
    wait(0);
    expect(focusedName()).toBe("filter");
  });

  it("stays put while a queued question is shown", () => {
    showQuestion();
    focusReturn.opened();
    wait(2_000);
    expect(focusedName()).toBeUndefined();
  });

  it("prefers the element that last took focus while the question was shown", () => {
    showQuestion();
    focusReturn.displaced(element("find field"));
    answerQuestion();
    wait(0);
    expect(focusedName()).toBe("find field");
  });

  it("goes to the shown terminal when the element cannot be focused any more", () => {
    const button = element("button");
    focused = button;
    showQuestion();
    button.focusable = false;
    answerQuestion();
    wait(0);
    expect(focusedName()).toBe("terminal A");
  });

  it("goes to the shown terminal when nothing was focused before", () => {
    focused = undefined;
    showQuestion();
    answerQuestion();
    wait(0);
    expect(focusedName()).toBe("terminal A");
  });

  it("goes to the shown terminal when the session changed", () => {
    focused = element("session row");
    showQuestion();
    shownTerminal = terminal("terminal B");
    answerQuestion();
    wait(0);
    expect(focusedName()).toBe("terminal B");
  });

  it("waits for a terminal that is still opening", () => {
    showQuestion();
    shownTerminal = terminal("terminal B");
    shownTerminal.input.focusable = false;
    answerQuestion();
    wait(200);
    expect(focusedName()).toBeUndefined();
    shownTerminal.input.focusable = true;
    wait(100);
    expect(focusedName()).toBe("terminal B");
  });

  it("falls back to the element when no terminal appears", () => {
    focused = element("session row");
    showQuestion();
    shownTerminal = undefined;
    answerQuestion();
    wait(TERMINAL_WAIT_MS + 100);
    expect(focusedName()).toBe("session row");
  });

  it("leaves focus the user moved on purpose", () => {
    showQuestion();
    closeQuestion();
    focused = element("palette");
    wait(2_000);
    expect(focusedName()).toBe("palette");
    focused = undefined;
    wait(2_000);
    expect(focusedName()).toBeUndefined();
  });

  it("goes to a dialog opened meanwhile instead of what is behind it", () => {
    showQuestion();
    openModals.push(element("new session dialog"));
    answerQuestion();
    wait(0);
    expect(focusedName()).toBe("new session dialog");
  });

  it("goes back into the dialog that was open before, whatever session is shown", () => {
    const dialog = element("rename dialog");
    openModals.push(dialog);
    focused = element("name field", dialog);
    showQuestion();
    shownTerminal = terminal("terminal B");
    answerQuestion();
    wait(0);
    expect(focusedName()).toBe("name field");
  });

  it("remembers the place across a question that arrives before focus returned", () => {
    showQuestion();
    keyDown("Enter");
    closeQuestion();
    focusReturn.opened();
    keyUp("Enter");
    wait(2_000);
    expect(focusedName()).toBeUndefined();
    answerQuestion();
    wait(0);
    expect(focusedName()).toBe("terminal A");
  });

  it("pauses first when the question closes without an answer", () => {
    showQuestion();
    wait(5_000);
    closeQuestion();
    wait(UNANSWERED_PAUSE_MS - 1);
    expect(focusedName()).toBeUndefined();
    wait(1);
    expect(focusedName()).toBe("terminal A");
  });

  it("pauses when the answer failed and the question then expired", () => {
    showQuestion();
    focusReturn.answered();
    focusReturn.answerAwaited();
    closeQuestion();
    wait(UNANSWERED_PAUSE_MS - 1);
    expect(focusedName()).toBeUndefined();
  });

  it("does nothing before any question was shown or after disposal", () => {
    focused = undefined;
    closeQuestion();
    wait(2_000);
    expect(focusedName()).toBeUndefined();
    showQuestion();
    closeQuestion();
    focusReturn.dispose();
    wait(2_000);
    expect(focusedName()).toBeUndefined();
  });
});

describe("keys held when the last question closes", () => {
  it.each([["Enter", "Enter"], [" ", "Space"], ["Escape", "Escape"], ["a", "KeyA"], ["Tab", "Tab"]])("keeps a held %j away until it is released", (key, code) => {
    showQuestion();
    expect(keyDown(key, code)).toBe(false);
    focusReturn.answered();
    closeQuestion();
    for (let repeats = 0; repeats < 50; repeats += 1) {
      wait(40);
      expect(keyDown(key, code)).toBe(true);
    }
    expect(focusedName()).toBeUndefined();
    keyUp(key, code);
    wait(0);
    expect(focusedName()).toBe("terminal A");
  });

  it("holds back a key that was already down before the question appeared", () => {
    keyDown("Enter");
    showQuestion();
    closeQuestion();
    expect(keyDown("Enter")).toBe(true);
    wait(2_000);
    expect(focusedName()).toBeUndefined();
  });

  it("swallows the held key even after the user focused something else", () => {
    showQuestion();
    keyDown("Enter");
    closeQuestion();
    focused = element("clicked terminal");
    expect(keyDown("Enter")).toBe(true);
    keyUp("Enter");
    wait(SETTLE_MS + 1);
    expect(keyDown("Enter")).toBe(false);
  });

  it("does not wait for modifier or lock keys", () => {
    showQuestion();
    for (const key of ["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "NumLock"]) keyDown(key);
    answerQuestion();
    wait(0);
    expect(focusedName()).toBe("terminal A");
  });

  it("treats keys as released together with the Meta key", () => {
    showQuestion();
    keyDown("c", "KeyC");
    answerQuestion();
    keyUp("Meta", "MetaLeft");
    wait(0);
    expect(focusedName()).toBe("terminal A");
  });

  it("matches a release without a key code whose letter case changed", () => {
    showQuestion();
    keyDown("A", "");
    answerQuestion();
    keyUp("a", "");
    wait(0);
    expect(focusedName()).toBe("terminal A");
  });

  it("recovers from a release that was never reported", () => {
    showQuestion();
    keyDown("Enter");
    answerQuestion();
    keyDown("x", "KeyX");
    keyUp("x", "KeyX");
    wait(SETTLE_MS);
    expect(focusedName()).toBe("terminal A");
  });
});

describe("keys pressed again right after an answer", () => {
  function answerWithEnter(): void {
    showQuestion();
    keyDown("Enter");
    focusReturn.answered();
    keyUp("Enter");
    closeQuestion();
    wait(0);
  }

  it("returns focus at once and lets other keys through", () => {
    answerWithEnter();
    expect(focusedName()).toBe("terminal A");
    expect(keyDown("l", "KeyL")).toBe(false);
  });

  it("swallows a double tap, however long it is held", () => {
    answerWithEnter();
    wait(150);
    expect(keyDown("Enter")).toBe(true);
    wait(2_000);
    expect(keyDown("Enter")).toBe(true);
    keyUp("Enter");
    wait(SETTLE_MS + 1);
    expect(keyDown("Enter")).toBe(false);
  });

  it("swallows every tap of a burst", () => {
    answerWithEnter();
    for (let taps = 0; taps < 5; taps += 1) {
      wait(300);
      expect(keyDown("Enter")).toBe(true);
      keyUp("Enter");
    }
  });

  it("lets the key through again after its release was lost to another window", () => {
    answerWithEnter();
    expect(keyDown("Enter")).toBe(true);
    wait(5_000);
    focusReturn.windowFocused();
    wait(HELD_KEY_SILENCE_MS);
    expect(keyDown("l", "KeyL")).toBe(false);
    keyUp("l", "KeyL");
    expect(keyDown("Enter")).toBe(false);
  });

  it("swallows a key held through a window switch even if another key is typed", () => {
    answerWithEnter();
    expect(keyDown("Enter")).toBe(true);
    focusReturn.windowFocused();
    expect(keyDown("l", "KeyL")).toBe(false);
    wait(100);
    expect(keyDown("Enter")).toBe(true);
    wait(HELD_KEY_SILENCE_MS * 2);
    expect(keyDown("Enter")).toBe(true);
  });

  it("swallows a double tap of a key that was down before the question appeared", () => {
    keyDown("Enter");
    showQuestion();
    keyDown("Enter");
    focusReturn.answered();
    keyUp("Enter");
    closeQuestion();
    wait(100);
    expect(keyDown("Enter")).toBe(true);
  });

  it("lets the key end a short reply typed in between", () => {
    answerWithEnter();
    keyDown("y", "KeyY");
    keyUp("y", "KeyY");
    expect(keyDown("Enter")).toBe(false);
  });

  it("lets a key typed twice in the terminal through", () => {
    answerWithEnter();
    expect(keyDown("l", "KeyL")).toBe(false);
    keyUp("l", "KeyL");
    expect(keyDown("l", "KeyL")).toBe(false);
  });
});

describe("typing that the closing question interrupts", () => {
  it("keeps an Enter that arrives just after the question expired out of the terminal", () => {
    showQuestion();
    wait(5_000);
    closeQuestion();
    wait(UNANSWERED_PAUSE_MS - 100);
    keyDown("Enter");
    expect(focusedName()).toBeUndefined();
    wait(50);
    keyUp("Enter");
    wait(SETTLE_MS - 1);
    expect(focusedName()).toBeUndefined();
    wait(1);
    expect(focusedName()).toBe("terminal A");
  });

  function type(text: string): void {
    for (const key of text) {
      keyDown(key);
      wait(60);
      keyUp(key);
      wait(60);
    }
  }

  it("swallows a key meant for a question that has just expired", () => {
    showQuestion();
    wait(5_000);
    closeQuestion();
    wait(300);
    expect(keyDown("Escape")).toBe(true);
    keyUp("Escape");
    wait(UNANSWERED_PAUSE_MS);
    expect(focusedName()).toBe("terminal A");
    expect(keyDown("Escape")).toBe(false);
  });

  it("lets keys through right after an expiry once the user focused something", () => {
    showQuestion();
    closeQuestion();
    focused = element("clicked terminal");
    expect(keyDown("l", "KeyL")).toBe(false);
  });

  it("keeps the rest of a note out of the terminal when the question expires", () => {
    showQuestion();
    type("no");
    closeQuestion();
    type("t now please");
    expect(focusedName()).toBeUndefined();
    wait(SETTLE_MS);
    expect(focusedName()).toBe("terminal A");
  });

  it("does not wait after a note followed by an answer", () => {
    showQuestion();
    type("ok");
    focusReturn.answered();
    closeQuestion();
    wait(0);
    expect(focusedName()).toBe("terminal A");
  });

  it("keeps keys typed ahead of the closing question out of the terminal", () => {
    showQuestion();
    keyDown("Enter");
    focusReturn.answered();
    keyUp("Enter");
    type("rm");
    closeQuestion();
    type(" x");
    expect(focusedName()).toBeUndefined();
  });
});

describe("a window without focus", () => {
  it("returns focus while the window is in the background", () => {
    showQuestion();
    closeQuestion();
    wait(UNANSWERED_PAUSE_MS);
    expect(focusedName()).toBe("terminal A");
    focusReturn.windowFocused();
    expect(keyDown("l", "KeyL")).toBe(false);
  });

  it("keeps waiting while a key held through a focus change still repeats", () => {
    showQuestion();
    keyDown("Enter");
    closeQuestion();
    wait(5_000);
    focusReturn.windowFocused();
    wait(HELD_KEY_SILENCE_MS - 1);
    expect(keyDown("Enter")).toBe(true);
    wait(HELD_KEY_SILENCE_MS * 2);
    expect(focusedName()).toBeUndefined();
    keyUp("Enter");
    wait(SETTLE_MS);
    expect(focusedName()).toBe("terminal A");
  });

  it("returns focus once a key released elsewhere stays silent", () => {
    showQuestion();
    keyDown("Enter");
    answerQuestion();
    focusReturn.windowFocused();
    wait(HELD_KEY_SILENCE_MS);
    expect(focusedName()).toBe("terminal A");
    expect(keyDown("Enter")).toBe(false);
  });
});
