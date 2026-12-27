import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modalOverlay } from "./modalOverlay";

class FakeNode extends EventTarget {
  isConnected = true;
  constructor(readonly tag = "div") {
    super();
  }
  get focused(): boolean {
    return activeElement === this;
  }
  focus = vi.fn(() => moveFocusTo(this));
  matches(selector: string): boolean {
    return selector.split(", ").includes(this.tag);
  }
}

class FakeOverlay extends FakeNode {
  focusWithin = false;
  constructor(readonly dialog: FakeNode) {
    super();
  }
  querySelector = () => this.dialog;
  contains = (node: unknown) => node === this.dialog;
  override matches(): boolean {
    return this.focusWithin;
  }
}

let dialog: FakeNode;
let overlay: FakeOverlay;
let cancel: ReturnType<typeof vi.fn<() => void>>;
let detach: () => void;
let body: FakeNode;
let modalCount: number;
let origin: FakeNode;
let activeElement: FakeNode;
let page: EventTarget;

function openDialog(options?: Parameters<typeof modalOverlay>[1]): void {
  dialog = new FakeNode();
  overlay = new FakeOverlay(dialog);
  detach = modalOverlay(cancel, options)(overlay as unknown as HTMLElement) as () => void;
}

function moveFocusTo(node: FakeNode): void {
  activeElement = node;
  dispatchOnPage("focusin", node);
}

function dispatchOnPage(type: string, target: FakeNode, properties: object = {}): void {
  const event = Object.assign(new Event(type), properties);
  Object.defineProperty(event, "target", { value: target });
  page.dispatchEvent(event);
}

function pressUnfocused(properties: object): void {
  dispatchOnPage("keydown", body, properties);
}

function closeDialog(): void {
  if (dialog.focused) activeElement = body;
  detach();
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
  origin = new FakeNode("button");
  activeElement = origin;
  page = new EventTarget();
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", {
    body,
    querySelectorAll: () => ({ length: modalCount }),
    get activeElement() {
      return activeElement;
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
    origin = new FakeNode(tag);
    origin.focus();
    openDialog();
    expect(dialog.focused).toBe(true);
    detach();
    origin.focus();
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

  it("returns focus to where it was when the dialog closes", () => {
    closeDialog();
    expect(origin.focused).toBe(true);
  });

  it("returns focus only after the key that closed the dialog is released", () => {
    pressUnfocused({ key: "Escape" });
    closeDialog();
    pressUnfocused({ key: "Escape", repeat: true });
    expect(body.focused).toBe(true);
    dispatchOnPage("keyup", body, { key: "Escape" });
    expect(origin.focused).toBe(true);
  });

  it("does not wait for a key whose release went to another window", () => {
    pressUnfocused({ key: "Alt" });
    dispatchOnPage("blur", body);
    closeDialog();
    expect(origin.focused).toBe(true);
  });

  it("returns focus after the user moved into a dialog that opened by itself", () => {
    detach();
    origin = new FakeNode("textarea");
    origin.focus();
    openDialog({ opensByItself: true });
    dialog.focus();
    closeDialog();
    expect(origin.focused).toBe(true);
  });

  it("leaves focus alone when something else took it", () => {
    const question = new FakeNode();
    question.focus();
    closeDialog();
    expect(question.focused).toBe(true);
  });

  it("leaves lost focus alone when the dialog did not hold it last", () => {
    new FakeNode().focus();
    activeElement = body;
    closeDialog();
    expect(body.focused).toBe(true);
  });

  it("does not focus an element that is gone", () => {
    origin.isConnected = false;
    closeDialog();
    expect(origin.focus).not.toHaveBeenCalled();
  });
});
