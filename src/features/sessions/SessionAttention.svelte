<script lang="ts">
  import { attentionCounts } from "../../registry/agentWaits";
  import { useServerRegistry } from "../../registry/context";

  interface Props {
    sessionId: string;
    serverId: string;
  }

  let { sessionId, serverId }: Props = $props();

  const serverRegistry = useServerRegistry();

  let server = $derived(serverRegistry.get(serverId));
  let counts = $derived(server && attentionCounts(sessionId, server, serverRegistry.pendingQuestions));
</script>

{#if counts && counts.requests + counts.waitingInTerminal > 0}
  <div class="attention">
    {#if counts.requests > 0}
      <span class="count request" title="Answer in Choux">{counts.requests} {counts.requests === 1 ? "request" : "requests"}</span>
    {/if}
    {#if counts.waitingInTerminal > 0}
      <span class="count" title="Answer the agent in its own terminal">{counts.waitingInTerminal} waiting in terminal</span>
    {/if}
  </div>
{/if}

<style>
  .attention {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sp-1);
    padding: 0 var(--sp-2) var(--sp-2) var(--sp-2);
    font-size: 0.75rem;
  }

  .count {
    padding: 1px 6px;
    border: 1px solid var(--status-warn);
    border-radius: 999px;
    color: var(--status-warn);
  }

  .count.request {
    border-color: var(--accent);
    color: var(--accent);
  }
</style>
