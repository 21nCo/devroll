<script lang="ts">
  import type { ReviewDecision, ReviewDecisionItem } from "diffpanel";
  import type { Snippet } from "svelte";
  import EvidenceList from "../evidence/EvidenceList.svelte";
  import type { DecisionChange, StoredReview } from "../lib/api";
  import { formatDateTime } from "../lib/review";
  import { repositoryName } from "../open-in/model";
  import Icon from "../shell/Icon.svelte";
  import StaleBanner from "../stale/StaleBanner.svelte";
  import type { BasisCheck } from "../stale/model";
  import DecisionBar from "./DecisionBar.svelte";
  import { actionLabel, decisionsInListOrder, itemThread, nextOpen } from "./model";

  let { review, item, decision, checks, basisError, refreshRequested, onrefresh, locked, busy, error, draft, draftAction, ondraft, onchange, onpick, back }: {
    review: StoredReview;
    item: ReviewDecisionItem;
    decision: ReviewDecision | undefined;
    checks: BasisCheck[];
    basisError?: string;
    refreshRequested: boolean;
    onrefresh?: () => void;
    locked: boolean;
    busy: boolean;
    error: string | null;
    draft: string | null;
    draftAction?: string | null;
    ondraft: (text: string | null) => void;
    onchange: (change: DecisionChange) => void;
    onpick: (itemId: string) => void;
    back?: Snippet;
  } = $props();

  const repository = $derived.by(() => {
    const repositories = new Map<string, string>();
    for (const basis of item.basis) {
      if (basis.kind === "git") {
        const name = repositoryName(basis.repo) ?? basis.repo;
        repositories.set(name.toLowerCase(), name);
      }
    }
    return repositories.size === 1 ? repositories.values().next().value : undefined;
  });
  const group = $derived(review.request.groups.find((entry) => entry.id === item.group));
  const items = $derived(decisionsInListOrder(review));
  const index = $derived(items.findIndex((entry) => entry.id === item.id));
  const stale = $derived(review.decisions.stale.includes(item.id));
  const thread = $derived(itemThread(item.id, decision, review.replies));
  const nextId = $derived(nextOpen(review, item.id));
  const progress = $derived(review.progress.find((entry) => entry.itemId === item.id));
  /** The title of a link target: an item, a release or an external node of a graph visual. */
  function targetTitle(target: string): string {
    const found = review.request.items.find((entry) => entry.id === target)
      ?? review.request.releases?.find((entry) => entry.id === target)
      ?? review.request.visuals?.flatMap((visual) => (visual.type === "graph" ? visual.externals : [])).find((entry) => entry.id === target);
    return found?.title ?? target;
  }
  const isItem = (target: string) => items.some((entry) => entry.id === target);
</script>

