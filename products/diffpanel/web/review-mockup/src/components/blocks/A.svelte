<script lang="ts">
  import type { Snippet } from "svelte";
  import type { Link } from "../../lib/schema";
  import { render } from "../../lib/report";
  let { link, from, cls = "", title, children }: { link?: Link; from?: string; cls?: string; title?: string; children: Snippet } = $props();
  const ctx = render();
  const external = $derived(!!link?.url && !link.to);
</script>

{#if link}
  <a
    class="dplink {cls}"
    href={ctx.href(link)}
    {title}
    target={external ? "_blank" : undefined}
    rel={external ? "noopener noreferrer" : undefined}
    onclick={(e) => !external && ctx.go?.(link, e, from)}
  >{@render children()}</a>
{:else}
  <span class={cls}>{@render children()}</span>
{/if}
