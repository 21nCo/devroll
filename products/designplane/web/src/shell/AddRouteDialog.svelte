<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import { Dialog } from "@uifn/components-svelte/composed";
  import { Input } from "@uifn/components-svelte/input";
  import type { Workspace } from "../state/workspace.svelte";

  let { ws }: { ws: Workspace } = $props();

  let path = $state("/");
  let problem = $state<string | null>(null);
  let saving = $state(false);

  $effect(() => {
    if (ws.addRouteOpen) {
      path = "/";
      problem = null;
    }
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (saving) return;
    saving = true;
    problem = await ws.addRoute(path);
    saving = false;
    if (problem === null) ws.addRouteOpen = false;
  }
</script>

<Dialog
  title="Show a live page"
  description="A page of your running app. When a design has the same path, both show together."
  bind:open={ws.addRouteOpen}
>
  <!-- The buttons sit inside the form: UIfn's button does not pass a `form` attribute on. -->
  <form class="flex flex-col gap-2" onsubmit={submit}>
    <label class="text-xs font-medium text-muted" for="dp-route-path">Path</label>
    <Input.Root
      id="dp-route-path"
      size="sm"
      class="font-mono"
      aria-describedby="dp-route-hint"
      aria-invalid={problem !== null}
      placeholder="/pricing"
      autocomplete="off"
      spellcheck="false"
      value={path}
      oninput={(event: Event) => { path = (event.currentTarget as HTMLInputElement).value; }}
    />
    {#if problem}
      <p class="m-0 text-xs text-danger" role="alert">{problem}</p>
    {/if}
    <p class="m-0 text-xs text-muted" id="dp-route-hint">The page's address in your app, such as <span class="font-mono">/pricing</span>.</p>
    <div class="mt-2 flex justify-end gap-2">
      <Button.Root size="sm" variant="ghost" type="button" onclick={() => { ws.addRouteOpen = false; }}><Button.Label>Cancel</Button.Label></Button.Root>
      <Button.Root size="sm" variant="primary" type="submit" disabled={saving}><Button.Label>Show page</Button.Label></Button.Root>
    </div>
  </form>
</Dialog>
