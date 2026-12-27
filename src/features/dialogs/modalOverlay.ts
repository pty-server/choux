import type { Attachment } from "svelte/attachments";

interface ModalOverlayOptions {
  readonly opensByItself?: boolean;
}

function trackFocusOwner(overlay: HTMLElement): { returnFocus: () => void } {
  const origin = document.activeElement as HTMLElement | null;
  let dialogHeldFocus = false;
  let keyHeld = false;
  let closed = false;

  function trackFocus({ target }: FocusEvent): void {
    dialogHeldFocus = overlay.contains(target as Node);
  }

  function trackKeyDown(): void {
    keyHeld = true;
  }

  function trackKeyRelease(): void {
    keyHeld = false;
    if (closed) returnFocusNow();
  }

  function returnFocusNow(): void {
    window.removeEventListener("focusin", trackFocus);
    window.removeEventListener("keydown", trackKeyDown, true);
    window.removeEventListener("keyup", trackKeyRelease, true);
    window.removeEventListener("blur", trackKeyRelease);
    const focused = document.activeElement;
    const focusIsLost = focused === document.body || overlay.contains(focused);
    if (dialogHeldFocus && focusIsLost && origin?.isConnected) origin.focus({ preventScroll: true });
  }

  window.addEventListener("focusin", trackFocus);
  window.addEventListener("keydown", trackKeyDown, true);
  window.addEventListener("keyup", trackKeyRelease, true);
  window.addEventListener("blur", trackKeyRelease);
  return {
    returnFocus() {
      closed = true;
      if (!keyHeld) returnFocusNow();
    },
  };
}

export function modalOverlay(cancel: () => void, { opensByItself = false }: ModalOverlayOptions = {}): Attachment<HTMLElement> {
  return (overlay) => {
    const { returnFocus } = trackFocusOwner(overlay);

    function focusDialog(): void {
      overlay.querySelector<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
    }

    function keepFocusOnBackdropPress(event: MouseEvent): void {
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      if (!overlay.matches(":focus-within")) focusDialog();
    }

    function cancelOnEscape(event: KeyboardEvent): void {
      if (event.key === "Escape" && !event.isComposing) cancel();
    }

    function cancelOnUnfocusedEscape(event: KeyboardEvent): void {
      const onlyModal = document.querySelectorAll('[aria-modal="true"]').length === 1;
      if (event.target === document.body && onlyModal && !event.repeat) cancelOnEscape(event);
    }

    overlay.addEventListener("mousedown", keepFocusOnBackdropPress);
    overlay.addEventListener("keydown", cancelOnEscape);
    window.addEventListener("keydown", cancelOnUnfocusedEscape);
    const interruptsTyping = opensByItself && document.activeElement?.matches("input, textarea");
    if (!interruptsTyping) focusDialog();
    return () => {
      overlay.removeEventListener("mousedown", keepFocusOnBackdropPress);
      overlay.removeEventListener("keydown", cancelOnEscape);
      window.removeEventListener("keydown", cancelOnUnfocusedEscape);
      returnFocus();
    };
  };
}
