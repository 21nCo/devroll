<!-- Archive or restore the review on screen; a run of a series can archive its whole series. -->
<script lang="ts">
  import type { ArchiveClient, ReviewSummary } from "../lib/api";
  import Icon from "../shell/Icon.svelte";

  /** A series answers the reviews it covered. */
  type Change = () => Promise<void | { reviewIds: string[] }>;

  let { summary, revision, client, busy = false, onrun }: {
    /** The listed review: its archived state and its series. */
    summary: ReviewSummary;
    /** The revision on screen. The listed series belongs to the listed revision, so it is offered only when they match. */
    revision: number;
    client: Partial<ArchiveClient>;
    /** An archive or restore of this review is under way, from here or from its banner. */
    busy?: boolean;
    /** Runs a change, and settles once the lists show it. */
    onrun: (change: Change) => Promise<void>;
  } = $props();

  const archived = $derived(summary.archivedAt !== undefined);
  const series = $derived(summary.revision === revision ? summary.series : undefined);
  const toggle = $derived((archived ? client.unarchiveReview : client.archiveReview)?.bind(client));
  const archiveSeries = $derived(client.archiveSeries?.bind(client));

  let failure = $state<string | null>(null);

  // A failure describes the state it was pressed in: a later archive or restore, from anywhere, settles it.
  $effect(() => {
    void archived;
    failure = null;
  });

  /** Changes the item the button named when it was pressed: the change can wait its turn while another review opens. */
  async function run(send: (id: string) => ReturnType<Change>, id: string) {
    if (busy) return;
    const before = archived;
    failure = null;
    try {
      await onrun(() => send(id));
    } catch (error) {
      // The list can show the change went through before its reply is lost.
      if (archived === before) failure = `Could not ${before ? "restore" : "archive"} it: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
</script>

{#if toggle}
  <button type="button" class="btn sm" class:ghost={!archived} data-archive-toggle data-archive-control aria-disabled={busy || undefined} onclick={() => run(toggle, summary.reviewId)}>
    <Icon name={archived ? "restore" : "archive"} size={13} /> {archived ? "Restore" : "Archive"}
  </button>
{/if}
{#if series && !archived && archiveSeries}
  <button type="button" class="btn ghost sm series" data-archive-control aria-disabled={busy || undefined} onclick={() => run(archiveSeries, series.id)}>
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
