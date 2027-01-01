<script lang="ts">
  import type { Thread } from "@devroll/iteration";
  import { Button } from "@uifn/components-svelte/button";
  import type { Workspace } from "../state/workspace.svelte";
  import { canvasUndoMessage } from "./result";

  let { ws, thread, close, message = $bindable("") }: {
    ws: Workspace; thread: Thread; close: (turnId: string) => void; message?: string;
  } = $props();

  let busy = $state<"keep" | "undo" | null>(null);
  /** The files the last undo asked about. */
  let asked: readonly string[] = [];
  let next = $state<"ambiguous" | "chat" | "retry" | null>(null);

  async function keep() {
    // The next result can take this one's place before the answer arrives.
    const turnId = thread.lastTurnId;
    if (!turnId) return;
    busy = "keep";
    try {
      await ws.client.setStatus(thread.id, "done");
      close(turnId);
    } catch (error) {
      message = error instanceof Error ? error.message : "The thread could not be marked done.";
    } finally {
      busy = null;
    }
  }

  async function undo(ambiguous?: readonly string[]) {
    const turnId = thread.lastTurnId;
    if (!turnId) return;
    busy = "undo";
    try {
      const result = await ws.client.undoTurn(thread.id, { turnId, ...(ambiguous ? { ambiguous } : {}) });
      const told = canvasUndoMessage(result);
      if (result.undone && !result.needsConfirmation) {
        close(turnId);
        ws.say(told);
        return;
      }
      message = told;
      asked = result.ambiguous;
      if (result.needsConfirmation) next = "chat";
      else next = result.ambiguous.length ? "ambiguous" : "retry";
    } catch (error) {
      message = error instanceof Error ? error.message : "The change could not be undone.";
      next = "retry";
    } finally {
      busy = null;
    }
  }
</script>

{#if next === "ambiguous"}
  <Button.Root size="sm" variant="ghost" disabled={busy !== null} onclick={() => { next = null; message = ""; }}><Button.Label>Cancel</Button.Label></Button.Root>
  <Button.Root size="sm" variant="secondary" disabled={busy !== null} onclick={() => void undo(asked)}><Button.Label>Undo anyway</Button.Label></Button.Root>
{:else if next === "chat"}
  <Button.Root size="sm" variant="secondary" onclick={() => ws.openThread(thread.id)}><Button.Label>Undo in chat</Button.Label></Button.Root>
{:else}
  <Button.Root size="sm" variant="secondary" disabled={busy !== null} onclick={() => void undo()}>
    <Button.Label>{busy === "undo" ? "Undoing…" : next === "retry" ? "Retry undo" : "Undo"}</Button.Label>
  </Button.Root>
{/if}
{#if next !== "ambiguous"}
  <Button.Root size="sm" variant="primary" disabled={busy !== null} onclick={() => void keep()}><Button.Label>{busy === "keep" ? "Keeping…" : "Keep it"}</Button.Label></Button.Root>
{/if}
