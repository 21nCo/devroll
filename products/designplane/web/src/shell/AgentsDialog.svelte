<script lang="ts">
  import { Dialog } from "@uifn/components-svelte/composed";
  import type { Workspace } from "../state/workspace.svelte";
  import type { ThemeMode } from "../theme/appearance";

  let { ws, mode }: { ws: Workspace; mode: ThemeMode } = $props();

  let element = $state<HTMLElement>();
  $effect(() => {
    if (element) Object.assign(element, { client: ws.client });
  });
</script>

<Dialog
  title="Agents"
  description="The coding agents on this machine and the accounts they are signed in to. Each thread runs under the home you pick for it."
  bind:open={ws.agentsOpen}
>
  <div class="dp-iteration min-h-40" data-theme={mode}>
    <devroll-agent-homes bind:this={element} class="block" data-theme={mode}></devroll-agent-homes>
  </div>
</Dialog>

<style>
  /* The dialog has the title. */
  .dp-iteration :global(devroll-agent-homes::part(title)) {
    display: none;
  }

  /* The list sits on the dialog's own surface. */
  .dp-iteration :global(devroll-agent-homes) {
    background: transparent;
  }
</style>
