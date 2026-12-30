<script lang="ts">
  import { Terminal } from "@xterm/xterm";
  import { FitAddon } from "@xterm/addon-fit";
  import { ImageAddon } from "@xterm/addon-image";
  import { Unicode11Addon } from "@xterm/addon-unicode11";
  import { WebLinksAddon } from "@xterm/addon-web-links";
  import "@xterm/xterm/css/xterm.css";
  import { PROTOCOL_VERSION } from "@pty-server/protocol";
  import { AttachController } from "../transport/attach";
  import type { AttachExitInfo } from "../transport/attach";
  import { tick, untrack } from "svelte";
  import type { TerminalTheme } from "../../registry/terminalTheme";
  import { nativeSocketFactory } from "../transport/nativeTransport";
  import type { ServerTransport } from "../../registry/serverTransport";
  import { readClipboardText, writeClipboardText } from "../platform/clipboard";
  import { showInFileExplorer } from "../platform/fileLink";
  import { openExternalUrl } from "../platform/openUrl";
  import FindBar from "./FindBar.svelte";
  import type { FindBarSide } from "./findBarModel";
  import { contextMenuPlacement, visibleWindowArea } from "./contextMenuPlacement";
  import LinkHint from "./LinkHint.svelte";
  import { LinkClickDetector } from "./linkClick";
  import { linkDestination, type LinkDestination } from "./linkDestination";
  import { TerminalLinks, type HoveredLink } from "./terminalLinks";
  import { isMacPlatform } from "../extensibility/keydispatch";
  import {
    clearActiveTerminalClipboard,
    decodeOsc52,
    needsMultilinePasteConfirm,
    setActiveTerminalClipboard,
    type TerminalClipboardTarget,
  } from "./terminalClipboard";

  const bundledTerminalFont = "LiterationMono Nerd Font Mono";

  function terminalFontFamily(): string {
    const declared = getComputedStyle(document.documentElement)
      .getPropertyValue("--font-terminal")
      .trim();
    return declared || `'${bundledTerminalFont}', monospace`;
  }

  interface Props {
    baseUrl: string;
    native?: ServerTransport;
    token?: string;
    sessionId: string;
    serverId?: string;
    readonly?: boolean;
    lossy?: boolean;
    theme: TerminalTheme;
    fontSize: number;
    copyOnSelect?: boolean;
    layoutRevision?: number;
    onDims?: (dims: { cols: number; rows: number }) => void;
    onConnectionState?: (state: "attaching" | "online" | "reconnecting" | "offline" | "exited") => void;
    onProtocolMismatch?: (serverProtocol: number) => void;
  }

  interface MenuLink {
    uri: string;
    destination: LinkDestination;
  }

  interface ContextMenu {
    x: number;
    y: number;
    hasSelection: boolean;
    link?: MenuLink;
    problem?: string;
  }

  let { baseUrl, native, token, sessionId, serverId, readonly, lossy, theme, fontSize, copyOnSelect = false, layoutRevision, onDims, onConnectionState, onProtocolMismatch }: Props = $props();

  let container: HTMLDivElement | undefined = $state(undefined);
  let terminal: Terminal | undefined = $state(undefined);
  let requestResize = $state<(() => void) | undefined>(undefined);
  let contextMenu = $state<ContextMenu | undefined>(undefined);
  let contextMenuElement = $state<HTMLDivElement | undefined>(undefined);
  let contextMenuWidth = $state(0);
  let contextMenuHeight = $state(0);
  let visibleArea = $state.raw(visibleWindowArea());
  let contextMenuPlace = $derived(
    contextMenu && contextMenuPlacement(contextMenu, { width: contextMenuWidth, height: contextMenuHeight }, visibleArea),
  );
  let pendingPaste = $state<string | undefined>(undefined);
  let findOpen = $state(false);
  let findBar = $state<FindBar | undefined>(undefined);
  let findSide = $state<FindBarSide>("top");
  let links: TerminalLinks | undefined;
  const linkClicks = new LinkClickDetector(isMacPlatform());
  const openLinkGesture = isMacPlatform() ? "Cmd+click" : "Ctrl+click";
  let hoveredLink = $state.raw<HoveredLink | undefined>(undefined);
  let keyHeldOnClose: string | undefined;

  let cols = $state(0);
  let rows = $state(0);
  let exitInfo = $state<AttachExitInfo | undefined>(undefined);
  let status = $state<import("../transport/attach").AttachStatus>("online");
  let connectionState = $derived<"attaching" | "online" | "reconnecting" | "offline" | "exited">(
    exitInfo ? "exited" : cols === 0 ? "attaching" : status,
  );


  const nativePasteWindowMs = 300;
  let lastNativePasteAt = 0;

  async function copySelection(): Promise<boolean> {
    const text = terminal?.getSelection();
    if (!text) return false;
    try {
      await writeClipboardText(text);
      return true;
    } catch {
      return false;
    }
  }

  function writeToTerminal(text: string): void {
    terminal?.paste(text);
    terminal?.focus();
  }

  function applyPaste(text: string): void {
    if (!terminal || readonly || text.length === 0) return;
    if (needsMultilinePasteConfirm(text, terminal.modes.bracketedPasteMode)) {
      pendingPaste = text;
      return;
    }
    writeToTerminal(text);
  }

  async function pasteFromClipboard(): Promise<void> {
    if (readonly) return;
    try {
      applyPaste(await readClipboardText());
    } catch {
      // No clipboard permission or an empty clipboard - nothing to paste.
    }
  }

  function pasteFromSelection(): void {
    const selection = terminal?.getSelection();
    if (selection) applyPaste(selection);
    else void pasteFromClipboard();
  }

  function confirmPendingPaste(): void {
    const text = pendingPaste;
    pendingPaste = undefined;
    if (text !== undefined) writeToTerminal(text);
  }

  function appGrabsMouse(event: MouseEvent): boolean {
    // xterm itself lets Shift bypass mouse reporting, so Shift always means
    // "this gesture is for Choux, not for the program in the pty".
    return !event.shiftKey && terminal !== undefined && terminal.modes.mouseTrackingMode !== "none";
  }

  function handleContextMenu(event: MouseEvent): void {
    event.preventDefault();
    if (hoveredLink?.destination.filePath !== undefined) {
      showContextMenu(event, hoveredLink);
      return;
    }
    if (appGrabsMouse(event)) {
      contextMenu = undefined;
      return;
    }
    showContextMenu(event, undefined);
  }

  function keepFileMenuPressFromPty(event: MouseEvent): void {
    const opensContextMenu = event.button === 2 || (isMacPlatform() && event.button === 0 && event.ctrlKey);
    if (!opensContextMenu || hoveredLink?.destination.filePath === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    terminal?.focus();
  }

  function showContextMenu({ clientX, clientY }: MouseEvent, link: MenuLink | undefined): void {
    visibleArea = visibleWindowArea();
    contextMenu = { x: clientX, y: clientY, hasSelection: terminal?.hasSelection() ?? false, link };
  }

  function openLinkMenu(event: MouseEvent, uri: string): void {
    const destination = linkDestination(uri);
    if (destination) showContextMenu(event, { uri, destination });
  }

  function closeContextMenuOnOutsidePress(event: PointerEvent): void {
    if (event.target instanceof Node && contextMenuElement?.contains(event.target)) return;
    contextMenu = undefined;
  }

  function closeContextMenuOnEscape(event: KeyboardEvent): void {
    if (contextMenu === undefined || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    contextMenu = undefined;
    keyHeldOnClose = event.code;
  }

  function openLink(uri: string): void {
    terminal?.focus();
    openExternalUrl(uri);
  }

  function copyFromLink(text: string): void {
    terminal?.focus();
    void writeClipboardText(text).catch(() => {});
  }

  function isOnThisMachine({ host }: LinkDestination): boolean {
    return native?.kind === "local" && host === "";
  }

  async function showFile(path: string): Promise<void> {
    terminal?.focus();
    const menu = contextMenu;
    let problem: string | undefined;
    try {
      await showInFileExplorer(path);
    } catch {
      problem = "Choux could not show this path. It may no longer exist, or no file manager is available.";
    }
    if (contextMenu === menu) contextMenu = menu && problem ? { ...menu, problem } : undefined;
  }

  // Native pastes (Ctrl+V, middle click) go through the same path as Choux's
  // own, so the multi-line guard cannot be sidestepped by the gesture used.
  function handlePaste(event: ClipboardEvent): void {
    lastNativePasteAt = Date.now();
    const text = event.clipboardData?.getData("text/plain");
    if (text === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    applyPaste(text);
  }

  function handleMouseUp(): void {
    if (copyOnSelect && terminal?.hasSelection()) void copySelection();
  }

  function handleAuxClick(event: MouseEvent): void {
    if (event.button !== 1 || readonly || appGrabsMouse(event)) return;
    // WebKitGTK pastes the X11 primary selection into xterm's textarea on its
    // own - before or shortly after this click. Only step in when it did not.
    window.setTimeout(() => {
      if (Date.now() - lastNativePasteAt > nativePasteWindowMs) pasteFromSelection();
    }, 60);
  }

  function focusTerminal(): boolean {
    terminal?.focus();
    return container?.contains(document.activeElement) ?? false;
  }

  async function openFind(): Promise<void> {
    await tick();
    if (document.querySelector('[aria-modal="true"]')) return;
    if (!findOpen) findSide = "top";
    findOpen = true;
    findBar?.focusQuery();
  }

  function closeFind(heldKey: string | undefined): void {
    findOpen = false;
    keyHeldOnClose = heldKey;
    terminal?.focus();
  }

  function keepHeldCloseKeyFromPty(event: KeyboardEvent): void {
    if (event.repeat && event.code === keyHeldOnClose) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    keyHeldOnClose = undefined;
  }

  function runMenuCommand(action: () => void): void {
    action();
    contextMenu = undefined;
  }

  $effect(() => {
    if (!contextMenu) return;
    const update = () => visibleArea = visibleWindowArea();
    const sources = [window, window.visualViewport];
    for (const source of sources) for (const change of ["resize", "scroll"]) source?.addEventListener(change, update);
    return () => {
      for (const source of sources) for (const change of ["resize", "scroll"]) source?.removeEventListener(change, update);
    };
  });

  $effect(() => {
    if (!terminal) return;
    const target: TerminalClipboardTarget = {
      copySelection,
      paste: pasteFromClipboard,
      selectAll: () => terminal?.selectAll(),
      openFind,
      focus: focusTerminal,
    };
    setActiveTerminalClipboard(target);
    return () => clearActiveTerminalClipboard(target);
  });

  $effect(() => {
    onDims?.({ cols, rows });
    onConnectionState?.(connectionState);
  });

  $effect(() => {
    if (terminal) terminal.options.theme = theme;
  });

  $effect(() => {
    if (!terminal) return;
    terminal.options.fontSize = fontSize;
    const frame = requestAnimationFrame(() => requestResize?.());
    return () => cancelAnimationFrame(frame);
  });

  // Shell chrome changes do not emit a browser resize event.  Re-measure on
  // those changes after the layout has settled, in addition to observing the
  // container for ordinary size changes.
  $effect(() => {
    void layoutRevision;
    if (!requestResize) return;
    const frame = requestAnimationFrame(requestResize);
    return () => cancelAnimationFrame(frame);
  });

  // Single effect: opening the terminal into the DOM, measuring it with
  // FitAddon, and opening the attach socket all have to happen in that
  // order, against the same `container` element - splitting this across
  // effects with independent dependencies risks fitting/opening before the
  // container exists. `container` is only set once (via `bind:this`), so
  // this effect body runs once per mount.
  $effect(() => {
    if (!container) return;

    const term = new Terminal({
      allowProposedApi: true,
      fontFamily: terminalFontFamily(),
      fontSize: untrack(() => fontSize),
      theme: untrack(() => theme),
    });
    terminal = term;
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(new Unicode11Addon());
    // Render image protocols without changing the terminal's window-size
    // report behavior; TUI applications already manage those queries.
    term.loadAddon(new ImageAddon({ enableSizeReports: false }));
    term.loadAddon(new WebLinksAddon((event, uri) => {
      const action = linkClicks.actionFor(event);
      if (action === "open") openExternalUrl(uri);
      else if (action === "menu") openLinkMenu(event, uri);
    }));
    const terminalLinks = new TerminalLinks({
      terminal: term,
      actionFor: (event) => linkClicks.actionFor(event),
      open: openExternalUrl,
      openMenu: openLinkMenu,
      onHover: (link) => {
        hoveredLink = link;
      },
    });
    links = terminalLinks;
    term.unicode.activeVersion = "11";

    // OSC 52 is what makes copying work without a mouse: tmux `set-clipboard on`
    // and TUI applications send yanked text here. Reads are never answered.
    term.parser.registerOscHandler(52, (data) => {
      const text = decodeOsc52(data);
      if (text !== undefined) void writeClipboardText(text).catch(() => {});
      return true;
    });

    let disposed = false;
    let controller: AttachController | undefined;
    let resizeObserver: ResizeObserver | undefined;
    let lastRequested: { cols: number; rows: number } | undefined;

    // xterm measures the character cell (and caches it for the block cursor)
    // the moment it opens. If the terminal font is still swapping in via
    // `font-display: swap`, that measurement happens against the fallback
    // font, leaving the cursor mismatched against the real glyphs. Wait for
    // the terminal font to actually be loaded before opening/fitting.
    const loadedFontSize = term.options.fontSize ?? 15;
    const waitForFont = async () => {
      try {
        await Promise.all([
          document.fonts.load(`${loadedFontSize}px "${bundledTerminalFont}"`),
          document.fonts.load(`bold ${loadedFontSize}px "${bundledTerminalFont}"`),
        ]);
        await document.fonts.ready;
      } catch {
        // Font Loading API unavailable or the load failed - fall back to
        // opening immediately rather than blocking the terminal forever.
      }
    };

    waitForFont().then(() => {
      if (disposed || !container) return;

      term.open(container);
      fitAddon.fit();
      lastRequested = { cols: term.cols, rows: term.rows };

      controller = new AttachController({
        baseUrl,
        sessionId,
        serverId,
        token,
        cols: term.cols,
        rows: term.rows,
        readonly,
        lossy,
        clientProtocolVersion: PROTOCOL_VERSION,
        terminal: term,
        createSocket: native === undefined ? (url, protocols) => new WebSocket(url, protocols) : nativeSocketFactory(native),
        onReady: (dims) => {
          cols = dims.cols;
          rows = dims.rows;
        },
        onResized: (dims) => {
          cols = dims.cols;
          rows = dims.rows;
        },
        onProtocolMismatch,
        onExit: (info) => {
          exitInfo = info;
        },
        onStatus: (s) => {
          status = s;
          if (s === "reconnecting") terminalLinks.dismiss();
        },
      });

      requestResize = () => {
        if (!controller) return;
        const proposed = fitAddon.proposeDimensions();
        if (
          !proposed ||
          (proposed.cols === lastRequested?.cols && proposed.rows === lastRequested?.rows)
        ) return;

        lastRequested = proposed;
        controller?.resize(proposed.cols, proposed.rows);
      };
      resizeObserver = new ResizeObserver(requestResize);
      resizeObserver.observe(container);
    });

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      requestResize = undefined;
      controller?.close();
      terminal = undefined;
      links = undefined;
      terminalLinks.dispose();
      term.dispose();
    };
  });
</script>

<svelte:window
  onpointerdown={closeContextMenuOnOutsidePress}
  onkeydowncapture={closeContextMenuOnEscape}
/>

<!-- Session details live in the status bar (Shell.svelte) to avoid duplicating
     them in the terminal pane. -->
<div class="pane" style:background={theme.background}>
  <div class="container">
    <div
      class="terminal-container"
      bind:this={container}
      onpointerdowncapture={() => links?.pressStarted()}
      onmousedowncapture={(event) => {
        linkClicks.pressed(event);
        keepFileMenuPressFromPty(event);
      }}
      oncontextmenu={handleContextMenu}
      onauxclick={handleAuxClick}
      onmouseup={handleMouseUp}
      onpastecapture={handlePaste}
      onkeydowncapture={keepHeldCloseKeyFromPty}
    ></div>
    {#if findOpen && terminal}
      <FindBar bind:this={findBar} bind:side={findSide} {terminal} {theme} onClose={closeFind} />
    {/if}
    {#if hoveredLink && terminal && !contextMenu}
      <LinkHint
        {terminal}
        link={hoveredLink}
        findBarAt={findOpen ? findSide : undefined}
        onDisplay={(displayed) => links?.destinationDisplayed(displayed)}
      />
    {/if}
  </div>
</div>

{#if contextMenu}
  {@const link = contextMenu.link}
  <div
    class="context-menu"
    role="menu"
    tabindex="-1"
    bind:this={contextMenuElement}
    bind:offsetWidth={contextMenuWidth}
    bind:offsetHeight={contextMenuHeight}
    style:left={`${contextMenuPlace?.x ?? 0}px`}
    style:top={`${contextMenuPlace?.y ?? 0}px`}
  >
    {#if link}
      <div class="link-address" role="presentation">
        <p><span>{link.destination.scheme}</span><strong>{link.destination.host}</strong><span>{link.destination.rest}</span></p>
        {#if link.destination.hasCredentials}<p class="warning">This link also carries a user name or password.</p>{/if}
        {#if contextMenu.problem}<p class="warning" role="alert">{contextMenu.problem}</p>{/if}
      </div>
    {/if}
    {#if link?.destination.filePath !== undefined}
      {@const path = link.destination.filePath}
      {#if isOnThisMachine(link.destination)}
        <button type="button" role="menuitem" onclick={() => void showFile(path)}>Show in file explorer</button>
      {/if}
      <button type="button" role="menuitem" onclick={() => runMenuCommand(() => copyFromLink(path))}>Copy path</button>
    {:else if link}
      <button type="button" role="menuitem" class="with-gesture" onclick={() => runMenuCommand(() => openLink(link.uri))}>
        <span>Open link</span><span class="gesture">{openLinkGesture}</span>
      </button>
      <button type="button" role="menuitem" onclick={() => runMenuCommand(() => copyFromLink(link.uri))}>Copy link address</button>
    {:else}
      <button
        type="button"
        role="menuitem"
        disabled={!contextMenu.hasSelection}
        onclick={() => runMenuCommand(() => void copySelection())}
      >Copy</button>
      <button
        type="button"
        role="menuitem"
        disabled={readonly}
        onclick={() => runMenuCommand(() => void pasteFromClipboard())}
      >Paste</button>
      <button
        type="button"
        role="menuitem"
        onclick={() => runMenuCommand(() => terminal?.selectAll())}
      >Select all</button>
      <button
        type="button"
        role="menuitem"
        disabled={!contextMenu.hasSelection}
        onclick={() => runMenuCommand(() => terminal?.clearSelection())}
      >Clear selection</button>
    {/if}
  </div>
{/if}

{#if pendingPaste !== undefined}
  <div
    class="overlay"
    role="presentation"
    onclick={() => pendingPaste = undefined}
    onkeydown={(event) => { if (event.key === "Escape") pendingPaste = undefined; }}
  >
    <div
      class="dialog"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="paste-warning-title"
      tabindex="-1"
      onclick={(event) => event.stopPropagation()}
      onkeydown={(event) => { if (event.key === "Escape") pendingPaste = undefined; }}
    >
      <h2 id="paste-warning-title">Paste {pendingPaste.split("\n").length} lines?</h2>
      <p>Bracketed paste is off in this session, so every line runs as soon as it lands.</p>
      <pre>{pendingPaste.length > 400 ? `${pendingPaste.slice(0, 400)}…` : pendingPaste}</pre>
      <div class="actions">
        <button type="button" onclick={() => pendingPaste = undefined}>Cancel</button>
        <button type="button" class="confirm" onclick={confirmPendingPaste}>Paste</button>
      </div>
    </div>
  </div>
{/if}

<style>
  .pane {
    width: 100%;
    height: 100%;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    background: #000;
    box-sizing: border-box;
  }

  .container {
    position: relative;
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    overflow: hidden;
  }

  .terminal-container {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: grid;
    overflow: hidden;
    margin-top: var(--sp-2);
  }

  .terminal-container :global(.xterm) {
    margin: auto;
  }

  .context-menu {
    position: fixed;
    z-index: 200;
    box-sizing: border-box;
    width: max-content;
    min-width: 170px;
    max-width: 100vw;
    padding: var(--sp-1);
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg-elevated);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.24);
  }

  .link-address {
    max-width: min(24rem, 90vw);
    padding: var(--sp-2);
    color: var(--fg-dim);
    font-size: 0.75rem;
    overflow-wrap: anywhere;
  }

  .link-address p {
    white-space: pre-wrap;
  }

  .link-address strong {
    color: var(--fg);
  }

  .link-address .warning {
    color: var(--status-warn);
  }

  .context-menu button {
    display: block;
    width: 100%;
    padding: var(--sp-2);
    border: none;
    border-radius: 2px;
    background: none;
    color: var(--fg);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .context-menu .with-gesture {
    display: flex;
    justify-content: space-between;
    gap: var(--sp-4);
  }

  .gesture {
    color: var(--fg-dim);
  }

  .context-menu button:disabled {
    color: var(--fg-dim);
    cursor: default;
  }

  .context-menu button:hover:not(:disabled),
  .context-menu button:focus-visible:not(:disabled) {
    background: var(--bg);
  }

  .overlay {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.5);
  }

  .dialog {
    min-width: 360px;
    max-width: 90vw;
    padding: var(--sp-4);
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg-elevated);
    color: var(--fg);
  }

  .dialog h2 {
    margin-bottom: var(--sp-2);
    font-size: 1rem;
  }

  .dialog p {
    margin-bottom: var(--sp-3);
    color: var(--fg-dim);
  }

  .dialog pre {
    max-height: 30vh;
    padding: var(--sp-2);
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg);
    font-family: var(--font-terminal, monospace);
    font-size: 0.85rem;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--sp-2);
    margin-top: var(--sp-3);
  }

  .actions button {
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg);
    color: var(--fg);
    font: inherit;
    cursor: pointer;
  }

  .actions button.confirm {
    border-color: var(--accent);
    background: var(--accent);
    color: var(--bg);
  }
</style>
