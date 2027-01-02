<script lang="ts">
  import type { CheckResult } from "@designplane/core";
  import { Button } from "@uifn/components-svelte/button";
  import type { PickTool, Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";
  import IconButton from "../ui/IconButton.svelte";
  import ProblemList from "./ProblemList.svelte";

  let { ws, hasPages, strip = false }: {
    ws: Workspace;
    hasPages: boolean;
    /** Stands under the viewer's page, in a row of its own, and covers nothing. */
    strip?: boolean;
  } = $props();
  const compact = $derived(ws.canvas.viewport.width < 560);
  const tools = [
    { tool: "comment", label: "Comment", icon: "comment", hint: "Comment on an element (C)" },
    { tool: "select", label: "Select", icon: "select", hint: "Add an element to your message in the panel (S)" },
  ] as const;

  let result = $state.raw<CheckResult | null>(null);
  let error = $state<string | null>(null);
  let busy = $state(false);
  let open = $state(false);
  let request = 0;
  // The check says some of what is wrong with assets.json too.
  const placeProblems = $derived(ws.project.places.problems.filter(({ message }) => !result?.problems.some((problem) => problem.message === message)));
  const count = $derived(result === null ? null : result.problems.length + placeProblems.length);
  const zoom = $derived(Math.round(ws.canvas.view.zoom * 100));
  const label = $derived(count === null ? "Check" : count === 0 ? "Nothing to fix" : `${count} to fix`);

  async function refresh() {
    const current = ++request;
    busy = true;
    error = null;
    try {
      const checked = await ws.check();
      if (current === request) result = checked;
    } catch (cause) {
      if (current === request) error = cause instanceof Error ? cause.message : "The check could not run.";
    } finally {
      if (current === request) busy = false;
    }
  }

  $effect(() => {
    if (!hasPages) return;
    // The daemon reads the files on disk, including changes to frames and variants made by an agent.
    void [ws.project.frames, ws.project.layout, ws.project.places, ws.tiles.frameSlots, ws.threads.working];
    const timer = setTimeout(() => void refresh(), 400);
    return () => clearTimeout(timer);
  });

  function toggleProblems() {
    open = !open;
    if (open && (result === null || error !== null) && !busy) void refresh();
  }

  function pick(tool: PickTool) {
    ws.setPicking(ws.picking === tool ? null : tool);
  }
</script>

{#if open && hasPages && ws.fullVisit === null}
  <ProblemList {ws} {result} places={placeProblems} {error} {busy} {refresh} close={() => { open = false; }} />
{/if}

<div class={["flex justify-center", strip ? "px-3 py-2" : "z-canvas-hud pointer-events-none absolute inset-x-3 bottom-4"]} data-canvas-control>
  <div class="pointer-events-auto flex max-w-full items-center gap-1 rounded-xl border border-line bg-raised p-1 shadow-lg" role="toolbar" aria-label="Canvas tools">
    {#if hasPages || strip}
      {#each tools.filter(({ tool }) => ws.agentChat || tool === "comment") as { tool, label: name, icon, hint } (tool)}
        <Button.Root size="sm" variant={ws.picking === tool ? "primary" : "ghost"} aria-pressed={ws.picking === tool} aria-label={name} title={hint} onclick={() => pick(tool)}>
          <Button.Icon><Icon name={icon} /></Button.Icon>
          {#if !compact}<Button.Label>{name}</Button.Label>{/if}
        </Button.Root>
      {/each}
      {#if ws.fullVisit === null && !strip}
        <span class="rule" aria-hidden="true"></span>
        {#if !compact}<Button.Root size="sm" variant="ghost" aria-label="Zoom out" onclick={() => ws.zoomStep(-1)}><Button.Label>−</Button.Label></Button.Root>{/if}
        <!-- Reserve a digit (0.6em) around the zoom button until it reaches 100%. -->
        <Button.Root size="sm" variant="ghost" class="tabular-nums {zoom < 100 ? 'mx-[0.3em]' : ''}" aria-label="Zoom" title="Zoom to 100% (Shift 0)" onclick={() => ws.actualSize()}><Button.Label>{zoom}%</Button.Label></Button.Root>
        {#if !compact}<Button.Root size="sm" variant="ghost" aria-label="Zoom in" onclick={() => ws.zoomStep(1)}><Button.Label>+</Button.Label></Button.Root>{/if}
        <Button.Root size="sm" variant="ghost" title="Fit every tile (Shift 1)" onclick={() => ws.fitAll()}><Button.Label>Fit</Button.Label></Button.Root>
        <span class="rule" aria-hidden="true"></span>
        <!-- Reserve a digit after the check button while the count has one digit. -->
        <Button.Root size="sm" variant={open ? "secondary" : "ghost"} class="tabular-nums {count && count < 10 ? 'me-[0.6em]' : ''}" aria-pressed={open} aria-label={label} onclick={toggleProblems}>
          <Button.Icon><span class={["inline-flex", count === null ? "" : count > 0 ? "text-warning" : "text-success"]}><Icon name={count === null ? "checks" : count > 0 ? "warning" : "check"} /></span></Button.Icon>
          {#if !compact || count}<Button.Label>{compact ? count : label}</Button.Label>{/if}
        </Button.Root>
      {/if}
    {/if}
    <IconButton label={ws.fullView ? "Exit full view" : "Full view"} icon={ws.fullView ? "fullOff" : "full"} pressed={ws.fullView} onclick={() => ws.setFullView(!ws.fullView)} />
    {#if ws.fullView}<IconButton label={ws.agentChat ? "Toggle chat sheet" : "Toggle comments sheet"} icon="panel" pressed={ws.fullPanelOpen} onclick={() => ws.togglePanel()} />{/if}
  </div>
</div>

<style>
  .rule {
    width: 1px;
    height: var(--uifn-space-4);
    flex: none;
    margin-inline: var(--uifn-space-1);
    background: var(--uifn-color-border-default);
  }
</style>
