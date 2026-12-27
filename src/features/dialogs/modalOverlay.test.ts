import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modalOverlay } from "./modalOverlay";

class FakeNode extends EventTarget {
  focused = false;
  focus = vi.fn(() => void (this.focused = true));
}

class FakeOverlay extends FakeNode {
  focusWithin = false;
  constructor(readonly dialog: FakeNode) {
    super();
  }
  querySelector = () => this.dialog;
  matches = () => this.focusWithin;
}

let dialog: FakeNode;
let overlay: FakeOverlay;
let cancel: ReturnType<typeof vi.fn<() => void>>;
let detach: () => void;
let body: FakeNode;
let modalCount: number;
let focusedTag: string;
let page: EventTarget;

function openDialog(options?: Parameters<typeof modalOverlay>[1]): void {
  dialog = new FakeNode();
  overlay = new FakeOverlay(dialog);
  detach = modalOverlay(cancel, options)(overlay as unknown as HTMLElement) as () => void;
}

function pressUnfocused(properties: object): void {
  const event = Object.assign(new Event("keydown"), properties);
  Object.defineProperty(event, "target", { value: body });
  page.dispatchEvent(event);
}

function dispatch(type: string, properties: object = {}): Event {
  const event = Object.assign(new Event(type, { cancelable: true }), properties);
  overlay.dispatchEvent(event);
  return event;
}

function dispatchInside(type: string): Event {
  const event = new Event(type, { cancelable: true });
  Object.defineProperty(event, "target", { value: dialog });
  overlay.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  body = new FakeNode();
  modalCount = 1;
  focusedTag = "button";
  page = new EventTarget();
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", {
    body,
    querySelectorAll: () => ({ length: modalCount }),
    get activeElement() {
      return { matches: (selector: string) => selector.split(", ").includes(focusedTag) };
    },
  });
  cancel = vi.fn<() => void>();
  openDialog();
});

afterEach(() => {
  detach();
  vi.unstubAllGlobals();
});

describe("modalOverlay", () => {
  it("moves focus into the dialog when it opens", () => {
    expect(dialog.focused).toBe(true);
  });

  it.each(["textarea", "input"])("takes focus from a %s only when the user opened the dialog", (tag) => {
    detach();
    focusedTag = tag;
    openDialog();
    expect(dialog.focused).toBe(true);
    detach();
    openDialog({ opensByItself: true });
    expect(dialog.focused).toBe(false);
  });

  it("takes focus when it opens by itself while nothing is being typed", () => {
    detach();
    openDialog({ opensByItself: true });
    expect(dialog.focused).toBe(true);
  });

  it("does nothing on an outside press, release or click", () => {
    for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) dispatch(type);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("keeps focus where it is in the dialog on an outside press", () => {
    dialog.focus.mockClear();
    overlay.focusWithin = true;
    expect(dispatch("mousedown").defaultPrevented).toBe(true);
    expect(dialog.focus).not.toHaveBeenCalled();
  });

  it("brings lost focus back into the dialog on an outside press", () => {
    dialog.focus.mockClear();
    dispatch("mousedown");
    expect(dialog.focus).toHaveBeenCalledOnce();
  });

  it("leaves a press inside the dialog alone", () => {
    expect(dispatchInside("mousedown").defaultPrevented).toBe(false);
  });

  it("cancels on Escape only", () => {
    dispatch("keydown", { key: "Enter" });
    expect(cancel).not.toHaveBeenCalled();
    dispatch("keydown", { key: "Escape" });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("leaves Escape to an open composition", () => {
    dispatch("keydown", { key: "Escape", isComposing: true });
    expect(cancel).not.toHaveBeenCalled();
  });

  it("cancels on Escape after focus was lost", () => {
    pressUnfocused({ key: "Escape" });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("ignores an unfocused Escape that repeats or belongs to several dialogs", () => {
    pressUnfocused({ key: "Escape", repeat: true });
    modalCount = 2;
    pressUnfocused({ key: "Escape" });
    expect(cancel).not.toHaveBeenCalled();
  });

  it("stops listening when the dialog closes", () => {
    detach();
    dispatch("keydown", { key: "Escape" });
    pressUnfocused({ key: "Escape" });
    expect(cancel).not.toHaveBeenCalled();
  });
});
