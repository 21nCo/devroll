<script lang="ts">
  import { assetVersions } from "@designplane/core";
  import { Menu, type ComposedItem } from "@uifn/components-svelte/composed";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";
  import { assetType } from "./ask";
  import { shownVersion } from "./versions";

  /** The versions of one asset, as a menu beside its name. Every place of the brand shows the one that is chosen here. */
  let { ws, brand: brandId, type, plugin, label = "" }: { ws: Workspace; brand: string; type: string; plugin: string; /** Before the version, where there is room to say what it is. */ label?: string } = $props();
  const PICK = "\u0000pick";
  const brand = $derived(ws.project.places.brands.find(({ brand }) => brand.id === brandId)?.brand);
  const names = $derived(assetVersions(brand?.assets[type]));
  const shown = $derived(brand ? shownVersion(brand, type, ws.versionChoice) : null);
  const title = $derived(assetType(ws.project.places, type, plugin)?.title ?? type);
  const items = $derived<ComposedItem[]>([...names.map((name) => ({ value: name, label: name })), ...(ws.agentChat ? [{ value: PICK, label: `Pick ${shown} as the winner` }] : [])]);

  function choose(value: string) {
    if (value !== PICK) ws.showVersion(brandId, type, value);
    // The menu gives the focus back to its button first, and then the question takes it.
    else setTimeout(ws.askVersion.bind(ws, brandId, type, plugin), 50);
  }
</script>

{#if names.length > 1}
  <Menu {items} size="sm" variant="ghost" aria-label="Version of the {title}: {shown}" onSelect={choose}>
    {#snippet trigger()}{#if label}<span class="text-muted">{label}</span>{/if}<span class="truncate">{shown}</span><Icon name="caret" size={12} />{/snippet}
    {#snippet item(each: ComposedItem)}
      {#if each.value === PICK}<Icon name="trophy" /><span class="flex-1">{each.label}</span>
      {:else}<span class="inline-flex w-4 justify-center">{#if each.value === shown}<Icon name="check" size={14} />{/if}</span><span class="flex-1 pe-6">{each.label}</span>{/if}
    {/snippet}
  </Menu>
{/if}
