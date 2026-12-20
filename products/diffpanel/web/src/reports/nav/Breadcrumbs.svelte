<script lang="ts">
  import type { ReviewBundle, ReviewReportItem, ReviewRequestItem } from "diffpanel";
  import Icon from "../../shell/Icon.svelte";
  import ReportLink from "../blocks/ReportLink.svelte";
  import { reportTrail } from "./model";

  let { bundle, item, items }: { bundle: ReviewBundle; item: ReviewReportItem; items: readonly ReviewRequestItem[] } = $props();
  const trail = $derived(reportTrail(item, items));
</script>

<nav class="crumbs" aria-label="Breadcrumb">
  <ReportLink link={{ to: bundle.main }} from={item.id}>{bundle.title}</ReportLink>
  {#each trail as crumb (crumb.id)}
    <Icon name="caret" size={10} />
    {#if crumb.id === item.id}
      <span class="here" aria-current="page">{crumb.title}</span>
    {:else}
      <ReportLink link={{ to: crumb.id }} from={item.id}>{crumb.title}</ReportLink>
    {/if}
  {/each}
</nav>

<style>
  .crumbs { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; min-width: 0; overflow-wrap: anywhere; }
  .crumbs :global(a) { color: var(--dp-muted); }
  .crumbs :global(a:hover) { color: var(--dp-accent); }
  .crumbs :global(svg) { flex: none; transform: rotate(-90deg); color: var(--dp-faint); }
  .here { color: var(--dp-strong); }
</style>
