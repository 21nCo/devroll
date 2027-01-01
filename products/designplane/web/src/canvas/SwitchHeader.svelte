<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import type { Workspace } from "../state/workspace.svelte";
  import IconButton from "../ui/IconButton.svelte";
  import { shownVariant, type FramePlan } from "./layout";

  let { ws, plan }: { ws: Workspace; plan: FramePlan } = $props();

  const slot = $derived(plan.variantSlot);
  const shown = $derived(slot ? shownVariant(slot, ws.variantChoice) : "");
  const working = $derived(ws.threads.workingFrames.has(plan.sourceId));
</script>

{#if slot}
  <span class="switch" role="group" aria-label="Variant of {slot.slot}">
    {#each slot.variants as variant (variant)}
      <Button.Root size="sm" variant="ghost" class="dp-variant-mode" aria-pressed={variant === shown} onclick={() => ws.showVariant(slot.slot, variant)}>
        <Button.Label>{variant}</Button.Label>
      </Button.Root>
    {/each}
  </span>
  <IconButton label="Compare the {slot.variants.length} variants side by side" icon="columns" onclick={() => { ws.comparing = plan.sourceId; }} />
  {#if ws.agentChat}<IconButton
    label={working ? "Pick the winner when the agent is done with this frame" : `Pick ${shown} as winner`}
    icon="trophy"
    disabled={working}
    onclick={() => ws.askChoice(plan, shown)}
  />{/if}
{/if}

<style>
  .switch {
    display: inline-flex;
    height: var(--uifn-control-size-sm);
    max-width: 100%;
    min-width: 36px;
    flex: 0 1 auto;
    overflow: auto hidden;
    scrollbar-width: none;
    gap: 2px;
    padding: 2px;
    border-radius: var(--uifn-radius-md);
    background: var(--uifn-color-surface-sunken);
  }

  .switch :global(.dp-variant-mode) {
    min-block-size: 0;
    height: 100%;
    padding-inline: var(--uifn-space-2);
    font-size: var(--uifn-typography-size-xs);
  }

  .switch :global(.dp-variant-mode[aria-pressed="true"]) {
    background: var(--uifn-color-accent-subtle);
    color: var(--uifn-color-accent-text);
  }
</style>
