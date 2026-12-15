<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import Icon from "./Icon.svelte";
  import { attention, glance, reportIcon, runLabel } from "../lib/report";
  let { review, onpick }: { review: Review; onpick: (id: string) => void } = $props();

  let open = $state(true);
  const reports = $derived(review.reportItems);
  const flagged = $derived(reports.filter((i) => attention(i.report!).n).length);
  const arrow = { up: "arrowUp", down: "arrowDown", flat: "arrowRight" } as const;
</script>

<section class="strip" class:closed={!open} aria-label="This week's reports">
  <div class="head">
    <strong class="sm">This week's reports</strong>
    <span class="xs muted">{review.request.bundle ? `${review.request.bundle.title}: ` : ""}{reports.length} reports · {review.readCount} read · {flagged} with something to look at · nothing to decide here</span>
    <span class="grow"></span>
    <button class="btn ghost sm" onclick={() => (open = !open)}>{open ? "Collapse" : "Expand"}</button>
  </div>
  {#if open}
    <div class="cards">
      {#each reports as it (it.id)}
        {@const r = it.report!}
        {@const att = attention(r)}
        {@const m = glance(r)}
        {@const raised = review.decisionsFrom(it.id).filter((d) => !review.decisions[d.id]).length}
        <button class="card" class:sel={review.selected === it.id} class:unread={!review.readAt[it.id]} onclick={() => onpick(it.id)}>
          <span class="top xs">
            <span class="ic"><Icon name={reportIcon(r.icon)} size={13} /></span>
            <span class="name trunc">{it.title}</span>
            {#if !review.readAt[it.id]}<span class="dot" title="Not opened yet"></span>{/if}
          </span>
          {#if r.run && (r.run.status === "held" || r.run.status === "failed")}
            <span class="big held">{runLabel(r.run)}</span>
            <span class="xs muted sub">{r.run.note}</span>
          {:else if m}
            <span class="big">{m.value}</span>
            <span class="xs sub">
              <span class="muted">{m.label}</span>
              {#if m.delta}<span class="d {m.delta.good === true ? 'good' : m.delta.good === false ? 'bad' : ''}"><Icon name={arrow[m.delta.dir]} size={10} />{m.delta.text}</span>{/if}
            </span>
          {/if}
          <span class="foot xs">
            {#if att.n}<span class="att {att.tone}"><Icon name="warning" size={11} /> {att.n} to look at</span>{:else}<span class="faint">All clear</span>{/if}
            {#if raised}<span class="need"><Icon name="tray" size={11} /> {raised} decision{raised > 1 ? "s" : ""}</span>{/if}
            {#if r.run?.status === "partial"}<span class="faint">partial run</span>{/if}
          </span>
        </button>
      {/each}
    </div>
  {/if}
</section>

<style>
  .strip { border-bottom: 1px solid var(--dp-border); background: var(--dp-surface); }
  .head { display: flex; align-items: center; gap: 12px; padding: 6px 20px; }
  .head strong { font-weight: 500; color: var(--dp-strong); }
  .cards { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(176px, 1fr); gap: 8px; padding: 0 20px 12px; overflow-x: auto; }
  .card { display: grid; gap: 3px; align-content: start; padding: 9px 11px 8px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); text-align: left; cursor: pointer; box-shadow: var(--dp-shadow-sm); min-width: 0; }
  .card:hover { border-color: var(--dp-border-strong); }
  .card.sel { border-color: var(--dp-accent); box-shadow: 0 0 0 3px var(--dp-accent-soft); }
  .top { display: flex; align-items: center; gap: 6px; color: var(--dp-strong); font-weight: 500; }
  .ic { display: grid; place-items: center; width: 20px; height: 20px; border-radius: 6px; background: var(--dp-info-soft); color: var(--dp-info-text); flex: none; }
  .name { flex: 1; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dp-accent); flex: none; }
  .big { font-size: 20px; line-height: 1.2; color: var(--dp-strong); font-variant-numeric: tabular-nums; margin-top: 3px; }
  .big.held { font-size: 15px; line-height: 1.6; color: var(--dp-later); }
  .sub { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; min-height: 16px; }
  .d { display: inline-flex; align-items: center; gap: 2px; color: var(--dp-muted); }
  .d.good { color: var(--dp-ok-text); }
  .d.bad { color: var(--dp-danger-text); }
  .foot { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 4px; padding-top: 6px; border-top: 1px solid var(--dp-border); }
  .att { display: inline-flex; align-items: center; gap: 3px; color: var(--dp-info-text); }
  .att.warn { color: var(--dp-warn-text); }
  .att.danger { color: var(--dp-danger-text); }
  .need { display: inline-flex; align-items: center; gap: 3px; color: var(--dp-accent); font-weight: 500; }
</style>
