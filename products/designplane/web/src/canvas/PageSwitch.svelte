<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import { PAGE_VIEWS, type PageView } from "./pages";

  let { view, select }: { view: PageView; select: (view: PageView) => void } = $props();
</script>

<span class="switch" role="group" aria-label="What to show of this page">
  {#each PAGE_VIEWS as option (option.value)}
    <Button.Root size="sm" variant="ghost" class="dp-page-mode" aria-pressed={view === option.value} onclick={() => select(option.value)}>
      <Button.Label>{option.label}</Button.Label>
    </Button.Root>
  {/each}
</span>

<style>
  .switch {
    display: inline-flex;
    flex: none;
    align-items: stretch;
    gap: 2px;
    height: var(--uifn-control-size-sm);
    padding: 2px;
    border-radius: var(--uifn-radius-md);
    background: var(--uifn-color-surface-sunken);
  }

  .switch :global(.dp-page-mode) {
    min-block-size: 0;
    height: 100%;
    padding-inline: var(--uifn-space-2);
    font-size: var(--uifn-typography-size-xs);
  }

  .switch :global(.dp-page-mode[aria-pressed="true"]) {
    background: var(--uifn-color-accent-subtle);
    color: var(--uifn-color-accent-text);
  }
</style>
