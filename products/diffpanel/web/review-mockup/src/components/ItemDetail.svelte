<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import type { ReviewItem } from "../lib/schema";
  import DecisionBar from "./DecisionBar.svelte";
  import Evidence from "./Evidence.svelte";
  import StaleBanner from "./StaleBanner.svelte";
  import Icon from "./Icon.svelte";
  let { review, item }: { review: Review; item: ReviewItem } = $props();

  const group = $derived(review.request.groups?.find((g) => g.id === item.group));
  const release = $derived(review.request.releases?.find((r) => r.id === item.move?.release));
  const index = $derived(review.decisionItems.findIndex((i) => i.id === item.id));
  const source = $derived(item.fromReport ? review.item(item.fromReport) : undefined);
  const status = $derived(review.agentStatus[item.id]);
  const basisLine = $derived.by(() => {
    const git = item.basis.find((b) => b.kind === "git");
    if (git && git.kind === "git") return `Written against ${git.repo}@${git.ref} ${git.commit.slice(0, 9)}`;
    const lin = item.basis.filter((b) => b.kind === "linear");
    if (lin.length) {
      const latest = lin.map((b) => (b.kind === "linear" ? b.updatedAt : "")).sort().at(-1)!;
      return `Written against ${lin.length} Linear issue${lin.length > 1 ? "s" : ""}, newest change ${new Date(latest).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`;
    }
    return "";
  });
</script>

