<script lang="ts">
  import { untrack } from "svelte";
  import type { StoredReview } from "../lib/api";
  import { decisionsByItem } from "../review/model";
  import ReleaseGraph from "./ReleaseGraph.svelte";
  import ReleaseTimeline from "./ReleaseTimeline.svelte";
  import type { Visual } from "./graph";

  let { review, selected, onpick }: {
    review: StoredReview;
    selected: string | null;
    onpick: (id: string) => void;
  } = $props();

  const uid = $props.id();
  const content = `${uid}-content`;
  const storageKey = $derived(`diffpanel:roadmap-open:${review.request.reviewId}`);
  let open = $state(untrack(() => {
    try {
      return localStorage.getItem(storageKey) !== "false";
    } catch {
      return true;
    }
  }));

  let preferred = $state<Visual["type"]>("graph");
  const visuals = $derived(review.request.visuals ?? []);
  const views = $derived((["graph", "timeline"] as const).filter((type) => visuals.some((visual) => visual.type === type)));
  const view = $derived(views.includes(preferred) ? preferred : views[0]);
  const shown = $derived(visuals.filter((visual) => visual.type === view));
  const decided = $derived(decisionsByItem(review));

  function toggle() {
    open = !open;
    try {
      localStorage.setItem(storageKey, String(open));
    } catch {
      // The disclosure still works when storage is disabled.
    }
  }
</script>

<section class="band" aria-label="Roadmap">
  <div class="toolbar">
    <h2>
      <button type="button" class="btn ghost" aria-expanded={open} aria-controls={content} onclick={toggle}>
        <span class="chevron" aria-hidden="true"></span>
        Roadmap
      </button>
    </h2>
    {#if open && views.length > 1}
      <div class="views" role="group" aria-label="Roadmap view">
        {#each views as type (type)}
          <button type="button" class="btn ghost sm" aria-pressed={type === view} onclick={() => (preferred = type)}>
            {type === "graph" ? "Graph" : "Timeline"}
          </button>
        {/each}
      </div>
    {/if}
  </div>
  <div id={content} hidden={!open}>
    {#if open}
      <div class="visuals">
        {#each shown as visual, index (index)}
          {#if visual.type === "graph"}
            <ReleaseGraph request={review.request} {visual} {decided} {selected} {onpick} />
          {:else}
            <ReleaseTimeline request={review.request} {visual} {decided} {selected} {onpick} />
          {/if}
        {/each}
      </div>
    {/if}
  </div>
</section>

<style>
  .band { background: var(--dp-surface); padding: 8px 18px; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .toolbar h2 { line-height: 1; }
  h2 .btn { color: var(--dp-strong); padding-inline: 7px; gap: 9px; }
  .chevron {
    margin: 0 2px; width: 7px; height: 7px; border-right: 1.5px solid currentColor;
    border-bottom: 1.5px solid currentColor; transform: rotate(-45deg);
  }
  [aria-expanded="true"] .chevron { transform: translateY(-2px) rotate(45deg); }
  .views { display: flex; padding: 2px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); }
  .views button[aria-pressed="true"] { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .visuals { display: grid; gap: 8px; padding: 6px 0 2px; }
  .visuals > :global(*) { min-width: 0; }
</style>
