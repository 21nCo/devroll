<script lang="ts">
  import Icon from "../../shell/Icon.svelte";
  import { anchorId, type ChecklistBlock } from "../model";
  import ReportLink from "./ReportLink.svelte";
  import RichText from "./RichText.svelte";

  let { block, from }: { block: ChecklistBlock; from: string } = $props();
  const done = $derived(block.items.filter((entry) => entry.done).length);
</script>

<section class="panel" id={block.id === undefined ? undefined : anchorId(from, block.id)} data-block="checklist" aria-label={block.title}>
  <div class="eyebrow">{block.title} <span class="faint">{done}/{block.items.length}</span></div>
  <ul>
    {#each block.items as entry, index (index)}
      <li class="sm" class:done={entry.done}>
        <span class="box">{#if entry.done}<Icon name="check" size={11} />{/if}</span>
        <span class="sr">{entry.done ? "Done:" : "Not done:"}</span>
        <span class="text"><RichText text={entry.text} {from} />{#if entry.note}<span class="xs muted note">· {entry.note}</span>{/if}{#if entry.link} <ReportLink link={entry.link} {from} cls="more xs" affordance>{entry.link.url === undefined ? "Open" : "Link"} <Icon name="arrowRight" size={10} /></ReportLink>{/if}</span>
      </li>
    {/each}
  </ul>
</section>

<style>
  .panel { display: grid; gap: 7px; align-content: start; padding: 11px 13px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-surface); min-width: 0; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  li { display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 9px; align-items: start; color: var(--dp-fg); }
  .box { display: grid; place-items: center; width: 16px; height: 16px; margin-top: 2px; border-radius: 4px; border: 1.5px solid var(--dp-border-strong); background: var(--dp-card); color: var(--dp-on-fill); }
  .done .box { background: var(--dp-ok); border-color: var(--dp-ok); }
  .done .text { color: var(--dp-muted); }
  .text { min-width: 0; overflow-wrap: anywhere; }
  .note { margin-left: 5px; }
  .text :global(.more) { display: inline-flex; align-items: center; gap: 2px; margin-left: 4px; white-space: nowrap; }
  .sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
</style>
