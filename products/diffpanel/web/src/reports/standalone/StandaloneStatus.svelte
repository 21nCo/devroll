<script lang="ts">
  import type { StoredReview } from "../../lib/api";
  import Icon from "../../shell/Icon.svelte";
  import { receiptState, standaloneLabel, standaloneReport } from "./model";

  let { review }: { review: StoredReview } = $props();
  const state = $derived(receiptState(review));
  const report = $derived(standaloneReport(review.request)?.report);
  const label = $derived(standaloneLabel(report));
</script>

<span class="standalone xs" class:in-series={report?.series} data-testid="receipt-state">
  <strong class:trunc={report?.series} title={report?.series ? label : undefined}>{label}</strong>
  <span class="chip" class:ok={state.read} data-read={state.read}><Icon name={state.read ? "check" : "info"} size={11} /> {state.read ? "Read" : "Not read yet"}</span>
  <span class="chip" class:ok={state.acknowledged} data-acknowledged={state.acknowledged}>
    <Icon name={state.acknowledged ? "check" : "info"} size={11} /> {state.acknowledged ? "Acknowledged" : "Not acknowledged"}
  </span>
</span>

<style>
  .standalone { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .in-series { min-width: 0; }
  .in-series strong { max-width: 100%; }
  @media (width > 640px) {
    /* The receipt marks set the group's minimum width. The label can shrink to fit. */
    .in-series { flex: 1 1 0; min-width: min-content; display: inline-grid; grid-template-columns: minmax(0, max-content) max-content max-content; }
    .in-series + :global(.grow) { flex: none; }
  }
</style>
