<script lang="ts">
  import { Tooltip } from "@uifn/components-svelte/tooltip";
  import type { Snippet } from "svelte";
  import { guardTip } from "./tip";

  let { tip, children, ...trigger }: {
    /** What the tooltip says. */
    tip: string | Snippet;
    /** The button's content. */
    children: Snippet;
    [attribute: string]: unknown;
  } = $props();

  let open = $state(false);
  let root = $state<HTMLElement | null>(null);

  $effect(() => (root ? guardTip(root) : undefined));
</script>

<span bind:this={root} class="contents">
  <Tooltip.Root {open} onOpenChange={(next: boolean) => { open = next; }}>
    <Tooltip.Trigger type="button" {...trigger}>{@render children()}</Tooltip.Trigger>
    <Tooltip.Positioner>
      <Tooltip.Content>{#if typeof tip === "string"}{tip}{:else}{@render tip()}{/if}</Tooltip.Content>
    </Tooltip.Positioner>
  </Tooltip.Root>
</span>