<article class="detail" aria-labelledby="item-title">
  <header>
    <div class="row xs muted wrap">
      <span class="eyebrow">{group?.title ?? ""}</span>
      <span class="faint">·</span>
      <span>{index + 1} of {items.length}</span>
      {@render back?.()}
      <span class="grow"></span>
      {#if progress}
        <span class="chip {progress.status === 'applied' ? 'ok' : 'info'}" title={progress.note ?? "Reported by the agent"}>
          <Icon name="robot" size={12} /> {progress.status === "applied" ? "Agent applied this" : "Agent is working on this"}
        </span>
      {/if}
    </div>
    <h2 id="item-title" tabindex="-1">{item.title}</h2>
    {#if item.badges?.length || item.meta?.length || stale}
      <div class="row wrap">
        {#each item.badges ?? [] as badge, badgeIndex (badgeIndex)}<span class="chip">{badge}</span>{/each}
        {#if stale}<span class="chip warn" title="What this item was written against has changed since">stale</span>{/if}
        {#if item.meta?.length}
          <span class="xs muted">{#each item.meta as entry, metaIndex (metaIndex)}{metaIndex ? " · " : ""}{entry.label}: <span class="mono">{entry.value}</span>{/each}</span>
        {/if}
      </div>
    {/if}
  </header>

  <StaleBanner {stale} {checks} error={basisError} requested={refreshRequested} {busy} {onrefresh} />

  <section class="body">
    <p class="summary">{item.summary}</p>
    <p class="rec sm"><Icon name="robot" size={14} /> <span><b>Recommended: {actionLabel(item, item.recommended)}.</b> {item.recommendationReason}</span></p>
    {#if item.proposal}
      <div class="proposal">
        <div class="eyebrow">Proposal</div>
        <p>{item.proposal}</p>
      </div>
    {/if}
    {#if item.related?.length}
      <div class="related xs">
        <span class="eyebrow">Related</span>
        <ul>
          {#each item.related as source, relatedIndex (relatedIndex)}
            <li><a href={source.url} target="_blank" rel="noopener noreferrer">{source.label}</a>{#if source.note}<span class="muted"> · {source.note}</span>{/if}</li>
          {/each}
        </ul>
      </div>
    {/if}
    {#if item.links?.length}
      <div class="links xs">
        <span class="eyebrow">Linked</span>
        <div class="row wrap">
          {#each item.links as link, linkIndex (linkIndex)}
            {#if isItem(link.target)}
              <button type="button" class="btn sm ghost" onclick={() => onpick(link.target)}><Icon name="link" size={12} /> {link.kind}: {targetTitle(link.target)}</button>
            {:else}
              <span class="chip">{link.kind}: {targetTitle(link.target)}</span>
            {/if}
          {/each}
        </div>
      </div>
    {/if}
  </section>

  {#if thread.length}
    <section class="thread" aria-label="Replies">
      <div class="eyebrow">Replies</div>
      <ol>
        {#each thread as entry (entry.key)}
          <li class={entry.kind}>
            <div class="who xs muted">
              {#if entry.kind === "owner"}You, with {entry.label}{:else}<Icon name="robot" size={11} /> {review.request.requestedBy.agent}{/if}
              <span class="faint">· <time datetime={entry.at}>{formatDateTime(entry.at)}</time></span>
            </div>
            <p class="sm">{entry.text}</p>
          </li>
        {/each}
      </ol>
    </section>
  {/if}

  <!-- The decision bar below stays in view while the evidence scrolls. -->
  <div class="evidence"><EvidenceList evidence={item.evidence ?? []} {repository} /></div>

  <footer>
    {#if decision?.basis === "stale"}
      <p class="xs"><span class="chip warn">Decided on a stale basis</span></p>
    {/if}
    {#if stale && !locked}
      <p class="xs muted">Decide anyway below. The decision is marked as made on stale evidence.</p>
    {/if}
    <DecisionBar {item} {decision} {stale} {locked} {busy} {error} {draft} {draftAction} {ondraft} {onchange} />
    {#if !locked && nextId}
      <div class="row xs">
        <span class="grow"></span>
        <button type="button" class="btn sm" onclick={() => onpick(nextId)}>Next undecided <Icon name="arrowRight" size={12} /></button>
      </div>
    {/if}
  </footer>
</article>

<style>
  .detail { display: flex; flex-direction: column; gap: 14px; min-width: 0; min-height: 100%; }
  header { display: grid; gap: 7px; }
  h2 { font-size: 19px; line-height: 1.3; }
  /* The title takes focus when an item opens. Keyboard users keep a visible ring; a mouse click shows none. */
  h2:focus { outline: none; }
  h2:focus-visible { outline: 2px solid var(--dp-accent); outline-offset: 3px; border-radius: 4px; }
  .wrap { flex-wrap: wrap; }
  .body { display: grid; gap: 10px; }
  .summary { color: var(--dp-fg); white-space: pre-line; }
  .rec { display: flex; gap: 7px; align-items: flex-start; color: var(--dp-fg); }
  .rec b { font-weight: 500; color: var(--dp-strong); }
  .proposal { padding: 10px 12px; border-left: 3px solid var(--dp-accent); background: var(--dp-accent-soft); border-radius: 0 var(--dp-radius) var(--dp-radius) 0; display: grid; gap: 3px; }
  .proposal p { white-space: pre-line; }
  .proposal .eyebrow { color: var(--dp-accent); }
  .related ul { margin: 4px 0 0; padding-left: 18px; }
  .links { display: grid; gap: 4px; }
  .links .btn { white-space: normal; height: auto; min-height: 26px; text-align: left; }
  .thread { display: grid; gap: 6px; }
  .thread ol { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .thread li { padding: 8px 10px; border-radius: var(--dp-radius); border: 1px solid var(--dp-border); background: var(--dp-card); display: grid; gap: 3px; }
  .thread li.owner { background: var(--dp-accent-soft); border-color: transparent; }
  .thread p { white-space: pre-line; }
  .who { display: flex; align-items: center; gap: 4px; }
  .evidence { flex: 1; min-width: 0; }
  footer { position: sticky; bottom: 0; z-index: 2; display: grid; gap: 6px; padding: 10px 0; border-top: 1px solid var(--dp-border); background: var(--dp-bg); box-shadow: 0 -10px 16px -12px rgba(15, 20, 30, .12); }
</style>
