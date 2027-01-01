<script lang="ts">
  import type { MessageContext } from "@devroll/iteration";
  import { threadTitle } from "@devroll/iteration/ui";
  import { Button } from "@uifn/components-svelte/button";
  import { anchorFrameId, anchorTileId } from "../canvas/comment";
  import type { Workspace } from "../state/workspace.svelte";
  import ElementPicture from "./ElementPicture.svelte";

  let { ws, context }: { ws: Workspace; context: MessageContext } = $props();

  const frame = $derived(context.surface?.frameId);
  const tile = $derived(typeof context.surface?.tileId === "string" ? context.surface.tileId.split("@")[0] : undefined);
  const threads = $derived(ws.threads.threads.filter((thread) => thread.kind === "comment" && thread.status !== "archived" && (
    frame ? anchorFrameId(thread) === frame : tile !== undefined && anchorTileId(thread)?.split("@")[0] === tile
  )));
</script>

{#if threads.length}
  <section aria-label="Earlier comments" class="flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-3">
    <h3 class="m-0 text-xs font-semibold text-muted">Earlier</h3>
    {#each threads as thread (thread.id)}
      <Button.Root size="sm" variant="ghost" class="earlier"
        disabled={ws.commentSending || ws.commentText.trim() !== ""}
        title={ws.commentText.trim() !== "" ? "Send or cancel your comment first" : undefined}
        onclick={() => { ws.cancelComment(); ws.openThread(thread.id); }}
      >
        <ElementPicture {ws} {thread} />
        <span class="min-w-0">
          <span class="block truncate">{threadTitle(thread)}</span>
          {#if thread.status === "done"}<span class="text-xs text-muted">Done</span>
          {:else if thread.status === "needs-info" || thread.messages.at(-1)?.author.kind === "agent"}<span class="text-xs text-accent-text">Needs your answer</span>{/if}
        </span>
      </Button.Root>
    {/each}
  </section>
{/if}

<style>
  :global(.earlier.uifn-button) {
    min-height: 64px;
    flex: none;
    justify-content: start;
    text-align: start;
  }
</style>
