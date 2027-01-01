<script lang="ts">
  import { Menu, type ComposedItem } from "@uifn/components-svelte/composed";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";
  import { assetType } from "./ask";
  import { download, exportFiles, makeFiles, zipFiles } from "./files";

  /** The files of one asset, or of every asset of a brand, to save one by one or as a zip. */
  let { ws, brand, asset = null, plugin }: { ws: Workspace; brand: string; asset?: string | null; plugin?: string } = $props();
  interface FileItem extends ComposedItem { size: string; note?: string }
  const ALL = "all";
  const count = (number: number, word: string) => `${number} ${word}${number === 1 ? "" : "s"}`;
  const origin = $derived(ws.project.info?.devServerOrigin ?? null);
  const files = $derived(origin === null ? [] : exportFiles(ws.project.places, brand, ws.versionChoice, origin, asset, plugin));
  const brandName = $derived(ws.project.places.brands.find((each) => each.brand.id === brand)?.brand.name ?? "");
  const label = $derived(asset === null ? `Export every asset of ${brandName}` : `Export the ${assetType(ws.project.places, asset, plugin)?.title ?? asset}`);
  const items = $derived<FileItem[]>([
    ...(asset === null ? [] : files.map(({ path, file }) => ({ value: path, label: path.slice(path.lastIndexOf("/") + 1), size: `${file.width} × ${file.height}`, note: file.note }))),
    ...(asset === null ? [{ value: ALL, label: `All ${count(files.length, "file")} of ${count(new Set(files.map((file) => file.asset)).size, "asset")}`, size: ".zip" }]
      : files.length > 1 ? [{ value: ALL, label: `All ${files.length} files`, size: ".zip" }] : []),
  ]);
  let busy = $state(false);

  async function choose(value: string) {
    if (busy) return;
    busy = true;
    const flat = (path: string) => path.replaceAll("/", "-");
    const name = `${asset === null ? brand : `${brand}-${asset}`}.zip`;
    try {
      const made = await makeFiles(value === ALL ? files : files.filter(({ path }) => path === value));
      if (value === ALL) download(name, await zipFiles(made));
      else for (const { path, blob } of made) download(flat(path), blob);
    } catch (error) {
      ws.say(error instanceof Error ? error.message : String(error), "danger");
    } finally {
      busy = false;
    }
  }
</script>

{#if files.length > 0}
  <Menu {items} size="sm" variant="ghost" aria-label={label} onSelect={(value: string) => void choose(value)}>
    {#snippet trigger()}<Icon name={busy ? "spinner" : "download"} spin={busy} /><span>Export</span><Icon name="caret" size={12} />{/snippet}
    {#snippet item(entry: FileItem)}
      <span class="flex-1 pe-6">{entry.label}{#if entry.note}<span class="ps-2 text-xs text-muted">{entry.note}</span>{/if}</span><span class="text-xs text-muted tabular-nums">{entry.size}</span>
    {/snippet}
  </Menu>
{/if}
