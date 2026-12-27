import type { FocusableTerminal } from "../../registry/types";
import { SETTLE_MS } from "./questionGesture";

export const HELD_KEY_SILENCE_MS = 1_000;
export const UNANSWERED_PAUSE_MS = 1_500;
export const TERMINAL_WAIT_MS = 1_000;
const RETRY_MS = 50;
const KEYS_THAT_DO_NOT_REPEAT: ReadonlySet<string> = new Set([
  "Shift", "Control", "Alt", "AltGraph", "Meta", "Fn", "CapsLock", "NumLock", "ScrollLock",
]);

export interface FocusSurface<E> {
  focused(): E | undefined;
  focus(element: E): boolean;
  modalFor(element: E | undefined): E | undefined;
  contains(container: E, element: E): boolean;
  terminal(): FocusableTerminal | undefined;
}

interface KeyIdentity {
  readonly key: string;
  readonly code: string;
}

interface Origin<E> {
  readonly element: E | undefined;
  readonly terminal: FocusableTerminal | undefined;
}

interface HeldKey {
  readonly source: string;
  pressedOnQuestion: boolean;
  answersQuestion: boolean;
  silentSince: number;
}

export interface QuestionFocusReturn<E> {
  opened(): void;
  answerAwaited(): void;
  displaced(element: E): void;
  answered(): void;
  closed(): void;
  keyDown(press: KeyIdentity): boolean;
  keyUp(release: KeyIdentity): void;
  windowFocused(): void;
  dispose(): void;
}

export function createQuestionFocusReturn<E>(surface: FocusSurface<E>): QuestionFocusReturn<E> {
  let origin: Origin<E> | undefined;
  let questionShown = false;
  let answeredHere = false;
  let heldKey: HeldKey | undefined;
  let swallowedKey: HeldKey | undefined;
  let lastTapOnQuestion: { readonly source: string; readonly at: number } | undefined;
  let typedAt = -Infinity;
  let pausedUntil = -Infinity;
  let terminalAwaitedUntil: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const now = (): number => performance.now();
  const sourceOf = ({ key, code }: KeyIdentity): string => code || key.toLowerCase();

  function remember(element: E | undefined): void {
    origin = { element, terminal: surface.terminal() };
  }

  function keyboardBusyFor(): number {
    const quietAt = heldKey === undefined ? typedAt + SETTLE_MS : heldKey.silentSince + HELD_KEY_SILENCE_MS;
    return Math.max(0, quietAt - now(), pausedUntil - now());
  }

  function fellSilent(key: HeldKey | undefined): boolean {
    return key !== undefined && now() - key.silentSince >= HELD_KEY_SILENCE_MS;
  }

  function forgetSilentKeys(): void {
    if (fellSilent(heldKey)) heldKey = undefined;
    if (fellSilent(swallowedKey)) swallowedKey = undefined;
  }

  function moveFocusBack({ element, terminal }: Origin<E>): boolean {
    const modal = surface.modalFor(element);
    const shownTerminal = surface.terminal();
    const stillInPlace = modal === undefined
      ? terminal === shownTerminal
      : element !== undefined && surface.contains(modal, element);
    if (element !== undefined && stillInPlace && surface.focus(element)) return true;
    return modal === undefined ? shownTerminal?.focus() ?? false : surface.focus(modal);
  }

  function schedule(delay = keyboardBusyFor()): void {
    clearTimeout(timer);
    if (origin === undefined || questionShown || delay === Infinity) return;
    timer = setTimeout(returnFocus, delay);
  }

  function returnFocus(): void {
    if (origin === undefined) return;
    forgetSilentKeys();
    if (keyboardBusyFor() > 0) {
      schedule();
      return;
    }
    if (surface.focused() !== undefined || moveFocusBack(origin)) {
      origin = undefined;
      return;
    }
    terminalAwaitedUntil ??= now() + TERMINAL_WAIT_MS;
    if (now() < terminalAwaitedUntil) {
      schedule(RETRY_MS);
      return;
    }
    if (origin.element !== undefined) surface.focus(origin.element);
    origin = undefined;
  }

  return {
    opened() {
      if (questionShown) return;
      questionShown = true;
      terminalAwaitedUntil = undefined;
      clearTimeout(timer);
      const element = surface.focused();
      if (element !== undefined || origin === undefined) remember(element);
    },

    answerAwaited() {
      answeredHere = false;
    },

    displaced: remember,

    answered() {
      answeredHere = true;
      typedAt = -Infinity;
      if (heldKey) heldKey.answersQuestion = true;
    },

    closed() {
      if (!questionShown) return;
      questionShown = false;
      swallowedKey = heldKey;
      pausedUntil = answeredHere ? -Infinity : now() + UNANSWERED_PAUSE_MS;
      schedule();
    },

    keyDown(press) {
      if (KEYS_THAT_DO_NOT_REPEAT.has(press.key)) return false;
      const source = sourceOf(press);
      forgetSilentKeys();
      if (heldKey?.source !== source) {
        heldKey = swallowedKey?.source === source
          ? swallowedKey
          : { source, pressedOnQuestion: false, answersQuestion: false, silentSince: Infinity };
      }
      heldKey.silentSince = Infinity;
      if (lastTapOnQuestion?.source !== source) lastTapOnQuestion = undefined;
      const tappedAgain = lastTapOnQuestion !== undefined && now() - lastTapOnQuestion.at < SETTLE_MS;
      const meantForClosedQuestion = now() < pausedUntil && surface.focused() === undefined;
      if (!questionShown && (tappedAgain || meantForClosedQuestion)) swallowedKey = heldKey;
      const swallowed = !questionShown && swallowedKey === heldKey;
      heldKey.pressedOnQuestion ||= questionShown || swallowed;
      return swallowed;
    },

    keyUp(release) {
      const source = sourceOf(release);
      if (release.key === "Meta") {
        heldKey = undefined;
        swallowedKey = undefined;
      } else {
        if (swallowedKey?.source === source) swallowedKey = undefined;
        if (heldKey?.source !== source) return;
        if (!heldKey.answersQuestion) typedAt = now();
        if (heldKey.pressedOnQuestion) lastTapOnQuestion = { source, at: now() };
        heldKey = undefined;
      }
      schedule();
    },

    windowFocused() {
      for (const key of [heldKey, swallowedKey]) {
        if (key) key.silentSince = now();
      }
      schedule();
    },

    dispose() {
      clearTimeout(timer);
      origin = undefined;
    },
  };
}

export function documentFocusSurface(terminal: FocusSurface<HTMLElement>["terminal"]): FocusSurface<HTMLElement> {
  const modalSelector = '[aria-modal="true"]';
  return {
    terminal,
    focused() {
      const { activeElement, body } = document;
      return activeElement instanceof HTMLElement && activeElement !== body ? activeElement : undefined;
    },
    focus(element) {
      element.focus({ preventScroll: true });
      return document.activeElement === element;
    },
    modalFor(element) {
      const around = element?.isConnected ? element.closest<HTMLElement>(modalSelector) : undefined;
      return around ?? Array.from(document.querySelectorAll<HTMLElement>(modalSelector)).at(-1);
    },
    contains: (container, element) => container.contains(element),
  };
}
