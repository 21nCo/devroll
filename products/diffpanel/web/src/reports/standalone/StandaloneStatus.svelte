<script lang="ts">
  import type { StoredReview } from "../../lib/api";
  import Icon from "../../shell/Icon.svelte";
  import { receiptState, STANDALONE_LABEL } from "./model";

  let { review }: { review: StoredReview } = $props();
  const state = $derived(receiptState(review));
</script>

<span class="standalone xs" data-testid="receipt-state">
  <strong>{STANDALONE_LABEL}</strong>
  <span class="chip" class:ok={state.read} data-read={state.read}><Icon name={state.read ? "check" : "info"} size={11} /> {state.read ? "Read" : "Not read yet"}</span>
  <span class="chip" class:ok={state.acknowledged} data-acknowledged={state.acknowledged}>
    <Icon name={state.acknowledged ? "check" : "info"} size={11} /> {state.acknowledged ? "Acknowledged" : "Not acknowledged"}
  </span>
</span>

<style>
  .standalone { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
</style>