<article class="detail">
  <header>
    <div class="row xs muted">
      <span class="eyebrow">{group?.title ?? ""}</span>
      <span class="faint">·</span>
      <span>{index + 1} of {review.decisionItems.length}</span>
      {#if source}<span class="faint">·</span><button class="srclink" onclick={() => (review.selected = source.id)}><Icon name="report" size={11} /> From {source.title}</button>{/if}
      <span class="grow"></span>
      {#if status}
        <span class="chip {status === 'applied' ? 'ok' : 'info'}" title="Reported by the agent over MCP"><Icon name="robot" size={12} /> {status === "applied" ? "Agent applied this" : "Agent is working on this"}</span>
      {/if}
    </div>
    <h2>{item.title}</h2>
    <div class="row wrap">
      {#each item.badges ?? [] as b}<span class="chip {b.tone}">{b.label}</span>{/each}
      {#if item.meta}<span class="xs muted mono">{item.meta.join(" · ")}</span>{/if}
    </div>
    {#if basisLine}
      <div class="basis xs" class:isstale={review.isStale(item.id)}>
        <Icon name="commit" size={13} />
        {#if review.isStale(item.id)}
          <span>{basisLine.replace(/[0-9a-f]{9}$/, review.request.stale![item.id]!.writtenAgainst.commit.slice(0, 9))}</span>
          <span class="chip warn">stale</span>
        {:else}
          <span>{basisLine}</span>
          <span class="chip ok">current</span>
        {/if}
      </div>
    {/if}
  </header>

  {#if review.isStale(item.id)}<StaleBanner {review} id={item.id} />{/if}

  <section class="body">
    <p>{item.summary}</p>
    {#if item.recommendationReason}
      {@const rec = item.actions.find((a) => a.id === item.recommended)}
      <p class="rec sm"><Icon name="robot" size={14} /> <span><b>Recommended: {rec?.label}.</b> {item.recommendationReason}</span></p>
    {/if}
    {#if item.proposal}
      <div class="proposal">
        <div class="eyebrow">Proposed fix</div>
        <p>{item.proposal}</p>
      </div>
    {/if}
    {#if item.move}
      <div class="move">
        <div class="from"><span class="eyebrow">From</span><span>{item.move.from.join(", ")}</span></div>
        <Icon name="arrowRight" size={16} />
        <div class="to"><span class="eyebrow">To</span><span><b>{item.move.to}</b> <span class="muted">({item.move.toKind})</span></span></div>
        {#if release}
          <div class="rel"><span class="eyebrow">Release lane</span><span class="chip accent">{release.title}</span></div>
        {/if}
        <div class="nums xs muted">{item.move.issues} issue{item.move.issues > 1 ? "s" : ""}{item.move.topLevel !== item.move.issues ? `, ${item.move.topLevel} top-level` : ""}</div>
      </div>
    {/if}
    {#if item.milestones?.length}
      <div class="milestones xs"><span class="eyebrow">Milestones</span>
        <ol>{#each item.milestones as m}<li>{m}</li>{/each}</ol>
      </div>
    {/if}
    {#if item.related?.length}
      <div class="related xs">
        <span class="eyebrow">Linear</span>
        {#each item.related as r}<a href={r.url} target="_blank" rel="noopener noreferrer" class="chip info">{r.label}</a>{/each}
        {#if item.relatedNote}<p class="muted">{item.relatedNote}</p>{/if}
      </div>
    {/if}
    {#if item.links?.length}
      <div class="row xs">
        {#each item.links as l}
          <button class="btn sm ghost" onclick={() => (review.selected = l.item)}><Icon name="link" size={12} /> {l.label}: {review.item(l.item).title}</button>
        {/each}
      </div>
    {/if}
  </section>

  {#if item.evidence.length}
    <section class="ev">
      <div class="eyebrow">Evidence</div>
      <Evidence evidence={item.evidence} />
    </section>
  {/if}

  <footer>
    <DecisionBar {review} {item} />
    {#if !review.submitted}
      {@const nextId = review.next(item.id)}
      <div class="row nav xs">
        <span class="faint">Keys: <kbd>A</kbd> take recommended · <kbd>J</kbd> <kbd>K</kbd> next, previous</span>
        <span class="grow"></span>
        {#if nextId}<button class="btn sm" onclick={() => (review.selected = nextId)}>Next undecided <Icon name="arrowRight" size={12} /></button>{/if}
      </div>
    {/if}
  </footer>
</article>

<style>
  .srclink { display: inline-flex; align-items: center; gap: 4px; padding: 0; border: 0; background: none; color: var(--dp-accent); font-size: inherit; cursor: pointer; }
  .srclink:hover { text-decoration: underline; }
  .detail { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
  header { display: grid; gap: 7px; }
  h2 { font-size: 19px; line-height: 1.3; }
  .wrap { flex-wrap: wrap; }
  .basis { display: flex; align-items: center; gap: 6px; color: var(--dp-muted); }
  .basis.isstale { color: var(--dp-warn-text); }
  .body { display: grid; gap: 10px; }
  .body > p { color: var(--dp-fg); }
  .rec { display: flex; gap: 7px; align-items: flex-start; color: var(--dp-fg); }
  .rec b { font-weight: 500; color: var(--dp-strong); }
  .proposal { padding: 10px 12px; border-left: 3px solid var(--dp-accent); background: var(--dp-accent-soft); border-radius: 0 var(--dp-radius) var(--dp-radius) 0; display: grid; gap: 3px; }
  .proposal .eyebrow { color: var(--dp-accent); }
  .move { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; padding: 10px 12px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-surface); }
  .move > div { display: grid; gap: 2px; }
  .move .nums { margin-left: auto; }
  .milestones ol { margin: 4px 0 0; padding-left: 18px; color: var(--dp-fg); }
  .related { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .related p { flex-basis: 100%; }
  .ev { display: grid; gap: 8px; }
  footer { position: sticky; bottom: 0; z-index: 2; display: grid; gap: 6px; padding: 10px 0 10px; border-top: 1px solid var(--dp-border); background: var(--dp-bg); box-shadow: 0 -10px 16px -12px rgba(15, 20, 30, .12); }
  kbd { font-family: var(--dp-mono); font-size: 10.5px; padding: 0 4px; border: 1px solid var(--dp-border-strong); border-radius: 4px; background: var(--dp-card); }
</style>
