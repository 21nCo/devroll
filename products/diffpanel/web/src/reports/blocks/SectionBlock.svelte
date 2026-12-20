<script lang="ts">
  import type { ReportBlock } from "diffpanel";
  import { untrack } from "svelte";
  import Icon from "../../shell/Icon.svelte";
  import Blocks from "./Blocks.svelte";

  let { block, from, anchor }: { block: Extract<ReportBlock, { type: "section" }>; from: string; anchor: string | undefined } = $props();

  // The agent's `collapsed` sets how the section opens. The owner's toggles, and a deep link that opened it, stay
  // until that default changes: a reload with the same content must not close the section again.
  const opensByDefault = $derived(!block.collapsed);
  let open = $state(untrack(() => opensByDefault));
  $effect.pre(() => {
    open = opensByDefault;
  });
</script>

<details class="section" id={anchor} data-block="section" bind:open>
  <summary><Icon name="caret" size={13} /><span class="title">{block.title}</span>{#if block.note}<span class="xs muted">{block.note}</span>{/if}</summary>
  <Blocks blocks={block.blocks} {from} nested />
</details>

<style>
  .section { border-top: 1px solid var(--dp-border); padding-top: 10px; scroll-margin-top: 80px; min-width: 0; }
  .section > summary { display: flex; align-items: center; gap: 7px; list-style: none; cursor: pointer; margin-bottom: 10px; color: var(--dp-strong); }
  .section > summary::-webkit-details-marker { display: none; }
  .section > summary :global(svg) { flex: none; transition: transform .15s; transform: rotate(-90deg); color: var(--dp-muted); }
  .section[open] > summary :global(svg) { transform: none; }
  .title { font-weight: 500; font-size: var(--dp-text); }
</style>
