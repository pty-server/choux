<script lang="ts">
  import type { Terminal } from "@xterm/xterm";
  import type { FindBarSide } from "./findBarModel";
  import { linkHintPlacement, wrappedRows, type Band, type RowSpan } from "./linkHintPlacement";
  import type { HoveredLink } from "./terminalLinks";

  interface Props {
    terminal: Terminal;
    link: HoveredLink;
    findBarAt: FindBarSide | undefined;
    onDisplay: (displayed: boolean) => void;
  }

  let { terminal, link, findBarAt, onDisplay }: Props = $props();

  const gapPx = 8;
  const roundingPx = 1;

  let hint: HTMLDivElement;
  let top = $state<number | undefined>(undefined);

  function bandOf(element: Element, pane: DOMRect): Band {
    const { top, bottom } = element.getBoundingClientRect();
    return { top: top - pane.top, bottom: bottom - pane.top };
  }

  function overlapsSideways(first: Element, second: Element): boolean {
    const a = first.getBoundingClientRect();
    const b = second.getBoundingClientRect();
    return a.left < b.right && b.left < a.right;
  }

  function visiblePart(element: Element): Band {
    let { top, bottom } = element.getBoundingClientRect();
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (getComputedStyle(ancestor).overflowY === "visible") continue;
      const clip = ancestor.getBoundingClientRect();
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
    }
    const viewport = window.visualViewport;
    if (!viewport) return { top, bottom };
    return {
      top: Math.max(top, viewport.offsetTop),
      bottom: Math.min(bottom, viewport.offsetTop + viewport.height),
    };
  }

  function isPannedOutOfView(element: Element): boolean {
    const viewport = window.visualViewport;
    if (!viewport) return false;
    const { left, right } = element.getBoundingClientRect();
    return left < viewport.offsetLeft - roundingPx || right > viewport.offsetLeft + viewport.width + roundingPx;
  }

  function findBarElement(): Element | null | undefined {
    return hint.parentElement?.querySelector("[data-find-bar]");
  }

  function gridElement(): Element | null | undefined {
    return terminal.element?.querySelector(".xterm-screen");
  }

  function placeFor(hovered: HoveredLink): number | undefined {
    const pane = hint.parentElement;
    const screen = gridElement();
    if (!pane || !screen || isPannedOutOfView(hint)) return undefined;

    const paneRect = pane.getBoundingClientRect();
    const visible = visiblePart(pane);
    const grid = bandOf(screen, paneRect);
    const rowHeight = (grid.bottom - grid.top) / terminal.rows;
    const buffer = terminal.buffer.active;
    const topRow = buffer.viewportY;
    const rowsBand = ({ first, last }: RowSpan): Band => ({
      top: grid.top + (first - topRow) * rowHeight,
      bottom: grid.top + (last - topRow + 1) * rowHeight,
    });

    const linkRow = hovered.range.start.y - 1;
    const viewport = { first: topRow, last: topRow + terminal.rows - 1 };
    const paragraph = wrappedRows(linkRow, viewport, (row) => buffer.getLine(row)?.isWrapped ?? false);
    const findBar = findBarElement();
    return linkHintPlacement({
      pane: { top: visible.top - paneRect.top, bottom: visible.bottom - paneRect.top },
      hintHeight: hint.getBoundingClientRect().height,
      gap: gapPx,
      link: rowsBand({ first: linkRow, last: linkRow }),
      paragraph: rowsBand(paragraph),
      findBar: findBar && overlapsSideways(hint, findBar) ? bandOf(findBar, paneRect) : undefined,
    });
  }

  $effect(() => {
    void findBarAt;
    const update = () => {
      const place = placeFor(link);
      top = place;
      onDisplay(place !== undefined);
    };
    update();
    const resized = new ResizeObserver(update);
    for (const element of [findBarElement(), gridElement()]) if (element) resized.observe(element);
    for (let element: Element | null = hint; element; element = element.parentElement) resized.observe(element);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    return () => {
      onDisplay(false);
      resized.disconnect();
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
    };
  });
</script>

<div
  class="link-hint"
  role="tooltip"
  bind:this={hint}
  style:visibility={top === undefined ? "hidden" : "visible"}
  style:top={`${top ?? 0}px`}
>
  <p class="address"><span>{link.destination.scheme}</span><strong>{link.destination.host}</strong><span>{link.destination.rest}</span></p>
  {#if link.destination.hasCredentials}<p class="warning">This link also carries a user name or password.</p>{/if}
</div>

<style>
  .link-hint {
    position: absolute;
    left: var(--sp-2);
    z-index: 30;
    box-sizing: border-box;
    max-width: min(40rem, calc(100% - 2 * var(--sp-2)));
    padding: var(--sp-1) var(--sp-2);
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg-elevated);
    color: var(--fg-dim);
    font-size: 0.75rem;
    line-height: 1.35;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.24);
    pointer-events: none;
  }

  .address {
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }

  strong {
    color: var(--fg);
  }

  .warning {
    color: var(--status-warn);
  }
</style>
