<script lang="ts">
  import { segments } from "../../lib/report";
  import A from "./A.svelte";
  let { text, from }: { text: string; from?: string } = $props();
</script>

{#each segments(text) as s}{#if s.link}<A link={s.link} {from}>{s.text}</A>{:else}{s.text}{/if}{/each}
