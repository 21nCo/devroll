<!-- Shown on an archived screen: it stays readable, and Restore puts it back in its list. -->
<script lang="ts">
  import { onMount } from "svelte";
  import type { ArchivedBy } from "../lib/api";
  import Icon from "../shell/Icon.svelte";
  import { bannerLine } from "./model";

  let { archivedAt, archivedBy, doneAt, busy = false, onrestore }: {
    archivedAt: string;
    archivedBy: ArchivedBy;
    /** When the item was done, when known, to say how long after it was done an auto-archived item moved. */
    doneAt?: string | null;
    /** An archive or restore of the item is already under way elsewhere on the page. */
    busy?: boolean;
    onrestore: () => Promise<void>;
  } = $props();

  let running = $state(false);
  const restoring = $derived(running || busy);
  let failure = $state<string | null>(null);
  let alive = true;

  onMount(() => () => {
    alive = false;
  });

  async function restore() {
    if (restoring) return;
    running = true;
    failure = null;
    try {
      await onrestore();
    } catch (error) {
      if (alive) failure = error instanceof Error ? error.message : String(error);
    } finally {
      if (alive) running = false;
    }
  }
</script>

<div class="banner sm" role="status">
  <Icon name="archive" size={15} />
  <span class="grow">{bannerLine(archivedAt, archivedBy, doneAt)}</span>
  <button type="button" class="btn sm" data-archive-control aria-disabled={restoring || undefined} onclick={restore}><Icon name="restore" size={13} /> {restoring ? "Restoring…" : "Restore"}</button>
</div>
{#if failure}<p class="failure xs" role="alert">Could not restore it: {failure}</p>{/if}

<style>
  .banner { display: flex; align-items: center; gap: 10px; margin: 12px 20px 0; padding: 9px 12px; border: 1px solid var(--dp-border-strong); border-radius: var(--dp-radius); background: var(--dp-sunken); color: var(--dp-fg); }
  /* It stays focusable while it restores, so a failure leaves the keyboard on it. */
  .btn[aria-disabled="true"] { opacity: .5; cursor: default; }
  .failure { margin: 6px 20px 0; padding: 6px 10px; border-radius: 7px; background: var(--dp-warn-soft); color: var(--dp-warn-text); }
</style>
