<script lang="ts">
  import { diffSegments } from "./textDiff";
  import VisibleText from "./VisibleText.svelte";

  interface Props {
    before: string;
    after: string;
  }

  let { before, after }: Props = $props();
  const segments = $derived(diffSegments(before, after));
</script>

{#if segments === undefined}
  <p class="notice">The changes could not be marked. Compare the two texts below.</p>
  <h3>Before</h3>
  <div class="text before"><VisibleText text={before} marksWhitespace /></div>
  <h3>After</h3>
  <div class="text after"><VisibleText text={after} marksWhitespace /></div>
{:else}
  {#if before === after}<p class="notice">The text shown here is the same before and after.</p>{/if}
  <div class="text">{#each segments as segment, index (index)}{#if segment.kind === "removed"}<del><VisibleText text={segment.text} marksWhitespace /></del>{:else if segment.kind === "added"}<ins><VisibleText text={segment.text} marksWhitespace /></ins>{:else}<VisibleText text={segment.text} />{/if}{/each}</div>
{/if}

<style>
  .text { padding: var(--sp-2); font-size: 0.85rem; line-height: 1.4; white-space: break-spaces; overflow-wrap: anywhere; }
  .notice { margin: 0; padding: var(--sp-2) var(--sp-2) 0; color: var(--status-warn); font-size: 0.8rem; }
  h3 { margin: 0; padding: var(--sp-2) var(--sp-2) 0; color: var(--fg-dim); font-size: 0.75rem; }
  del, ins { text-decoration: none; border-radius: 2px; unicode-bidi: isolate; }
  del, .before { color: var(--status-offline); background: color-mix(in srgb, var(--status-offline) 18%, transparent); }
  ins, .after { color: var(--status-online); background: color-mix(in srgb, var(--status-online) 18%, transparent); }
</style>
