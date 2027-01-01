<script lang="ts">
  import { Dialog } from "@uifn/components-svelte/composed";
  import { SHORTCUTS } from "../lib/keyboard";
  import type { Workspace } from "../state/workspace.svelte";
  import Kbd from "../ui/Kbd.svelte";

  let { ws }: { ws: Workspace } = $props();

  const GROUPS: readonly { title: string; actions: readonly string[] }[] = [
    { title: "Canvas", actions: ["pan", "zoom", "zoom-in", "zoom-out", "fit-all", "actual-size", "zoom-to-tile"] },
    { title: "Comments and chat", actions: ["comment", "new-chat", "toggle-panel"] },
    { title: "General", actions: ["escape", "help"] },
  ];
  const groups = $derived.by(() => {
    const shortcuts = SHORTCUTS.filter(({ action }) => ws.agentChat || (action !== "select" && action !== "new-chat"));
    const grouped = GROUPS.map(({ title, actions }) => ({
      title: !ws.agentChat && actions.includes("new-chat") ? "Comments" : title,
      shortcuts: shortcuts.filter(({ action }) => actions.includes(action)),
    }));
    const rest = shortcuts.filter(({ action }) => !GROUPS.some(({ actions }) => actions.includes(action)));
    if (rest.length > 0) grouped.push({ title: "Other", shortcuts: rest });
    return grouped;
  });
</script>

<Dialog title="Keyboard shortcuts" bind:open={ws.shortcutsOpen}>
  <div class="mt-2 flex flex-col gap-4">
    {#each groups as group (group.title)}
      <section class="flex flex-col gap-2">
        <h3 class="m-0 text-xs font-medium text-muted">{group.title}</h3>
        <dl class="m-0 grid grid-cols-[1fr_auto] items-center gap-x-6 gap-y-2 text-sm">
          {#each group.shortcuts as shortcut (shortcut.action)}
            <dt class="text-fg">{shortcut.label}</dt>
            <dd class="m-0 justify-self-end"><Kbd keys={shortcut.keys} /></dd>
          {/each}
        </dl>
      </section>
    {/each}
  </div>
  <p class="m-0 mt-4 border-t border-line pt-3 text-xs text-muted">
    Shortcuts work while the canvas has the keyboard. A tile you clicked into keeps the keys until you press Esc or click the canvas.
  </p>
</Dialog>
