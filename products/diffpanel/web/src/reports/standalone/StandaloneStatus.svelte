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
  <span class="marks">
    <span class="chip" class:ok={state.read} data-read={state.read}><Icon name={state.read ? "check" : "info"} size={11} /> {state.read ? "Read" : "Not read yet"}</span>
    <span class="chip" class:ok={state.acknowledged} data-acknowledged={state.acknowledged}>
      <Icon name={state.acknowledged ? "check" : "info"} size={11} /> {state.acknowledged ? "Acknowledged" : "Not acknowledged"}
    </span>
  </span>
</span>

<style>
  .standalone { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .marks { display: contents; }
  .in-series { min-width: 0; }
  .in-series strong { max-width: 100%; }
  @media (width > 640px) {
    /* Let the label and receipt marks wrap with the other badges in the header row. */
    .in-series { display: contents; }
    .in-series strong { flex: 1 1 auto; width: 24ch; max-width: max-content; }
    .in-series .marks { display: inline-flex; flex: none; gap: 6px; }
    .in-series + :global(.grow) { display: none; }
  }
</style>
