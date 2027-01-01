<script lang="ts">
  import { Menu, type ComposedItem } from "@uifn/components-svelte/composed";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";
  import { missingAssets } from "./ask";

  /** What a brand still lacks. Choosing one asks an agent to make it. */
  let { ws, brand: brandId }: { ws: Workspace; brand: string } = $props();
  interface MissingItem extends ComposedItem { size: string; plugin: string }
  const brand = $derived(ws.project.places.brands.find(({ brand }) => brand.id === brandId)?.brand);
  const items = $derived((brand ? missingAssets(ws.project.places, brand) : [])
    .map((type): MissingItem => ({ value: type.id, label: type.title, size: `${type.width} × ${type.height}`, plugin: type.plugin })));

  function ask(type: string): void {
    const item = items.find(({ value }) => value === type);
    if (item) void ws.askForAsset(brandId, type, item.plugin);
  }
</script>

{#if items.length > 0}
  <Menu {items} size="sm" variant="ghost" aria-label="Assets that are not made yet" onSelect={ask}>
    {#snippet trigger()}<Icon name="plus" /><span class="tabular-nums">{items.length} not made yet</span><Icon name="caret" size={12} />{/snippet}
    {#snippet item(entry: MissingItem)}
      <span class="flex-1 pe-6">Ask for the {entry.label}</span><span class="text-xs text-muted tabular-nums">{entry.size}</span>
    {/snippet}
  </Menu>
{/if}
