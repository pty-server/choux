export const SETTLE_MS = 500;
const LATE_CLICK_MS = 2_000;

const POINTER = "pointer";
const ACTIVATION_KEYS: ReadonlySet<string> = new Set(["Enter", " "]);

interface PointerPress {
  readonly control: string | undefined;
  readonly button: number;
  readonly isPrimary: boolean;
}

interface KeyRelease {
  readonly key: string;
  readonly code: string;
}

interface KeyPress extends KeyRelease {
  readonly control: string | undefined;
  readonly repeat: boolean;
  readonly isComposing: boolean;
}

interface ControlClick {
  readonly control: string;
  readonly clickCount: number;
}

interface Gesture {
  readonly source: string;
  readonly control: string | undefined;
  usable: boolean;
  releasedAt?: number;
}

export interface QuestionGestureGuard {
  show(questionId: string | undefined): void;
  painted(questionId: string): void;
  controlReplacedBy(control: string): void;
  windowFocused(): void;
  windowBlurred(): void;
  pointerDown(press: PointerPress): void;
  pointerUp(pointer: { readonly isPrimary: boolean }): void;
  pointerCancel(pointer: { readonly isPrimary: boolean }): void;
  keyDown(press: KeyPress): void;
  keyUp(release: KeyRelease): void;
  holdsActivationKey(): boolean;
  activate(click: ControlClick): string | undefined;
}

export function createQuestionGestureGuard(now: () => number): QuestionGestureGuard {
  const heldKeys = new Set<string>();
  let shownId: string | undefined;
  let paintedAt: number | undefined;
  let focusedAt = -Infinity;
  let gesture: Gesture | undefined;
  let lastPressAt = -Infinity;
  let burstBeganAt = -Infinity;
  let burstBeganOnSettledQuestion = false;
  let pressesOnQuestion = 0;
  let replacement: { readonly control: string; readonly at: number } | undefined;

  const elapsedSince = (time: number): number => now() - time;
  const questionSettled = (): boolean => paintedAt !== undefined && elapsedSince(paintedAt) >= SETTLE_MS;

  function settledControl(control: string | undefined, pressedAt: number): boolean {
    return replacement === undefined || replacement.control !== control || pressedAt - replacement.at >= SETTLE_MS;
  }

  function release(source: string): void {
    if (gesture?.source === source) gesture.releasedAt = now();
  }

  function discardGesture(): void {
    if (gesture) gesture.usable = false;
  }

  function releaseEveryKey(): void {
    for (const key of heldKeys) release(key);
    heldKeys.clear();
  }

  function producedByGesture(candidate: Gesture, clickCount: number): boolean {
    if (candidate.releasedAt === undefined) return true;
    const sinceRelease = elapsedSince(candidate.releasedAt);
    return sinceRelease <= SETTLE_MS || (!candidate.usable && clickCount > 0 && sinceRelease <= LATE_CLICK_MS);
  }

  return {
    show(questionId) {
      if (questionId === shownId) return;
      shownId = questionId;
      paintedAt = undefined;
      burstBeganOnSettledQuestion = false;
      pressesOnQuestion = 0;
      replacement = undefined;
      discardGesture();
    },

    painted(questionId) {
      if (questionId === shownId) paintedAt ??= now();
    },

    controlReplacedBy(control) {
      replacement = { control, at: now() };
    },

    windowFocused() {
      focusedAt = now();
    },

    windowBlurred() {
      discardGesture();
      release(POINTER);
      releaseEveryKey();
    },

    pointerDown({ control, button, isPrimary }) {
      if (!isPrimary) return;
      if (elapsedSince(lastPressAt) > SETTLE_MS) {
        burstBeganAt = now();
        burstBeganOnSettledQuestion = questionSettled();
      }
      lastPressAt = now();
      pressesOnQuestion += 1;
      const usable = button === 0 && burstBeganOnSettledQuestion && settledControl(control, burstBeganAt);
      gesture = { source: POINTER, control, usable };
    },

    pointerUp({ isPrimary }) {
      if (isPrimary) release(POINTER);
    },

    pointerCancel({ isPrimary }) {
      if (!isPrimary || gesture?.source !== POINTER) return;
      discardGesture();
      release(POINTER);
    },

    keyDown({ key, code, control, repeat, isComposing }) {
      if (!ACTIVATION_KEYS.has(key)) return;
      const source = code || key;
      const alreadyHeld = repeat || heldKeys.has(source);
      heldKeys.add(source);
      const continuesGesture = alreadyHeld && gesture?.source === source && gesture.releasedAt === undefined;
      if (continuesGesture) return;
      const windowSettled = elapsedSince(focusedAt) >= SETTLE_MS;
      const usable = !alreadyHeld && !isComposing && windowSettled && questionSettled() && settledControl(control, now());
      gesture = { source, control, usable };
    },

    keyUp({ key, code }) {
      if (key === "Meta") {
        releaseEveryKey();
        return;
      }
      const source = code || key;
      heldKeys.delete(source);
      release(source);
    },

    holdsActivationKey() {
      return heldKeys.size > 0;
    },

    activate({ control, clickCount }) {
      if (gesture === undefined || !producedByGesture(gesture, clickCount)) {
        return questionSettled() && settledControl(control, now()) ? shownId : undefined;
      }
      const accepted = gesture.usable && gesture.control === control && clickCount <= pressesOnQuestion;
      gesture.usable = false;
      return accepted ? shownId : undefined;
    },
  };
}

export function wrapIndex(current: number, step: 1 | -1, count: number): number {
  if (current === -1) return step === 1 ? 0 : count - 1;
  return (current + step + count) % count;
}
