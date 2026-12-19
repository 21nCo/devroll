<script lang="ts">
  import { segments } from "../model";
  import ReportLink from "./ReportLink.svelte";

  let { text, from }: { text: string; from: string } = $props();
  const parts = $derived(segments(text));
</script>

{#each parts as part, index (index)}{#if part.link}<ReportLink link={part.link} {from}>{part.text}</ReportLink>{:else}{part.text}{/if}{/each}
