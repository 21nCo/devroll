<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import { Dialog } from "@uifn/components-svelte/composed";
  import { choiceMessage } from "../canvas/comment";
  import type { Workspace } from "../state/workspace.svelte";

  let { ws }: { ws: Workspace } = $props();

  const choice = $derived(ws.pendingChoice);
</script>

<Dialog
  title="Choose the winner"
  description={choice ? `This starts a thread on ${choice.frameName} and asks the agent to keep one variant.` : undefined}
  open={choice !== null}
  onOpenChange={(open: boolean) => { if (!open) ws.pendingChoice = null; }}
>
  {#if choice}
    <p class="m-0 text-xs text-muted">The agent gets this message</p>
    <p class="m-0 rounded-md border border-line bg-raised px-3 py-2 text-sm text-fg">{choiceMessage(choice.slot, choice.variant)}</p>
  {/if}
  {#snippet footer()}
    <div class="flex justify-end gap-2">
      <Button.Root size="sm" variant="ghost" onclick={() => { ws.pendingChoice = null; }}><Button.Label>Cancel</Button.Label></Button.Root>
      <Button.Root size="sm" variant="primary" onclick={() => void ws.confirmChoice()}><Button.Label>Start the thread</Button.Label></Button.Root>
    </div>
  {/snippet}
</Dialog>
