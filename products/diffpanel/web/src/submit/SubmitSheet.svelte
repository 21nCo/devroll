<script lang="ts">
  import { onMount } from "svelte";
  import type { StoredReview } from "../lib/api";
  import { reportReadLabel } from "../reports/list/model";
  import Icon from "../shell/Icon.svelte";
  import { openAndStale, plural } from "./model";
  import { portal } from "./portal";

  let { review, busy, checking, checkFailed, error, onsubmit, oncancel }: {
    review: StoredReview;
    busy: boolean;
    checking: boolean;
    checkFailed: boolean;
    error: string | null;
    onsubmit: () => void;
    oncancel: () => void;
  } = $props();

  const decidedCount = $derived(review.decisions.decisions.length);
  const listed = $derived(openAndStale(review));
  const reportRead = $derived(reportReadLabel(review));

  let sheet: HTMLElement | undefined = $state();
  // Focus the top of the sheet so long open or stale lists are read from the start.
  onMount(() => sheet?.focus());

  /** Escape closes the sheet; Tab stays inside it while it is open. */
  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      oncancel();
      return;
    }
    if (event.key !== "Tab" || !sheet) return;
    const focusable = [...sheet.querySelectorAll<HTMLElement>("button:not(:disabled)")];
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === sheet)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
</script>

<!-- Moved to the end of the page: the pinned bar it is declared in would clip a fixed scrim to the bar. The page behind it is inert. -->
<div class="layer" use:portal>
<div class="scrim" role="presentation" onclick={oncancel}></div>
<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="submit-title" tabindex="-1" bind:this={sheet} {onkeydown}>
  <h2 id="submit-title">Submit {plural(decidedCount, "decision")}</h2>
  <p class="sm muted">The agent has been getting each decision as you made it. Submitting closes this revision: the record is the request snapshot plus these decisions.</p>
  {#if checking}<p class="sm muted" role="status">Re-checking item bases…</p>{/if}
  {#if reportRead}<p class="sm muted">{reportRead}. Report acknowledgements and asks will be locked after submitting.</p>{/if}
  {#if listed.open.length}
    <div class="note sm" data-testid="submit-open">
      <p><Icon name="warning" size={14} /> {listed.open.length === 1 ? "1 item stays" : `${listed.open.length} items stay`} open and undecided. Submitting does not send {listed.open.length === 1 ? "it" : "them"} back to you: reopen this review to decide {listed.open.length === 1 ? "it" : "them"}.</p>
      <ul>{#each listed.open as item (item.id)}<li>{item.title}{#if listed.stale.includes(item)}<span class="muted">{" · stale"}</span>{/if}</li>{/each}</ul>
    </div>
  {/if}
  {#if listed.staleDecided.length}
    <div class="note warn sm" data-testid="submit-stale">
      <p><Icon name="warning" size={14} /> {listed.staleDecided.length === 1 ? "1 decided item is" : `${listed.staleDecided.length} decided items are`} stale: what {listed.staleDecided.length === 1 ? "it was" : "they were"} written against has changed.</p>
      <ul>{#each listed.staleDecided as item (item.id)}<li>{item.title}</li>{/each}</ul>
    </div>
  {/if}
  <div class="summary">
    <div class="eyebrow">Summary the agent gets</div>
    <p class="sm" data-testid="summary">{review.decisions.summary}</p>
  </div>
  {#if error}<p class="warn xs" role="alert"><Icon name="warning" size={12} /> {error}</p>{/if}
  <div class="row end">
    <button type="button" class="btn ghost" onclick={oncancel}>Keep reviewing</button>
    <button type="button" class="btn primary" disabled={!decidedCount} aria-disabled={busy || checking || undefined} onclick={onsubmit}>
      <Icon name={checkFailed ? "refresh" : "send"} size={15} /> {checkFailed ? "Retry re-check" : "Submit"}
    </button>
  </div>
</div>
</div>

<style>
  .scrim { position: fixed; inset: 0; z-index: 40; background: rgb(15 20 30 / .28); }
  .sheet {
    position: fixed; z-index: 41; top: 14vh; left: 50%; transform: translateX(-50%); width: min(520px, calc(100vw - 32px));
    max-height: 76vh; overflow: auto; display: grid; gap: 12px; padding: 20px; border-radius: 12px; background: var(--dp-card); box-shadow: var(--dp-shadow);
  }
  .sheet:focus { outline: none; }
  h2 { font-size: 17px; }
  .note { display: grid; gap: 6px; padding: 8px 10px; border-radius: 7px; background: var(--dp-info-soft); color: var(--dp-info-text); }
  .note p { display: flex; gap: 7px; align-items: flex-start; }
  .note ul { margin: 0; padding-left: 21px; color: var(--dp-strong); }
  .note.warn { background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .summary { display: grid; gap: 4px; padding: 10px 12px; border: 1px solid var(--dp-border); border-radius: 8px; background: var(--dp-surface); }
  .warn { display: flex; gap: 5px; align-items: center; color: var(--dp-warn-text); }
  .end { justify-content: flex-end; }
  .btn:disabled { cursor: default; }
  .btn[aria-disabled="true"] { cursor: progress; }
</style>
