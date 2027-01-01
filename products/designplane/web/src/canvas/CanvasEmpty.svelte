<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import type { Workspace } from "../state/workspace.svelte";
  import { startCommand } from "../lib/start-command";
  import Icon from "../ui/Icon.svelte";
  import Logo from "../ui/Logo.svelte";
  import { frameSample } from "./samples";

  let { ws, kind }: { ws: Workspace; kind: "loading" | "error" | "waiting" | "no-frames" } = $props();

  const info = $derived(ws.project.info);
  const sample = $derived(frameSample(info?.framesDirectory ?? "src/design", info?.frameworks ?? []));
</script>

<div class="empty" data-canvas-control>
  <Logo size={40} />
  {#if kind === "loading"}
    <p class="lead" role="status"><Icon name="spinner" spin /> Reading the project</p>
  {:else if kind === "error"}
    <h2>The Designplane daemon did not answer</h2>
    <p>{ws.project.error ?? "The project could not be read."}</p>
    <p>Start it again {startCommand() ? "in a terminal" : "from the project folder"}, then reload this page.</p>
    <pre class="dp-code whitespace-pre-wrap break-all select-all"><code>{startCommand() ?? "npx designplane dev"}</code></pre>
    <div><Button.Root size="sm" variant="secondary" onclick={() => void ws.reload()}><Button.Label>Try again</Button.Label></Button.Root></div>
  {:else if kind === "waiting"}
    <h2>Waiting for the dev server</h2>
    <p>Tiles are pages of your project's own dev server, so they appear as soon as it is running. {startCommand() ? "In a terminal, run" : "From the project folder, run"}</p>
    <pre class="dp-code whitespace-pre-wrap break-all select-all"><code>{startCommand() ?? "npx designplane dev"}</code></pre>
    <p class="quiet">
      If you start the dev server yourself, <code>@designplane/vite</code> must be in the Vite config; it tells this page where the server is.
    </p>
  {:else}
    <h2>No frames yet</h2>
    <p>A frame is a component file under <code>{info?.framesDirectory ?? "src/design"}</code>. Each one becomes a row of tiles here. You can add the first one here.</p>
    <ol>
      {#if ws.agentChat}<li>
        <strong>Ask in chat.</strong> Describe the screen and a local agent writes the frame.
        <div class="action">
          <Button.Root size="sm" variant="primary" onclick={() => ws.startThread("chat")}>
            <Button.Icon><Icon name="chat" /></Button.Icon>
            <Button.Label>New chat</Button.Label>
          </Button.Root>
        </div>
      </li>{/if}
      <li>
        <strong>Add a file.</strong> Save this as <code>{sample.path}</code>; no registration is needed.
        <pre class="dp-code"><code>{sample.source}</code></pre>
      </li>
    </ol>
    <p class="quiet">A page that needs the app's router or data can be shown as a route tile instead.</p>
    <div><Button.Root size="sm" variant="ghost" onclick={() => { ws.addRouteOpen = true; }}><Button.Icon><Icon name="route" /></Button.Icon><Button.Label>Show a live page</Button.Label></Button.Root></div>
  {/if}
</div>

<style>
  .empty {
    position: absolute;
    inset-inline: 0;
    inset-block-start: 18%;
    display: grid;
    width: min(calc(var(--uifn-space-12) * 11), calc(100% - var(--uifn-space-8)));
    margin-inline: auto;
    gap: var(--uifn-space-3);
    color: var(--uifn-color-text-primary);
  }

  h2 {
    margin: 0;
    font-size: var(--uifn-typography-size-lg);
    font-weight: var(--uifn-typography-weight-semibold);
  }

  p {
    margin: 0;
  }

  .lead {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--uifn-space-2);
    color: var(--uifn-color-text-muted);
  }

  .quiet {
    color: var(--uifn-color-text-muted);
    font-size: var(--uifn-typography-size-xs);
  }

  ol {
    display: grid;
    margin: 0;
    padding-inline-start: var(--uifn-space-5);
    gap: var(--uifn-space-4);
  }

  li pre {
    margin-block-start: var(--uifn-space-2);
  }

  .action {
    margin-block-start: var(--uifn-space-2);
  }
</style>
