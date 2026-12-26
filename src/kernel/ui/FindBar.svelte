<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import type { Terminal } from "@xterm/xterm";
  import type { TerminalTheme } from "../../registry/terminalTheme";
  import { matchAnnouncement, matchSummary, searchScope, uncoveredSide, type FindBarSide } from "./findBarModel";
  import { TerminalFind, matchLimit, type FindDirection } from "./terminalFind";
  import { terminalFindColors } from "./terminalFindColors";

  interface Props {
    terminal: Terminal;
    theme: TerminalTheme;
    side?: FindBarSide;
    onClose: (heldKey: string | undefined) => void;
  }

  let { terminal, theme, side = $bindable("top"), onClose }: Props = $props();

  const edgeGapPx = 8;
  const imeProcessingKeyCode = 229;

  let bar: HTMLDivElement;
  let queryInput: HTMLInputElement;
  let query = $state("");
  let caseSensitive = $state(false);
  let announcement = $state("");
  let heldKey: string | undefined;

  const searchedTerminal = untrack(() => terminal);
  const find = new TerminalFind({
    terminal: searchedTerminal,
    colors: untrack(() => terminalFindColors(theme)),
    onChange: (state, cause) => {
      matches = state;
      if (cause === "user") announcement = query.length === 0 ? "" : matchAnnouncement(state);
    },
  });
  let matches = $state.raw(find.state);
  const hasMatches = $derived(matches.count > 0);

  onMount(focusQuery);
  onDestroy(() => find.dispose());

  $effect(() => find.setColors(terminalFindColors(theme)));

  export function focusQuery(): void {
    queryInput.focus({ preventScroll: true });
    queryInput.select();
  }

  async function moveOffActiveMatch(): Promise<void> {
    await tick();
    if (!bar?.parentElement) return;
    const rowHeight = bar.parentElement.clientHeight / searchedTerminal.rows;
    side = uncoveredSide(side, {
      matchRow: find.activeViewportRow(),
      rows: searchedTerminal.rows,
      coveredRows: Math.ceil((bar.offsetHeight + edgeGapPx) / rowHeight),
    });
  }

  function search(): void {
    find.search(query, caseSensitive);
    void moveOffActiveMatch();
  }

  function navigate(direction: FindDirection): void {
    find.navigate(direction);
    void moveOffActiveMatch();
  }

  function navigateFromButton(event: MouseEvent, direction: FindDirection): void {
    const clickedWithPointer = event.detail > 0;
    if (clickedWithPointer) find.navigate(direction);
    else navigate(direction);
  }

  function toggleCaseSensitive(): void {
    caseSensitive = !caseSensitive;
    find.search(query, caseSensitive);
  }

  function handleKeydown(event: KeyboardEvent): void {
    heldKey = event.code;
    if (event.isComposing || event.keyCode === imeProcessingKeyCode) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose(heldKey);
    } else if (event.key === "Enter" && event.target === queryInput) {
      event.preventDefault();
      navigate(event.shiftKey ? "previous" : "next");
    }
  }

  function keepFocusWherePressed(event: MouseEvent): void {
    if (event.target !== queryInput) event.preventDefault();
  }
</script>

<div
  class="find-bar {side}"
  role="search"
  data-find-bar
  aria-label="Find in terminal"
  bind:this={bar}
  onkeydown={handleKeydown}
  onkeyup={() => (heldKey = undefined)}
  onmousedown={keepFocusWherePressed}
  onmouseleave={() => void moveOffActiveMatch()}
>
  <div class="controls">
    <input
      type="text"
      bind:this={queryInput}
      bind:value={query}
      oninput={search}
      placeholder="Find"
      aria-label="Find in terminal"
      aria-describedby="terminal-find-scope"
      maxlength="256"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
    />
    <span class="summary" class:none={!hasMatches} aria-hidden="true">{query.length === 0 ? "" : matchSummary(matches)}</span>
    <button type="button" aria-label="Match case" title="Match case" aria-pressed={caseSensitive} onclick={toggleCaseSensitive}>Aa</button>
    <button type="button" aria-label="Previous match" title="Previous match (Shift+Enter)" aria-disabled={!hasMatches} onclick={(event) => navigateFromButton(event, "previous")}>&uarr;</button>
    <button type="button" aria-label="Next match" title="Next match (Enter)" aria-disabled={!hasMatches} onclick={(event) => navigateFromButton(event, "next")}>&darr;</button>
    <button type="button" aria-label="Close find" title="Close (Escape)" onclick={() => onClose(heldKey)}>&times;</button>
  </div>
  <p id="terminal-find-scope">{searchScope(matches.alternateScreen)}</p>
  {#if matches.limited}<p>Only the first {matchLimit} matches from the top are highlighted.</p>{/if}
  <div class="announcement" role="status">{announcement}</div>
</div>

<style>
  .find-bar {
    position: absolute;
    right: var(--sp-3);
    z-index: 20;
    box-sizing: border-box;
    width: 24rem;
    max-width: calc(100% - var(--sp-3) - var(--sp-2));
    padding: var(--sp-2);
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg-elevated);
    color: var(--fg);
    font-size: 0.85rem;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.24);
  }

  .find-bar.top {
    top: var(--sp-2);
  }

  .find-bar.bottom {
    bottom: var(--sp-2);
  }

  .controls {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
  }

  input {
    flex: 1;
    min-width: 0;
    padding: var(--sp-1) var(--sp-2);
    border: 1px solid var(--border);
    border-radius: 3px;
    background: var(--bg);
  }

  input:focus {
    outline: none;
    border-color: var(--fg-dim);
  }

  .summary {
    min-width: 6rem;
    color: var(--fg-dim);
    font-size: 0.75rem;
    text-align: center;
    white-space: nowrap;
  }

  .summary.none {
    color: var(--status-warn);
  }

  button {
    min-width: 1.75rem;
    padding: var(--sp-1);
    border: 1px solid transparent;
    border-radius: 3px;
    background: none;
    cursor: pointer;
  }

  button:hover:not([aria-disabled="true"]) {
    background: var(--bg);
  }

  button:focus-visible {
    outline: 2px solid var(--fg-dim);
    outline-offset: -1px;
  }

  button[aria-pressed="true"] {
    border-color: var(--fg-dim);
    background: var(--bg);
  }

  button[aria-disabled="true"] {
    color: var(--fg-dim);
    cursor: default;
  }

  p {
    margin-top: var(--sp-1);
    color: var(--fg-dim);
    font-size: 0.7rem;
    line-height: 1.35;
  }

  .announcement {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
