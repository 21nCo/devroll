<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";
  import Kbd from "../ui/Kbd.svelte";

  let { ws }: { ws: Workspace } = $props();

  const focused = $derived(ws.focusId === null ? null : ws.plan.flatMap(({ frames }) => frames).find(({ sourceId }) => sourceId === ws.focusId) ?? null);
</script>

<div class="z-canvas-hud pointer-events-none absolute inset-x-0 top-3 flex flex-col items-center gap-2" data-canvas-control>
  {#if ws.commentMode}
    <div class="pointer-events-auto flex items-center gap-3 rounded-lg border border-line bg-raised py-1 ps-3 pe-1 text-sm text-fg shadow-md" role="status">
      <span class="text-accent-text"><Icon name="cursor" /></span>
      <span>{ws.picking === "select" ? "Click an element to add it to your message" : "Click an element in any tile to comment on it"}</span>
      <Button.Root size="sm" variant="ghost" onclick={() => ws.setCommentMode(false)}>
        <Button.Label>Done</Button.Label>
        <Kbd keys={["Esc"]} />
      </Button.Root>
    </div>
  {/if}
  {#if ws.focusId !== null && ws.fullVisit === null}
    <div class="pointer-events-auto flex items-center gap-3 rounded-lg border border-line bg-raised py-1 ps-1 pe-3 text-sm text-fg shadow-md">
      <Button.Root size="sm" variant="ghost" onclick={() => ws.setFocus(null)}>
        <Button.Icon><Icon name="arrowLeft" /></Button.Icon>
        <Button.Label>All frames</Button.Label>
      </Button.Root>
      <span>Every tile of <strong class="font-semibold">{focused?.frame?.id ?? focused?.route?.urlPath ?? (focused?.screen ? `${focused.screen.title} (whole screen)` : ws.focusId)}</strong></span>
    </div>
  {/if}
</div>

<div class="z-canvas-hud pointer-events-none absolute inset-x-3 bottom-18 flex justify-center" data-canvas-control>
  <div aria-live="polite" class="pointer-events-auto">
    {#if ws.notice}
      <p
        class={["m-0 max-w-120 rounded-lg border px-3 py-2 text-sm shadow-md", ws.notice.tone === "danger" ? "border-danger bg-danger-soft text-fg" : "border-line bg-raised text-fg"]}
      >{ws.notice.text}</p>
    {/if}
  </div>
</div>
