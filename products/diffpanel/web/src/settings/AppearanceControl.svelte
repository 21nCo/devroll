<script lang="ts">
  import Icon from "../shell/Icon.svelte";
  import type { IconName } from "../shell/icons";
  import { APPEARANCES, type Appearance } from "../theme/appearance";
  import type { AppearanceSetting } from "./appearance.svelte";

  let { appearance, compact = false, vertical = false }: {
    appearance: AppearanceSetting;
    /** Icons only: each choice keeps its name for screen readers and as a tooltip. */
    compact?: boolean;
    vertical?: boolean;
  } = $props();

  const name = $props.id();
  const choices: Record<Appearance, { label: string; icon: IconName }> = {
    system: { label: "System", icon: "monitor" },
    light: { label: "Light", icon: "sun" },
    dark: { label: "Dark", icon: "moon" },
  };
</script>

<div class="seg" class:compact class:vertical role="radiogroup" aria-label="Appearance">
  {#each APPEARANCES as id (id)}
    <label title={compact ? choices[id].label : undefined}>
      <input type="radio" {name} value={id} checked={appearance.value === id} aria-label={compact ? choices[id].label : undefined}
        onchange={() => appearance.set(id)} />
      <Icon name={choices[id].icon} size={compact ? 13 : 14} />
      {#if !compact}{choices[id].label}{/if}
    </label>
  {/each}
</div>

<style>
  .seg { display: inline-flex; justify-self: start; gap: 2px; padding: 2px; border-radius: 8px; background: var(--dp-sunken); }
  .seg label {
    position: relative; display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border-radius: 6px;
    color: var(--dp-muted); font-size: var(--dp-text-xs); white-space: nowrap; cursor: pointer;
  }
  .seg.compact label { height: 22px; padding: 0 8px; }
  .seg.vertical { flex-direction: column; }
  .seg label:hover { color: var(--dp-strong); }
  .seg label:has(:checked) { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .seg label:has(:focus-visible) { outline: 2px solid var(--dp-accent); }
  .seg input { position: absolute; inset: 0; margin: 0; opacity: 0; cursor: pointer; }
</style>
