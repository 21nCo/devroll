<script lang="ts">
  import Icon from "../../shell/Icon.svelte";
  import { anchorId, directionIcon, directionWord, getRenderContext, goodness, type ListBlock } from "../model";
  import ReportLink from "./ReportLink.svelte";
  import RichText from "./RichText.svelte";

  let { block, from }: { block: ListBlock; from: string } = $props();
  const context = getRenderContext();
  const controls = $derived(context?.receiptControls);
  const lineLabel = $props.id();
</script>

<section class="panel style-{block.style}" id={block.id === undefined ? undefined : anchorId(from, block.id)} data-block="list" aria-label={block.title}>
  {#if block.title}
    <div class="eyebrow">{block.title}{#if block.style === "attention" && block.items.length}{" "}<span class="faint">{block.items.length}</span>{/if}</div>
  {/if}
  {#if block.items.length}
    <ul>
      {#each block.items as line, index (line.id ?? index)}
        <li class="sm tone-{line.tone ?? 'none'}" id={line.id === undefined ? undefined : anchorId(from, line.id)}>
          {#if block.style === "changes"}
            <span class="mark change {goodness(line.good)}"><Icon name={directionIcon(line.dir)} size={12} label={directionWord(line.dir)} /></span>
          {:else if block.style === "attention"}
            <span class="mark bar" aria-hidden="true"></span>
          {:else}
            <span class="mark dot" aria-hidden="true"></span>
          {/if}
          <div class="text">
            <span id={`${lineLabel}-${index}`}><RichText text={line.text} {from} />{#if line.link} <ReportLink link={line.link} {from} cls="more xs" affordance>{line.link.url === undefined ? "Open" : "Link"} <Icon name="arrowRight" size={10} /></ReportLink>{/if}</span>
            {#if block.style === "attention" && line.id !== undefined && controls}
              {@const id = line.id}
              {@const asked = controls.receipt?.decisionAsked.some((ask) => ask.line === id)}
              <button
                type="button"
                class="btn ghost xs ask"
                disabled={controls.locked}
                aria-disabled={controls.busy || undefined}
                aria-describedby={`${lineLabel}-${index}`}
                data-report-ask
                onclick={() => controls?.onchange({ type: asked ? "withdraw-decision-ask" : "ask-decision", itemId: from, line: id })}
              ><Icon name="chat" size={11} /> {asked ? "Withdraw decision ask" : "Ask for a decision"}</button>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="sm muted">{block.empty ?? "Nothing here."}</p>
  {/if}
</section>

<style>
  .panel { display: grid; gap: 7px; align-content: start; padding: 11px 13px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-surface); min-width: 0; }
  .panel.style-attention { background: var(--dp-card); }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  li { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 9px; align-items: start; color: var(--dp-fg); scroll-margin-top: 80px; }
  .text { min-width: 0; overflow-wrap: anywhere; }
  .change { display: grid; place-items: center; width: 18px; height: 18px; border-radius: 5px; background: var(--dp-sunken); margin-top: 1px; color: var(--dp-muted); }
  .change.good { background: var(--dp-ok-soft); color: var(--dp-ok-text); }
  .change.bad { background: var(--dp-danger-soft); color: var(--dp-danger-text); }
  .bar { width: 3px; align-self: stretch; border-radius: 2px; background: var(--dp-accent); }
  .tone-danger .bar { background: var(--dp-danger); }
  .tone-warn .bar { background: var(--dp-warn); }
  .tone-ok .bar { background: var(--dp-ok); }
  .dot { width: 5px; height: 5px; margin-top: 8px; border-radius: 50%; background: var(--dp-faint); }
  .text :global(.more) { display: inline-flex; align-items: center; gap: 2px; margin-left: 4px; white-space: nowrap; }
  .ask { margin-left: 4px; }
</style>
