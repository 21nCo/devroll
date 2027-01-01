<script lang="ts">
  import type { Snippet } from "svelte";
  import type { PlaceThemeChoice } from "./plan";
  import ThemeSwitch from "./ThemeSwitch.svelte";

  let { name, theme, change, actions }: {
    name: string; theme: PlaceThemeChoice; change: (value: PlaceThemeChoice) => void; actions?: Snippet;
  } = $props();
</script>

<h2>{name}</h2>
<ThemeSwitch {theme} {change} />
{@render actions?.()}

<style>
  h2 {
    margin: 0;
    color: var(--uifn-color-text-primary);
    font-size: var(--uifn-typography-size-lg);
    font-weight: var(--uifn-typography-weight-semibold);
  }
</style>
