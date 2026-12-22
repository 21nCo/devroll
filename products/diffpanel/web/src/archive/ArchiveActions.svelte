<!-- Archive or restore the review on screen; a run of a series can archive its whole series. -->
<script lang="ts">
  import { onMount, tick } from "svelte";
  import type { ArchiveClient, ReviewSummary } from "../lib/api";
  import Icon from "../shell/Icon.svelte";

  let { summary, client, onchange }: {
    /** The listed review: its archived state and its series. */
    summary: ReviewSummary;
    client: Partial<ArchiveClient>;
    /** Runs after a change, and settles once the lists show it. */
    onchange: () => Promise<void>;
  } = $props();

  const archived = $derived(summary.archivedAt !== undefined);
  const series = $derived(summary.series);
  const toggle = $derived((archived ? client.unarchiveReview : client.archiveReview)?.bind(client));
  const archiveSeries = $derived(client.archiveSeries?.bind(client));

  let busy = $state(false);
  let failure = $state<string | null>(null);
  let toggleButton: HTMLButtonElement | undefined = $state();
  let alive = true;

  onMount(() => () => {
    alive = false;
  });

  async function run(change: () => Promise<unknown>) {
    if (busy) return;
    const verb = archived ? "restore" : "archive";
    busy = true;
    failure = null;
    try {
      await change();
      await onchange();
      // The series button goes away once its run is archived.
      await tick();
      if (alive && (!document.activeElement || document.activeElement === document.body)) toggleButton?.focus();
    } catch (error) {
      failure = `Could not ${verb} it: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      busy = false;
    }
  }
</script>

{#if toggle}
  <button type="button" class="btn sm" class:ghost={!archived} data-archive-toggle bind:this={toggleButton} aria-disabled={busy || undefined} onclick={() => run(() => toggle(summary.reviewId))}>
    <Icon name={archived ? "restore" : "archive"} size={13} /> {archived ? "Restore" : "Archive"}
  </button>
{/if}
{#if series && !archived && archiveSeries}
  <button type="button" class="btn ghost sm series" aria-disabled={busy || undefined} onclick={() => run(() => archiveSeries(series.id))}>
    <Icon name="loop" size={13} /> Archive the {series.title} series
  </button>
{/if}
{#if failure}<p class="failure xs" role="alert"><Icon name="warning" size={12} /> {failure}</p>{/if}

<style>
  .btn[aria-disabled="true"] { cursor: progress; }
  /* A series title can be long: it wraps inside the bar. */
  .series { height: auto; min-height: 26px; white-space: normal; text-align: left; overflow-wrap: anywhere; }
  .failure { display: flex; align-items: center; gap: 5px; color: var(--dp-warn-text); }
</style>
