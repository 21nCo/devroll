<script lang="ts">
  import type { Snippet } from "svelte";
  import type { StoredReview, StreamStatus } from "../lib/api";
  import { DECISION_KINDS, formatDateTime, originSource, reviewProgress } from "../lib/review";
  import { reportReadLabel } from "../reports/list/model";
  import StandaloneStatus from "../reports/standalone/StandaloneStatus.svelte";
  import { standaloneReport } from "../reports/standalone/model";
  import Icon from "./Icon.svelte";

  let { review, stream = "connecting", actions, barHeight = $bindable(56) }: {
    review: StoredReview;
    stream?: StreamStatus;
    /** The review's own actions, at the end of the pinned bar. */
    actions?: Snippet;
    /** The pinned bar's rendered height: it grows when its actions wrap, and what pins under it moves down. */
    barHeight?: number;
  } = $props();

  let bar: HTMLElement | undefined = $state();
  $effect(() => {
    const element = bar;
    if (!element) return;
    // A page without layout reports 0, and then the default stays.
    const measure = () => {
      if (element.offsetHeight) barHeight = element.offsetHeight;
    };
    // A linked place scrolls into view before the observer first reports.
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  });

  const request = $derived(review.request);
  const progress = $derived(reviewProgress(review));
  const reportRead = $derived(reportReadLabel(review));
  const submitted = $derived(review.decisions.state === "submitted");
  const standalone = $derived(!!standaloneReport(request));
  let scopeOpen = $state(false);
</script>

<header class="rh">
  <div class="row xs muted meta">
    {#if request.origin}
      <a class="origin" href={request.origin.url} target="_blank" rel="noopener noreferrer" title={request.origin.title}>
        <Icon name="link" size={11} /> From {originSource(request.origin)} · {request.origin.label}
      </a>
      <span class="faint">·</span>
    {/if}
    <span class="chip" title="The agent that asked"><Icon name="robot" size={12} /> Requested by {request.requestedBy.agent}</span>
    <span class="faint">·</span>
    <span>revision {request.revision}</span>
    <span class="faint">·</span>
    <time datetime={request.createdAt}>{formatDateTime(request.createdAt)}</time>
  </div>
  <h1>{request.title}</h1>
  <!-- The ask shows in full once its sources are open; with no sources it is never clamped. -->
  <p class="ask sm" class:clamp={!scopeOpen && !!request.context?.length}>{request.ask}</p>
  {#if request.context?.length}
    <details class="ctx xs" bind:open={scopeOpen}>
      <summary class="muted">Scope and sources</summary>
      <dl>
        {#each request.context as source, index (index)}
          <dt><a href={source.url} target="_blank" rel="noopener noreferrer">{source.label}</a></dt>
          <dd>{source.note ?? ""}</dd>
        {/each}
      </dl>
    </details>
  {/if}
</header>

{#snippet connection()}
  {#if stream === "live"}
    <span class="live" title="Decisions and progress update as they happen"><span class="dot"></span>Live</span>
  {:else if stream === "connecting"}
    <span class="faint">Connecting…</span>
  {:else}
    <span class="chip warn" title="Diffpanel will retry the connection automatically"><Icon name="warning" size={11} /> Offline</span>
  {/if}
{/snippet}

<div class="bar" bind:this={bar}>
  <div class="progress">
    {#if standalone}
      <div class="row xs">
        <StandaloneStatus {review} />
        <span class="grow"></span>
        {#if submitted}
          <span class="chip ok"><Icon name="check" size={11} /> Submitted{#if review.decisions.submittedAt} {formatDateTime(review.decisions.submittedAt)}{/if}</span>
        {/if}
        {@render connection()}
      </div>
    {:else}
      <div class="meter" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.decided} aria-label="Items decided">
        {#each DECISION_KINDS as kind (kind)}
          {#if progress.byKind[kind] && progress.total}<span class="seg k-{kind}" style:width="{(progress.byKind[kind] / progress.total) * 100}%"></span>{/if}
        {/each}
      </div>
      <div class="row xs">
        <strong data-testid="progress">{progress.decided} of {progress.total} decided</strong>
        {#if reportRead}<span class="muted">{reportRead}</span>{/if}
        <span class="grow"></span>
        {#if submitted}
          <span class="chip ok"><Icon name="check" size={11} /> Submitted{#if review.decisions.submittedAt} {formatDateTime(review.decisions.submittedAt)}{/if}</span>
        {/if}
        {@render connection()}
      </div>
    {/if}
  </div>
  {#if actions}{@render actions()}{/if}
</div>

<style>
  .rh { display: grid; gap: 8px; padding: 16px 20px 10px; background: var(--dp-bg); overflow-wrap: anywhere; }
  .meta { flex-wrap: wrap; }
  .meta .chip { max-width: 100%; height: auto; min-height: 20px; white-space: normal; }
  h1 { font-size: 21px; line-height: 1.25; }
  .origin { display: inline-flex; align-items: center; gap: 3px; max-width: 100%; }
  .ask { max-width: 980px; color: var(--dp-fg); white-space: pre-line; }
  .ask.clamp { display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .ctx summary { cursor: pointer; }
  dl { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); gap: 4px 12px; margin: 6px 0 0; max-width: 980px; }
  dd { margin: 0; }
  .bar { position: sticky; top: 0; z-index: 15; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; min-height: 56px; padding: 8px 20px; border-bottom: 1px solid var(--dp-border); background: color-mix(in srgb, var(--dp-bg) 92%, transparent); backdrop-filter: blur(8px); }
  .progress { flex: 1 1 240px; min-width: 0; display: grid; gap: 6px; }
  .progress .row { flex-wrap: wrap; }
  .meter { display: flex; height: 6px; border-radius: 3px; background: var(--dp-sunken); overflow: hidden; }
  .seg { background: var(--k); transition: width .35s; }
  .live { display: inline-flex; align-items: center; gap: 6px; color: var(--dp-ok-text); }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dp-ok); box-shadow: 0 0 0 3px var(--dp-ok-soft); }
</style>
