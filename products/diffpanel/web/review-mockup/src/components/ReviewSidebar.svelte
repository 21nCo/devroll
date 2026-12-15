<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import { settings } from "../lib/settings.svelte";
  import Icon from "./Icon.svelte";
  type Key = "monday" | "vite" | "audit" | "roadmap";
  type Page = Key | "contract" | "schema";
  let { reviews, page, onopen }: { reviews: Record<Key, Review>; page: Page; onopen: (p: Page) => void } = $props();

  let collapsed = $state(false);
  let q = $state("");
  const all = $derived(
    (Object.entries(reviews) as [Key, Review][])
      .map(([key, r]) => ({ key, r }))
      .sort((a, b) => Date.parse(b.r.request.createdAt) - Date.parse(a.r.request.createdAt)),
  );
  const match = (r: Review) => {
    const t = q.trim().toLowerCase();
    return !t || `${r.request.title} ${r.request.requestedBy.agent} ${r.request.origin?.label ?? ""}`.toLowerCase().includes(t);
  };
  const sections = $derived([
    { id: "open", title: "Needs you", rows: all.filter(({ r }) => !r.submitted && r.decisionItems.length && match(r)), empty: "Nothing waiting for you." },
    { id: "reports", title: "Reports", rows: all.filter(({ r }) => !r.decisionItems.length && match(r)), empty: "Standalone reports land here." },
    { id: "done", title: "Submitted", rows: all.filter(({ r }) => r.submitted && match(r)), empty: "Submitted reviews move here, newest first. Older ones fold by month." },
  ]);
  const waiting = $derived(all.filter(({ r }) => !r.submitted && r.decisionItems.length).length);
  const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
</script>

