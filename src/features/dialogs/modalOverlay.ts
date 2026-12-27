import type { Attachment } from "svelte/attachments";

interface ModalOverlayOptions {
  readonly opensByItself?: boolean;
}

export function modalOverlay(cancel: () => void, { opensByItself = false }: ModalOverlayOptions = {}): Attachment<HTMLElement> {
  return (overlay) => {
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
    };
  };
}
