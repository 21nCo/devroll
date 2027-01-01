<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import { Textarea } from "@uifn/components-svelte/textarea";
  import type { MessageContext } from "@devroll/iteration";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";

  let { ws, draft }: { ws: Workspace; draft: MessageContext } = $props();

  const WIDTH = 300;
  const GAP = 12;
  /** The tools lie over the canvas; in the viewer they have a row of their own. */
  const DOCK = $derived(ws.viewerStage ? 0 : 72);
  let box = $state<HTMLElement>();
  let height = $state(126);
  const viewport = $derived(ws.viewerStage?.size ?? ws.canvas.viewport);
  const available = $derived(ws.fullView && ws.fullPanelOpen ? Math.max(0, viewport.width - ws.panelWidth - GAP) : viewport.width);
  const width = $derived(Math.min(WIDTH, Math.max(0, available - GAP * 2)));
  const outside = $derived(!ws.agentChat || ws.threads.recipient === "outside");
  const recipient = $derived(outside ? ws.threads.listening[0]?.name ?? "Outside agent" : ws.threads.newMessageName);

  const target = $derived.by(() => {
    const id = draft.surface?.tileId;
    const tile = ws.tile(typeof id === "string" ? id : null);
    const box = draft.target?.boundingBox;
    if (!tile || !box) return null;
    const full = ws.fullVisit !== null;
    const view = full ? { x: 0, y: 0, zoom: 1 } : ws.viewerStage ? { x: -ws.viewerStage.scroll.x, y: -ws.viewerStage.scroll.y, zoom: 1 } : ws.canvas.view;
    const scroll = full ? ws.fullScroll[tile.spec.id] : undefined;
    return {
      left: view.x + (tile.x + box.x - (scroll?.x ?? 0)) * view.zoom,
      top: view.y + (tile.y + tile.headerHeight + box.y - (scroll?.y ?? 0)) * view.zoom,
      width: box.width * view.zoom,
      height: box.height * view.zoom,
    };
  });

  const position = $derived.by(() => {
    const right = Math.max(GAP, available - width - GAP);
    const bottom = Math.max(GAP, viewport.height - height - DOCK);
    if (!target) return { left: right, top: GAP };
    const after = target.left + target.width + GAP;
    const before = target.left - width - GAP;
    const beside = after <= right ? after : before >= GAP ? before : null;
    return {
      left: Math.min(right, Math.max(GAP, beside ?? target.left)),
      top: Math.min(bottom, Math.max(GAP, beside === null ? target.top + target.height + GAP : target.top)),
    };
  });

  $effect(() => {
    void draft;
    box?.querySelector("textarea")?.focus({ preventScroll: true });
  });

  function keydown(event: KeyboardEvent) {
    if (event.isComposing || event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    void ws.sendComment();
  }

  function pressed(event: PointerEvent) {
    if (ws.commentText.trim() === "" && event.target instanceof Node && !box?.contains(event.target)) ws.cancelComment();
  }
</script>

<svelte:window onpointerdown={pressed} />

<div class="z-canvas-hud pointer-events-none absolute inset-0 overflow-hidden" data-canvas-control>
  <section
    bind:this={box}
    bind:offsetHeight={height}
    class="box pointer-events-auto"
    data-comment-box
    aria-label="Comment on this element"
    style:left="{position.left}px"
    style:top="{position.top}px"
    style:width="{width}px"
  >
    <Textarea.Root
      size="sm"
      rows={3}
      aria-label="Comment"
      placeholder="What should change?"
      value={ws.commentText}
      disabled={ws.commentSending}
      oninput={(event: Event) => { ws.commentText = (event.currentTarget as HTMLTextAreaElement).value; }}
      onkeydown={keydown}
    />
    {#if ws.commentError}<p class="m-0 text-xs text-danger" role="alert">{ws.commentError}</p>{/if}
    <div class="actions">
      <span class="recipient" title={recipient}>
        <Icon name={outside ? "terminal" : "robot"} size={13} />
        <span>{recipient}</span>
      </span>
      <Button.Root size="sm" variant="ghost" disabled={ws.commentSending} onclick={() => ws.cancelComment()}><Button.Label>Cancel</Button.Label></Button.Root>
      <Button.Root size="sm" variant="primary" disabled={ws.commentSending || ws.commentText.trim() === ""} onclick={() => void ws.sendComment()}>
        <Button.Label>{ws.commentSending ? "Sending…" : "Send"}</Button.Label>
      </Button.Root>
    </div>
  </section>
</div>

<style>
  .box {
    position: absolute;
    display: grid;
    gap: var(--uifn-space-2);
    padding: var(--uifn-space-2);
    border: 1px solid var(--uifn-color-border-default);
    border-radius: var(--uifn-radius-xl);
    background: var(--uifn-color-surface-raised);
    box-shadow: var(--uifn-elevation-shadow-lg);
    cursor: default;
  }

  .actions {
    display: flex;
    align-items: center;
    gap: var(--uifn-space-1);
  }

  .recipient {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: var(--uifn-space-1);
    margin-inline-end: auto;
    padding-inline: var(--uifn-space-2);
    border-radius: var(--uifn-radius-full);
    background: var(--uifn-color-accent-subtle);
    color: var(--uifn-color-accent-text);
    font-size: var(--uifn-typography-size-xs);
  }

  .recipient span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