<aside class="side" class:collapsed aria-label="Reviews">
  <div class="brandrow">
    <a class="brand" href="#/audit?state=undecided" aria-label="Diffpanel">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M3.5 5.5L10.4 3V21L3.5 18.5V5.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
        <path d="M20.5 5.5L13.6 3V21L20.5 18.5V5.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
        <path d="M5.5 12H8.5M7 10.5V13.5M15.5 12H18.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      </svg>
      {#if !collapsed}<span>Diffpanel</span><span class="local xs">local</span>{/if}
    </a>
    <button class="iconbtn" onclick={() => (collapsed = !collapsed)} aria-label={collapsed ? "Show the review list" : "Hide the review list"} title={collapsed ? "Show reviews" : "Hide reviews"}>
      <Icon name="sidebar" size={16} />
    </button>
  </div>

  {#if collapsed}
    <nav class="rail">
      {#each all as { key, r }}
        <button class="railitem" class:on={page === key} onclick={() => onopen(key)} title={r.request.title}>
          <Icon name={r.submitted ? "checkCircle" : "tray"} size={17} />
          {#if !r.submitted && r.openIds.length}<span class="badge">{r.openIds.length}</span>{/if}
        </button>
      {/each}
    </nav>
  {:else}
    <label class="search">
      <Icon name="search" size={14} />
      <input placeholder="Filter reviews" bind:value={q} aria-label="Filter reviews" />
    </label>
    <nav class="lists">
      {#each sections as sec (sec.id)}
        <div class="sechead xs"><span>{sec.title}</span><span class="faint">{sec.rows.length}</span></div>
        {#each sec.rows as { key, r } (key)}
          {@const total = r.decisionItems.length}
          {@const reps = r.reportItems.length}
          <button class="row" class:on={page === key} onclick={() => onopen(key)}>
            <span class="t">{r.request.title}</span>
            <span class="meta xs">
              <span>{r.request.requestedBy.agent}</span><span class="faint">·</span><span>{day(r.request.createdAt)}</span>
              <span class="grow"></span>
              {#if r.staleIds.length && !r.submitted}<span class="stale" title="{r.staleIds.length} stale"><Icon name="warning" size={11} /> {r.staleIds.length}</span>{/if}
              {#if reps}<span class="reps" title="{reps} reports, {r.readCount} read"><Icon name="report" size={11} /> {reps}</span>{/if}
              {#if total}<span class="faint" title="Decisions">{r.decidedCount}/{total}</span>{:else}<span class="faint">{r.readCount ? "read" : "new"}</span>{/if}
            </span>
            {#if total}<span class="mini" aria-hidden="true"><span style="width:{(r.decidedCount / total) * 100}%"></span></span>{/if}
          </button>
        {:else}
          <p class="empty xs faint">{q ? "No match." : sec.empty}</p>
        {/each}
      {/each}
    </nav>
  {/if}

  <div class="foot">
    <button class="navitem" class:on={page === "schema"} onclick={() => onopen("schema")} title="Report schema">
      <Icon name="report" size={15} />{#if !collapsed}<span>Report schema</span>{/if}
    </button>
    <button class="navitem" class:on={page === "contract"} onclick={() => onopen("contract")} title="Agent contract">
      <Icon name="braces" size={15} />{#if !collapsed}<span>Agent contract</span>{/if}
    </button>
    <button class="navitem" onclick={() => (settings.open = true)} title="Settings">
      <Icon name="gear" size={15} />{#if !collapsed}<span>Settings</span>{/if}
    </button>
    {#if !collapsed}<p class="xs faint hint">{waiting} waiting · reviews from any agent over MCP</p>{/if}
  </div>
</aside>

<style>
  .side { flex: none; width: 248px; display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--dp-border); background: var(--dp-surface); transition: width .18s; }
  .side.collapsed { width: 52px; }
  .brandrow { display: flex; align-items: center; gap: 6px; height: 50px; padding: 0 8px 0 14px; }
  .collapsed .brandrow { flex-direction: column; justify-content: center; height: auto; padding: 12px 0 6px; gap: 8px; }
  .brand { display: inline-flex; align-items: center; gap: 7px; flex: 1; color: var(--dp-strong); font-weight: 500; }
  .collapsed .brand { flex: none; }
  .brand:hover { text-decoration: none; }
  .local { padding: 1px 6px; border-radius: 999px; background: var(--dp-sunken); color: var(--dp-muted); font-weight: 400; }
  .iconbtn { display: grid; place-items: center; width: 28px; height: 28px; border: 0; border-radius: 7px; background: transparent; color: var(--dp-muted); cursor: pointer; }
  .iconbtn:hover { background: var(--dp-hover); color: var(--dp-strong); }
  .search { display: flex; align-items: center; gap: 6px; margin: 0 10px 6px; padding: 0 8px; height: 30px; border: 1px solid var(--dp-border); border-radius: 7px; background: var(--dp-card); color: var(--dp-faint); }
  .search input { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; font: inherit; font-size: var(--dp-text-sm); color: var(--dp-fg); }
  .lists { flex: 1; min-height: 0; overflow: auto; padding: 0 6px 10px; }
  .sechead { display: flex; justify-content: space-between; padding: 12px 8px 4px; font-weight: 500; color: var(--dp-muted); }
  .row { display: grid; gap: 4px; width: 100%; padding: 8px; border: 0; border-radius: 8px; background: transparent; text-align: left; cursor: pointer; }
  .row:hover { background: var(--dp-hover); }
  .row.on { background: var(--dp-card); box-shadow: inset 0 0 0 1px var(--dp-border-strong), var(--dp-shadow-sm); }
  .t { font-size: var(--dp-text-sm); color: var(--dp-strong); line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .meta { display: flex; align-items: center; gap: 4px; color: var(--dp-muted); }
  .reps { display: inline-flex; align-items: center; gap: 2px; color: var(--dp-faint); }
  .stale { display: inline-flex; align-items: center; gap: 2px; color: var(--dp-warn-text); }
  .mini { display: block; height: 3px; border-radius: 2px; background: var(--dp-sunken); overflow: hidden; }
  .mini span { display: block; height: 100%; background: var(--dp-ok); transition: width .3s; }
  .empty { padding: 2px 8px 6px; margin: 0; }
  .rail { flex: 1; display: grid; align-content: start; justify-items: center; gap: 4px; padding-top: 6px; }
  .railitem { position: relative; display: grid; place-items: center; width: 36px; height: 36px; border: 0; border-radius: 8px; background: transparent; color: var(--dp-muted); cursor: pointer; }
  .railitem:hover { background: var(--dp-hover); }
  .railitem.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: inset 0 0 0 1px var(--dp-border-strong); }
  .badge { position: absolute; top: 2px; right: 1px; min-width: 15px; height: 15px; padding: 0 3px; border-radius: 8px; background: var(--dp-accent); color: #fff; font-size: 9.5px; line-height: 15px; text-align: center; }
  .foot { display: grid; gap: 2px; padding: 8px 6px 10px; border-top: 1px solid var(--dp-border); }
  .navitem { display: flex; align-items: center; gap: 8px; height: 30px; padding: 0 8px; border: 0; border-radius: 7px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-sm); cursor: pointer; }
  .collapsed .navitem { justify-content: center; padding: 0; }
  .navitem:hover { background: var(--dp-hover); color: var(--dp-strong); }
  .navitem.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .hint { padding: 4px 8px 0; margin: 0; }
</style>
