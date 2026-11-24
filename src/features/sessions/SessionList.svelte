<script lang="ts">
  import type { Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import type { Session, Workspace } from "@pty-server/protocol";
  import type { SessionDropPosition } from "../../registry/types";
  import type { EndpointLinkTarget } from "../../registry/serverTransport";
  import { endpointLinks } from "./endpoints";
  import { sessionLocation, sessionState } from "./runnerRow";

  interface Props {
    sessions: Session[];
    sortKey?: (session: Session) => number;
    selectedSessionId?: string;
    terminalTitles?: Readonly<Record<string, string>>;
    runnerRoot?: string;
    onSelect?: (session: Session) => void;
    onRename?: (session: Session) => void;
    onRemove?: (session: Session) => void;
    onRemoveExited?: (sessions: Session[]) => void;
    onStop?: (session: Session) => void;
    onForceKill?: (session: Session) => void;
    onRestart?: (session: Session) => Promise<void> | void;
    moveTargets?: Workspace[];
    moveBlocker?: string;
    onMove?: (session: Session, workspaceId: string) => void;
    onReorder?: (movedSessionId: string, targetSessionId: string, position: SessionDropPosition) => void;
    sessionExtra?: Snippet<[Session]>;
    endpointTarget?: EndpointLinkTarget;
    onOpenUrl?: (url: string) => void;
  }

  let {
    sessions,
    sortKey = (session) => session.exited?.at ?? session.createdAt,
    selectedSessionId,
    terminalTitles = {},
    runnerRoot,
    onSelect,
    onRename,
    onRemove,
    onRemoveExited,
    onStop,
    onForceKill,
    onRestart,
    moveTargets = [],
    moveBlocker,
    onMove,
    onReorder,
    sessionExtra,
    endpointTarget,
    onOpenUrl,
  }: Props = $props();
  let exitedSessions = $derived(sessions.filter((session) => session.exited !== undefined));
  let sortedSessions = $derived(onReorder ? sessions : [...sessions].sort((a, b) => sortKey(b) - sortKey(a)));
  let contextMenu = $state<{ session: Session; x: number; y: number } | undefined>(undefined);
  let moveMenuOpen = $state(false);
  let draggedSessionId = $state<string | undefined>(undefined);
  let dropTarget = $state<{ sessionId: string; position: SessionDropPosition } | undefined>(undefined);
  let now = $state(Date.now());
  const stopRequested = new SvelteSet<string>();
  const restarting = new SvelteSet<string>();

  $effect(() => {
    if (runnerRoot === undefined) return;
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 15_000);
    return () => clearInterval(timer);
  });

  function title(session: Session): string {
    const value = session.name || [session.cmd, ...session.args].join(" ");
    return value.length > 60 ? `${value.slice(0, 59)}…` : value;
  }

  function statusLabel(session: Session): string {
    if (!session.exited) return "Running";
    return `Exited with code ${session.exited.code}${session.exited.signal ? `, signal ${session.exited.signal}` : ""}`;
  }

  function startDrag(event: DragEvent, session: Session): void {
    if (!onReorder) return;
    draggedSessionId = session.id;
    event.dataTransfer?.setData("text/plain", session.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  }

  function endDrag(): void {
    draggedSessionId = undefined;
    dropTarget = undefined;
  }

  function trackDragOver(event: DragEvent, session: Session): void {
    if (!onReorder || draggedSessionId === undefined || draggedSessionId === session.id) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    dropTarget = {
      sessionId: session.id,
      position: event.clientY < bounds.top + bounds.height / 2 ? "before" : "after",
    };
  }

  function finishDrop(event: DragEvent, session: Session): void {
    if (!onReorder || draggedSessionId === undefined) return;
    event.preventDefault();
    const position = dropTarget?.sessionId === session.id ? dropTarget.position : "before";
    const movedSessionId = draggedSessionId;
    endDrag();
    if (movedSessionId !== session.id) onReorder(movedSessionId, session.id, position);
  }

  function canRemove(session: Session): boolean {
    return !!onRemove && session.exited !== undefined;
  }

  function moveTargetsFor(session: Session): Workspace[] {
    return onMove ? moveTargets.filter((workspace) => workspace.id !== session.workspaceId) : [];
  }

  function openContextMenu(event: MouseEvent, session: Session): void {
    const canMove = moveTargetsFor(session).length > 0;
    if (!onRename && !canRemove(session) && !onStop && !onRestart && !canMove) return;
    event.preventDefault();
    moveMenuOpen = false;
    contextMenu = {
      session,
      x: Math.min(event.clientX, window.innerWidth - 216),
      y: Math.min(event.clientY, window.innerHeight - (canMove ? 360 : 180)),
    };
  }

  function stop(session: Session): void {
    stopRequested.add(session.id);
    onStop?.(session);
  }

  async function restart(session: Session): Promise<void> {
    restarting.add(session.id);
    try {
      await onRestart?.(session);
    } finally {
      restarting.delete(session.id);
      stopRequested.delete(session.id);
    }
  }
</script>

<svelte:window onclick={() => contextMenu = undefined} onkeydown={(event) => event.key === "Escape" && (contextMenu = undefined)} />

<ul>
  {#each sortedSessions as session (session.id)}
    <li
      class:clickable={!!onSelect}
      class:current={session.id === selectedSessionId}
      class:finished={runnerRoot !== undefined && !!session.exited}
      class:dragged={session.id === draggedSessionId}
      class:drop-before={dropTarget?.sessionId === session.id && dropTarget.position === "before"}
      class:drop-after={dropTarget?.sessionId === session.id && dropTarget.position === "after"}
      draggable={!!onReorder}
      oncontextmenu={(event) => openContextMenu(event, session)}
      ondragstart={(event) => startDrag(event, session)}
      ondragover={(event) => trackDragOver(event, session)}
      ondragleave={() => { if (dropTarget?.sessionId === session.id) dropTarget = undefined; }}
      ondrop={(event) => finishDrop(event, session)}
      ondragend={endDrag}
    >
      <div class="row">
        <button type="button" class="select" onclick={() => onSelect?.(session)}>
          <span class="session-labels">
            <span class="title">{title(session)}</span>
            {#if runnerRoot !== undefined}
              <span class="detail" title={session.cwd}>
                {sessionLocation(session, runnerRoot)} · {restarting.has(session.id) ? "restarting…" : sessionState(session, now)}
              </span>
            {:else if terminalTitles[session.id]}
              <span class="terminal-title" title={terminalTitles[session.id]}>{terminalTitles[session.id]}</span>
            {/if}
          </span>
          <span
            class:running={!session.exited}
            class:exited={!!session.exited}
            class="status-icon"
            aria-label={statusLabel(session)}
            title={statusLabel(session)}
          >{session.exited ? "×" : "●"}</span>
        </button>
      </div>
      {#if onOpenUrl && session.endpoints?.length}
        <div class="endpoints">
          {#each endpointLinks(session.endpoints, endpointTarget) as link (link.key)}
            {#if link.href}
              {@const href = link.href}
              <button type="button" class="endpoint" class:secondary={!link.primary} title={link.title} onclick={() => onOpenUrl(href)}>{link.label}</button>
            {:else}
              <span class="endpoint unreachable" class:secondary={!link.primary} title={link.title}>{link.label}</span>
            {/if}
          {/each}
        </div>
      {/if}
      {#if sessionExtra}
        {@render sessionExtra(session)}
      {/if}
    </li>
  {/each}
</ul>

{#if contextMenu}
  {@const menuSession = contextMenu.session}
  {@const busy = restarting.has(menuSession.id)}
  <div class="context-menu" role="menu" tabindex="-1" style={`left: ${contextMenu.x}px; top: ${contextMenu.y}px`}>
    {#if onRestart && !busy}
      <button type="button" role="menuitem" onclick={() => { void restart(menuSession); contextMenu = undefined; }}>Restart</button>
    {/if}
    {#if onStop && !menuSession.exited && !busy}
      <button type="button" role="menuitem" onclick={() => { stop(menuSession); contextMenu = undefined; }}>Stop</button>
    {/if}
    {#if onForceKill && !menuSession.exited && !busy && stopRequested.has(menuSession.id)}
      <button type="button" role="menuitem" class="destructive" onclick={() => { onForceKill(menuSession); contextMenu = undefined; }}>Force kill</button>
    {/if}
    {#if onRename}
      <button type="button" role="menuitem" onclick={() => { onRename(menuSession); contextMenu = undefined; }}>Rename session</button>
    {/if}
    {#if onMove && !busy && moveTargetsFor(menuSession).length > 0}
      <button
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={moveMenuOpen}
        disabled={moveBlocker !== undefined}
        onclick={(event) => { event.stopPropagation(); moveMenuOpen = !moveMenuOpen; }}
      >Move to workspace</button>
      {#if moveBlocker}
        <p class="context-menu-hint">{moveBlocker}</p>
      {:else if moveMenuOpen}
        <div class="move-targets" role="menu">
          {#each moveTargetsFor(menuSession) as workspace (workspace.id)}
            <button type="button" role="menuitem" onclick={() => { onMove(menuSession, workspace.id); contextMenu = undefined; }}>
              <span class="move-target-name">{workspace.name}</span>
              {#if workspace.kind === "runner"}<span class="move-target-kind">runner</span>{/if}
            </button>
          {/each}
        </div>
      {/if}
    {/if}
    {#if canRemove(menuSession) && !busy}
      <button type="button" role="menuitem" class="destructive" onclick={() => { onRemove?.(menuSession); contextMenu = undefined; }}>Remove session</button>
    {/if}
    {#if onRemoveExited && menuSession.exited && exitedSessions.length > 1}
      <button type="button" role="menuitem" class="destructive" onclick={() => { onRemoveExited(exitedSessions); contextMenu = undefined; }}>Remove all exited ({exitedSessions.length})</button>
    {/if}
  </div>
{/if}

<style>
  ul {
    display: flex;
    flex-direction: column;
    gap: var(--sp-1);
  }

  li {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: 4px;
  }

  li.current {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 14%, var(--bg-elevated));
  }

  li.finished .select {
    opacity: 0.6;
  }

  li[draggable="true"] {
    cursor: grab;
  }

  li.dragged {
    opacity: 0.5;
  }

  li.drop-before {
    box-shadow: inset 0 2px 0 0 var(--accent);
  }

  li.drop-after {
    box-shadow: inset 0 -2px 0 0 var(--accent);
  }

  .row {
    display: flex;
    width: 100%;
    align-items: center;
    background: none;
    border: none;
    font: inherit;
    color: var(--fg);
    text-align: left;
  }

  .select {
    display: flex;
    min-width: 0;
    flex: 1;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-2);
    border: none;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .session-labels {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .title,
  .terminal-title,
  .detail {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .terminal-title,
  .detail {
    color: var(--fg-dim);
    font-size: 0.8rem;
  }

  .detail {
    font-family: var(--font-mono, monospace);
    font-size: 0.72rem;
  }

  .status-icon {
    flex: 0 0 auto;
    font-size: 0.9rem;
    line-height: 1;
  }

  .status-icon.running {
    color: var(--status-online);
  }

  .status-icon.exited {
    color: var(--fg-dim);
  }

  .endpoints {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1);
    padding: 0 var(--sp-2) var(--sp-1);
  }

  .endpoint {
    padding: 0 var(--sp-1);
    background: transparent;
    color: var(--accent);
    border: 1px solid color-mix(in srgb, var(--accent) 50%, transparent);
    border-radius: 3px;
    font: inherit;
    font-family: var(--font-mono, monospace);
    font-size: 0.72rem;
    cursor: pointer;
  }

  .endpoint:hover,
  .endpoint:focus-visible {
    background: color-mix(in srgb, var(--accent) 15%, transparent);
  }

  .endpoint.secondary {
    color: var(--fg-dim);
    border-color: var(--border);
  }

  .endpoint.unreachable {
    cursor: default;
    opacity: 0.6;
  }

  .endpoint.unreachable:hover {
    background: transparent;
  }

  .context-menu {
    position: fixed;
    z-index: 200;
    min-width: 150px;
    max-width: 200px;
    padding: var(--sp-1);
    border: none;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg-elevated);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.24);
  }

  .context-menu button {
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

  .context-menu button:hover:enabled,
  .context-menu button:focus-visible {
    background: var(--bg);
  }

  .context-menu button.destructive {
    color: #e05252;
  }

  .context-menu button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .context-menu-hint {
    margin: 0;
    padding: 0 var(--sp-2) var(--sp-1);
    color: var(--fg-dim);
    font-size: 0.75rem;
  }

  .move-targets {
    max-height: 180px;
    overflow-y: auto;
    margin-left: var(--sp-2);
    padding-left: var(--sp-1);
    border-left: 1px solid var(--border);
  }

  .move-targets button {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
  }

  .move-target-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .move-target-kind {
    flex: none;
    padding: 0 var(--sp-1);
    border: 1px solid var(--border);
    border-radius: 3px;
    color: var(--fg-dim);
    font-size: 0.7rem;
  }
</style>
