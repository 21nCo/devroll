<script lang="ts">
  import type { CheckResult, PlacesInfo } from "@designplane/core";
  import { Button } from "@uifn/components-svelte/button";
  import type { Workspace } from "../state/workspace.svelte";
  import IconButton from "../ui/IconButton.svelte";
  import { isHidden } from "./layout";

  let { ws, result, places, error, busy, refresh, close }: {
    ws: Workspace;
    result: CheckResult | null;
    /** What is wrong with the plugins, and with the brands they show. */
    places: PlacesInfo["problems"];
    error: string | null;
    busy: boolean;
    refresh: () => Promise<void>;
    close: () => void;
  } = $props();

  const issues = $derived(result?.problems ?? []);
  const count = $derived(issues.length + places.length);
  const frames = $derived(new Map(ws.project.frames.map((frame) => [frame.filePath, frame])));
  let selectedFile = $state<string | null>(null);
  let listHeight = $state(0);
  const dockClearance = 76;

  const mark = $derived.by(() => {
    if (selectedFile === null || !issues.some(({ filePath }) => filePath === selectedFile)) return null;
    const frame = frames.get(selectedFile);
    const box = ws.layout.frames.find(({ plan }) => plan.sourceId === frame?.id);
    if (!box) return null;
    const { x, y, zoom } = ws.canvas.view;
    return {
      left: x + box.x * zoom - 8,
      top: y + (box.y + box.headerHeight) * zoom,
      width: box.width * zoom + 16,
      height: (box.height - box.headerHeight) * zoom + 8,
    };
  });

  async function show(id: string, file: string) {
    if (isHidden(ws.project.layout, id) && !(await ws.unhide(id))) return;
    selectedFile = file;
    ws.reveal(id, listHeight + dockClearance);
  }
</script>

<div class="z-canvas-hud pointer-events-none absolute inset-0 overflow-hidden" data-canvas-control>
  {#if mark}
    <div class="mark" style:left="{mark.left}px" style:top="{mark.top}px" style:width="{mark.width}px" style:height="{mark.height}px"></div>
  {/if}
  <section bind:clientHeight={listHeight} class="list pointer-events-auto" aria-label="What the check found" aria-busy={busy}>
    <header class="flex items-center gap-1 ps-2">
      <h2 class="m-0 me-auto text-sm font-semibold tabular-nums text-fg">
        {result ? count === 0 ? "Nothing to fix" : `${count} to fix` : error ? "The check could not run" : "Checking the project"}
      </h2>
      <IconButton label="Check again" icon="reload" disabled={busy} onclick={() => void refresh()} />
      <IconButton label="Close the list" icon="x" onclick={close} />
    </header>
    {#if error}<p class="m-0 px-2 py-1 text-sm text-danger" role="alert">{error}</p>{/if}
    <div class="flex min-h-0 flex-col gap-1 overflow-y-auto">
      {#each issues as issue}
        {@const file = issue.filePath}
        {@const frame = file === null ? undefined : frames.get(file)}
        {#snippet words()}
          <span class="flex min-w-0 flex-1 flex-col gap-1 text-start text-sm font-normal text-fg">
            <span class="font-semibold">{frame?.name ?? "Not on the canvas"}</span>
            <span>{issue.message}</span>
            {#if file}<span class="font-mono text-xs break-all text-muted">{file}</span>{/if}
          </span>
        {/snippet}
        {#if frame && file !== null}
          <Button.Root size="sm" variant="ghost" class="problem" data-problem-code={issue.code} data-here={file === selectedFile || undefined} onclick={() => void show(frame.id, file)}>
            {@render words()}
            <span class="shrink-0 text-accent-text">{isHidden(ws.project.layout, frame.id) ? "Unhide and show" : "Show"}</span>
          </Button.Root>
        {:else}
          <div class="flex shrink-0 border border-transparent p-2" data-problem-code={issue.code}>{@render words()}</div>
        {/if}
      {:else}
        {#if result && places.length === 0}<p class="m-0 p-2 text-sm text-muted">Every slot has one variant and every frame imports only what works in a frame.</p>{/if}
      {/each}
      {#each places as { plugin, message }}
        <div class="flex shrink-0 flex-col gap-1 border border-transparent p-2 text-sm text-fg">
          <span class="font-semibold">{plugin === null ? "Brands and pictures" : `Plugin ${plugin}`}</span>
          <span>{message}</span>
        </div>
      {/each}
    </div>
  </section>
</div>

<style>
  .mark {
    position: absolute;
    border: 3px solid var(--uifn-color-warning-solid);
    border-radius: var(--uifn-radius-md);
  }

  .list {
    position: absolute;
    inset-inline: var(--uifn-space-3);
    inset-block-end: calc(var(--uifn-space-12) + var(--uifn-space-5));
    display: flex;
    max-width: calc(var(--uifn-space-12) * 10);
    max-height: 46%;
    flex-direction: column;
    margin-inline: auto;
    padding: var(--uifn-space-1);
    border: 1px solid var(--uifn-color-border-default);
    border-radius: var(--uifn-radius-xl);
    background: var(--uifn-color-surface-raised);
    box-shadow: var(--uifn-elevation-shadow-lg);
  }

  .list :global(.problem) {
    width: 100%;
    height: auto;
    flex: none;
    justify-content: flex-start;
    gap: var(--uifn-space-3);
    padding: var(--uifn-space-2);
    white-space: normal;
  }

  .list :global(.problem[data-here]) { background: var(--uifn-color-warning-subtle); }
</style>
