<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import { Menu, type ComposedItem } from "@uifn/components-svelte/composed";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";
  import IconButton from "../ui/IconButton.svelte";
  import Tip from "../ui/Tip.svelte";
  import SwitchHeader from "./SwitchHeader.svelte";
  import type { FrameBox } from "./layout";

  let { ws, box }: { ws: Workspace; box: FrameBox } = $props();

  const compact = $derived(ws.canvas.viewport.width <= 460);
  const plan = $derived(box.plan);
  const widest = $derived(plan.rows[0]?.at(-1));
  const warnings = $derived(plan.frame?.warnings ?? []);
  const actions: ComposedItem[] = $derived([
    ...(plan.move ? [
      { value: "up", label: "Move up", disabled: !plan.move.up },
      { value: "down", label: "Move down", disabled: !plan.move.down },
    ] : []),
    { value: "hide", label: plan.frame ? "Hide this frame" : plan.screen ? "Hide the whole screen" : "Hide this live page" },
  ]);

  function act(value: string) {
    if (value === "hide") void ws.hide(plan.sourceId);
    else void ws.moveFrame(plan.sourceId, value === "up" ? -1 : 1);
  }

  const working = $derived(plan.frame !== null && ws.threads.workingFrames.has(plan.frame.id));
</script>

<div class="frame-header"
  style:top="{box.y}px"
  style:height="{box.headerHeight}px"
  style:left={compact ? `${(8 - ws.canvas.view.x) / ws.canvas.view.zoom}px` : undefined}
>
  <div class="inner" class:compact style:max-width={compact ? `${ws.canvas.viewport.width - 16}px` : undefined}>
    {#if plan.frame}
      <h3 class="title">{plan.frame.name}</h3>
    {:else if plan.screen}
      <h3 class="title">Whole screen</h3>
      <span class="note tabular-nums">{plan.screen.frameCount} frames, top to bottom</span>
    {:else if plan.route}
      <h3 class="title" class:mono={!plan.route.title || plan.route.title === plan.route.urlPath}>{plan.route.title || plan.route.urlPath}</h3>
      {#if plan.route.title && plan.route.title !== plan.route.urlPath}<span class="path">{plan.route.urlPath}</span>{/if}
    {:else if plan.place}
      <h3 class="title">{plan.place.title}</h3>
    {/if}

    {#if working}
      <span class="chip accent" role="status"><Icon name="spinner" size={12} spin /> Agent working</span>
    {/if}

    {#if warnings.length > 0}
      <Tip class="dp-plain-trigger" aria-label="{warnings.length} {warnings.length === 1 ? 'warning' : 'warnings'} for this frame">
        <span class="chip warning tabular-nums"><Icon name="warning" size={12} /> {warnings.length}</span>
        {#snippet tip()}
          {#each warnings as warning, index (index)}
            <p class="m-0">{warning}</p>
          {/each}
        {/snippet}
      </Tip>
    {/if}

    {#if plan.variantSlot}<SwitchHeader {ws} {plan} />{/if}

    {#if widest && !plan.place}
      <IconButton label="Full width · {widest.name}" icon="expand" onclick={() => ws.openFullWidth(widest)} />
    {/if}
    {#if plan.moreCount > 0}
      <Button.Root size="sm" variant="ghost" onclick={() => ws.setFocus(plan.sourceId)}>
        <Button.Label>+{plan.moreCount} more</Button.Label>
      </Button.Root>
    {/if}
    {#if !plan.place}
      <Menu items={actions} size="sm" variant="ghost" aria-label="More for {plan.frame?.name ?? (plan.screen ? 'the whole screen' : 'this live page')}" onSelect={act}>
        {#snippet trigger()}<Icon name="more" />{/snippet}
      </Menu>
    {/if}
    {#if plan.frame && !compact}<span class="path">{plan.frame.filePath}</span>{/if}
  </div>
</div>

<style>
  .frame-header {
    position: absolute;
    inset-inline-start: 0;
  }

  .inner {
    position: absolute;
    inset-inline-start: 0;
    inset-block-end: var(--uifn-space-1);
    display: flex;
    height: var(--uifn-space-8);
    align-items: center;
    gap: var(--uifn-space-2);
    transform: scale(var(--inv-zoom));
    transform-origin: 0 100%;
    white-space: nowrap;
  }

  .inner.compact { gap: var(--uifn-space-1); }

  .inner.compact .title,
  .inner.compact .note,
  .inner.compact .path { overflow: hidden; text-overflow: ellipsis; }

  .title {
    margin: 0;
    color: var(--uifn-color-text-primary);
    font-size: var(--uifn-typography-size-sm);
    font-weight: var(--uifn-typography-weight-semibold);
  }

  .title.mono {
    font-family: var(--uifn-typography-family-mono);
  }

  .path {
    color: var(--uifn-color-text-muted);
    font-family: var(--uifn-typography-family-mono);
    font-size: var(--uifn-typography-size-xs);
  }

  .note {
    color: var(--uifn-color-text-muted);
    font-size: var(--uifn-typography-size-xs);
  }

  .inner :global([data-uifn-part="trigger"][aria-label^="More for "]) {
    inline-size: var(--uifn-control-size-sm);
    justify-content: center;
    padding: 0;
    color: var(--uifn-color-text-muted);
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: var(--uifn-space-1);
    padding: 0 var(--uifn-space-2);
    border: 1px solid var(--uifn-color-border-default);
    border-radius: var(--uifn-radius-full);
    color: var(--uifn-color-text-muted);
    font-size: var(--uifn-typography-size-xs);
    line-height: var(--uifn-space-5);
  }

  .chip.accent {
    border-color: var(--uifn-color-accent-border);
    background: var(--uifn-color-accent-subtle);
    color: var(--uifn-color-accent-text);
  }

  .chip.warning {
    border-color: var(--uifn-color-warning-border);
    background: var(--uifn-color-warning-subtle);
    color: var(--uifn-color-text-primary);
  }
</style>
