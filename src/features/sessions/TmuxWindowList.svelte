<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import type { Session } from "@pty-server/protocol";
  import type { TmuxWindowRef } from "../../registry/types";
  import { useServerRegistry } from "../../registry/context";
  import { reportTimesOf, type AgentPlacement } from "../../registry/agentPlacement";
  import AgentStatusBadge from "./AgentStatusBadge.svelte";
  import { windowDetail, type TmuxWindow } from "./tmuxParse";
  import { forgetTmuxSnapshot, loadTmuxListing, readTmuxSnapshot, relistWindows, tmuxSnapshotKey, writeTmuxSnapshot, type TmuxListingSnapshot } from "./tmuxWindows";
  import { agentInWindow, agentOutsideWindows } from "./windowAgents";

  interface Props {
    session: Session;
    serverId: string;
    onOpenWindow: (window: TmuxWindowRef) => Promise<boolean>;
  }

  let { session, serverId, onOpenWindow }: Props = $props();

  const serverRegistry = useServerRegistry();
  const REFRESH_MS = 15_000;
  const EXEC_TIMEOUT_MS = 3000;
  const nothingReported: AgentPlacement = { agentStates: {}, tmuxViews: {} };

  const snapshotKey = tmuxSnapshotKey(serverId, session.id);

  let snapshot = $state.raw<TmuxListingSnapshot | undefined>(readTmuxSnapshot(snapshotKey));
  let listingSettled = $state(readTmuxSnapshot(snapshotKey) !== undefined);
  let latestRequest = 0;
  let latestApplied = 0;

  let placement = $derived<AgentPlacement>(serverRegistry.get(serverId) ?? nothingReported);
  let sessionAgent = $derived(listingSettled ? agentOutsideWindows(session.id, snapshot, placement) : undefined);

  let execEnabled = $derived(
    serverRegistry.get(serverId)?.info?.capabilities?.includes("exec") === true,
  );

  async function completeStdout(cmd: string, args: readonly string[]): Promise<string | undefined> {
    const result = await serverRegistry.execSession(serverId, session.id, { cmd, args: [...args], timeoutMs: EXEC_TIMEOUT_MS });
    return result.code === 0 && !result.truncated && !result.timedOut ? result.stdout : undefined;
  }

  function show(next: TmuxListingSnapshot | undefined): void {
    snapshot = next;
    listingSettled = true;
    if (next === undefined) forgetTmuxSnapshot(snapshotKey);
    else writeTmuxSnapshot(snapshotKey, next);
  }

  async function refresh(): Promise<void> {
    const request = ++latestRequest;
    const loaded = await loadTmuxListing(completeStdout, session, untrack(() => reportTimesOf(placement))).catch(() => undefined);
    if (request <= latestApplied) return;
    latestApplied = request;
    serverRegistry.reconcileAgentPanes(serverId, loaded?.reconcilable);
    show(loaded?.snapshot);
  }

  function abandonRequests(): void {
    latestApplied = latestRequest;
  }

  async function selectWindow(window: TmuxWindow): Promise<void> {
    if (!await onOpenWindow({ tmuxServer: snapshot?.tmuxServer, windowId: window.id })) return;
    const request = ++latestRequest;
    const relisted = await relistWindows(completeStdout, () => snapshot);
    if (relisted === undefined || request <= latestApplied) return;
    latestApplied = request;
    show(relisted);
  }

  $effect(() => {
    if (!execEnabled) {
      abandonRequests();
      show(undefined);
      return;
    }
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  });

  onDestroy(abandonRequests);
</script>

{#if sessionAgent}
  <div class="session-agent">
    <AgentStatusBadge agent={sessionAgent.agent} state={sessionAgent.state} />
  </div>
{/if}
{#if snapshot && snapshot.windows.length > 0}
  <ul class="windows">
    {#each snapshot.windows as window (window.id)}
      {@const detail = windowDetail(window)}
      {@const shown = agentInWindow(window.id, snapshot, placement)}
      <li class:active={window.active}>
        <button type="button" class="window" onclick={() => void selectWindow(window)}>
          <span class="heading">
            <span class="label">{window.index}: {window.name}</span>
            <AgentStatusBadge agent={shown?.agent} state={shown?.state} />
          </span>
          {#if detail}
            <span class="detail" title={detail}>{detail}</span>
          {/if}
        </button>
      </li>
    {/each}
  </ul>
{/if}

<style>
  .session-agent {
    padding: 0 var(--sp-2) var(--sp-2) var(--sp-2);
  }

  .windows {
    display: flex;
    flex-direction: column;
    padding: 0 var(--sp-2) var(--sp-2) var(--sp-2);
  }

  li {
    display: flex;
    min-width: 0;
    border-left: 2px solid var(--border);
  }

  li.active {
    border-left-color: var(--accent);
  }

  .window {
    display: flex;
    flex: 1;
    min-width: 0;
    flex-direction: column;
    align-items: stretch;
    gap: 1px;
    padding: 2px 0 2px var(--sp-2);
    border: none;
    background: none;
    font: inherit;
    font-size: 0.8rem;
    color: var(--fg-dim);
    text-align: left;
    cursor: pointer;
  }

  li.active .window {
    color: var(--fg);
  }

  .window:hover {
    background: var(--bg-elevated);
  }

  .window:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  .heading {
    display: flex;
    min-width: 0;
    align-items: baseline;
    gap: var(--sp-2);
  }

  .label,
  .detail {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .detail {
    font-size: 0.75rem;
    color: var(--fg-dim);
    opacity: 0.8;
  }
</style>
