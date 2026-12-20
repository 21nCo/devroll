<script lang="ts">
  import type { ReportBlock } from "diffpanel";
  import EvidenceList from "../../evidence/EvidenceList.svelte";
  import { anchorId } from "../model";
  import ReportCard from "./card/ReportCard.svelte";
  import ChartBlock from "./chart/ChartBlock.svelte";
  import Self from "./Blocks.svelte";
  import ChecklistBlock from "./ChecklistBlock.svelte";
  import DecisionBlock from "./decision/DecisionBlock.svelte";
  import ListBlock from "./ListBlock.svelte";
  import RichText from "./RichText.svelte";
  import SectionBlock from "./SectionBlock.svelte";
  import StatsBlock from "./StatsBlock.svelte";
  import TableBlock from "./table/TableBlock.svelte";

  // The block dispatcher: one closed set of block types, each rendered as text and never as HTML.
  let { blocks, from, nested = false }: { blocks: readonly ReportBlock[]; from: string; nested?: boolean } = $props();
  const id = (anchor: string | undefined) => (anchor === undefined ? undefined : anchorId(from, anchor));
</script>

<div class="blocks" class:nested>
  {#each blocks as block, index (index)}
    {#if block.type === "text"}
      <p class="text" id={id(block.id)} data-block="text"><RichText text={block.text} {from} /></p>
    {:else if block.type === "stats"}
      <StatsBlock {block} {from} />
    {:else if block.type === "list"}
      <ListBlock {block} {from} />
    {:else if block.type === "chart"}
      <ChartBlock {block} {from} />
    {:else if block.type === "table"}
      <TableBlock {block} {from} />
    {:else if block.type === "checklist"}
      <ChecklistBlock {block} {from} />
    {:else if block.type === "section"}
      <SectionBlock {block} {from} anchor={id(block.id)} />
    {:else if block.type === "columns"}
      <div class="columns" id={id(block.id)} data-block="columns"><Self blocks={block.blocks} {from} nested /></div>
    {:else if block.type === "decision"}
      <DecisionBlock {block} {from} />
    {:else if block.type === "report"}
      <ReportCard {block} {from} />
    {:else}
      <div data-block={block.type}><EvidenceList evidence={[block]} label={null} /></div>
    {/if}
  {/each}
</div>

<style>
  .blocks { display: grid; gap: 16px; min-width: 0; }
  .blocks.nested { gap: 12px; }
  .columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr)); gap: 12px; min-width: 0; }
  .columns > :global(.blocks) { display: contents; }
  .text { color: var(--dp-fg); max-width: 880px; white-space: pre-line; overflow-wrap: anywhere; }
</style>
