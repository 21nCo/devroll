<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import type { PlaceThemeChoice } from "./plan";

  /** The colours every place is shown in. */
  let { theme, change }: { theme: PlaceThemeChoice; change: (value: PlaceThemeChoice) => void } = $props();
  const themes = [
    { value: "light", label: "Light" }, { value: "dark", label: "Dark" }, { value: "both", label: "Both" },
  ] as const;
</script>

<span class="switch" role="group" aria-label="Colours of the places">
  {#each themes as { value, label } (value)}
    <Button.Root size="sm" variant="ghost" class="dp-theme-mode" aria-pressed={theme === value} onclick={() => change(value)}>
      <Button.Label>{label}</Button.Label>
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

  .switch :global(.dp-theme-mode) {
    min-block-size: 0;
    height: 100%;
    padding-inline: var(--uifn-space-2);
    font-size: var(--uifn-typography-size-xs);
  }

  .switch :global(.dp-theme-mode[aria-pressed="true"]) {
    background: var(--uifn-color-accent-subtle);
    color: var(--uifn-color-accent-text);
  }
</style>
