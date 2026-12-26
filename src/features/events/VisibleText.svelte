<script lang="ts">
  import { visibleParts } from "./visibleText";

  interface Props {
    text: string;
    marksWhitespace?: boolean;
  }

  let { text, marksWhitespace = false }: Props = $props();
  const parts = $derived(visibleParts(text, marksWhitespace));
</script>

{#each parts as part, index (index)}{#if part.isMark}<span class="mark">{part.text}</span>{:else}{part.text}{/if}{/each}

<style>
  .mark { color: var(--status-warn); font-size: 0.85em; }
</style>
