<script lang="ts">
  import type { ReportLink } from "diffpanel";
  import type { Snippet } from "svelte";
  import { getRenderContext, linkHref } from "../model";

  let { link, from, cls = "", affordance = false, children }: {
    link: ReportLink | undefined;
    /** The report the link sits in. */
    from: string;
    cls?: string;
    /** The content only invites a click, such as "Open": show nothing when the link has no address. */
    affordance?: boolean;
    children: Snippet;
  } = $props();
  const context = getRenderContext();
  const href = $derived(link ? linkHref(link, context.reviewId, context.includes) : undefined);
  const external = $derived(link?.url !== undefined);

  function follow(event: MouseEvent) {
    // Outgoing links and export mode keep the browser's own behaviour: a new tab, or an in-page anchor.
    if (!link || external || context.mode !== "app" || !context.navigate) return;
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    context.navigate(link, from);
  }
</script>

{#if link && href}
  <a
    class="rlink {cls}"
    {href}
    target={external ? "_blank" : undefined}
    rel={external ? "noopener noreferrer" : undefined}
    onclick={follow}
  >{@render children()}</a>
{:else if !affordance}
  <span class={cls}>{@render children()}</span>
{/if}
