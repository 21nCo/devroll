<script lang="ts">
  import type { ReviewSummary } from "../lib/api";
  import { formatDay } from "../lib/review";
  import { ARCHIVE_PATH, parseRoute, reviewPath, SCHEMA_PATH } from "../lib/route";
  import { groupReviews, isArchived, normalizeFilter, type ReportEntry } from "../lib/sidebar";
  import { formatInstanceDate } from "../reports/series/model";
  import { isReportSummary } from "../reports/standalone/model";
  import { onMount, tick } from "svelte";
  import type { AppearanceSetting } from "../settings/appearance.svelte";
  import AppearanceControl from "../settings/AppearanceControl.svelte";
  import Icon from "./Icon.svelte";

  let { reviews, activeId = null, now = new Date(), loading = false, unavailable = false, schemaOpen = false, archiveOpen = false, autoArchiveDays, appearance, onopen, onschema, onarchive, onsettings }: {
    reviews: readonly ReviewSummary[];
    activeId?: string | null;
    now?: Date;
    /** The list has not loaded yet: show no counts or empty states. */
    loading?: boolean;
    /** The last list request failed: rows it loaded before stay, but an empty section no longer means there is nothing. */
    unavailable?: boolean;
    /** The report schema page is showing. */
    schemaOpen?: boolean;
    /** The setting Settings changes too. */
    appearance?: AppearanceSetting;
    /** The Archive page is showing. */
    archiveOpen?: boolean;
    /** The host's auto-archive age in days, null for Never, or undefined when not known. */
    autoArchiveDays?: number | null;
    onopen: (reviewId: string | null) => void;
    onschema?: () => void;
    onarchive?: () => void;
    onsettings?: (event: MouseEvent) => void;
  } = $props();

  // Narrow windows start with the rail, so the review keeps the width.
  const breakpoint = typeof matchMedia === "function" ? matchMedia("(max-width: 640px)") : null;
  let narrow = $state(breakpoint?.matches ?? false);
  let collapsed = $state(breakpoint?.matches ?? false);
  let sidebar: HTMLElement;

  function closeOutside(target: EventTarget | null) {
    if (narrow && !collapsed && target instanceof Node && !sidebar.contains(target)) collapsed = true;
  }

  function escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented || !narrow || collapsed) return;
    event.preventDefault();
    collapsed = true;
    sidebar.querySelector<HTMLButtonElement>(".iconbtn")?.focus();
  }

  onMount(() => {
    if (!breakpoint) return;
    const resize = (event: MediaQueryListEvent) => {
      narrow = event.matches;
      // Resizing can put the list over a control that already has focus.
      if (document.activeElement !== document.body) closeOutside(document.activeElement);
    };
    if (typeof breakpoint.addEventListener === "function") {
      breakpoint.addEventListener("change", resize);
      return () => breakpoint.removeEventListener("change", resize);
    }
    breakpoint.addListener?.(resize);
    return () => breakpoint.removeListener?.(resize);
  });
  let filter = $state("");
  const groups = $derived(groupReviews(reviews, filter, now));
  const all = $derived(groupReviews(reviews, "", now));
  const rail = $derived([
    ...all.open.map((review) => ({ review, title: review.title, reviewIds: [review.reviewId] })),
    ...all.reports.map(({ review, title, reviewIds }) => ({ review, title, reviewIds })),
    ...[...all.submitted, ...all.older.flatMap((fold) => fold.reviews)].map((review) => ({ review, title: review.title, reviewIds: [review.reviewId] })),
  ]);

  // A refresh can draw the focused review again in another section, which drops its focus to the page. This reads the
  // focus before the lists update, because the update is what loses it. Both effects follow `all`, which the list and the
  // rail share: reading `groups` or `rail` here would build the one that is not showing.
  let heldReview: string | null = null;
  $effect.pre(() => {
    void all;
    heldReview = null;
    const held = document.activeElement;
    if (!held?.matches(".row, .railitem") || !sidebar.contains(held)) return;
    const route = parseRoute(held.getAttribute("href") ?? "");
    if (route.kind === "review") heldReview = route.reviewId;
  });
  // Right after the lists update, not a tick later: by then the shell gives focus on the page to its catch-up notice.
  $effect(() => {
    void all;
    if (heldReview !== null) followReview(heldReview);
    heldReview = null;
  });

  /** Gives focus that fell to the page to the link that now stands for the review. */
  function followReview(reviewId: string) {
    if (document.activeElement && document.activeElement !== document.body) return;
    const entry = all.reports.find(({ reviewIds }) => reviewIds.includes(reviewId));
    const href = reviewPath(entry?.review.reviewId ?? reviewId);
    const link = [...sidebar.querySelectorAll<HTMLElement>(".row, .railitem")].find((item) => item.getAttribute("href") === href);
    // A link in a closed month cannot take focus, so the month's own line does.
    const target = link?.closest("details:not([open])")?.querySelector<HTMLElement>("summary") ?? link;
    target?.focus({ preventScroll: true });
  }
  const waiting = $derived(all.open.length);
  const archivedCount = $derived(reviews.filter(isArchived).length);
  const filtering = $derived(!!filter.trim());
  const submittedCount = $derived(all.submitted.length + all.older.reduce((n, fold) => n + fold.reviews.length, 0));
  /** Whether a section's count can be shown: a zero is only known from a list that loaded. */
  const known = (count: number) => count > 0 || (!loading && !unavailable);

  // Folds the reader opened or closed, by filter and month. A list refresh builds new folds, so the choice lives
  // here. A filter opens the folds it matches until the reader closes one; a new filter starts open again.
  let foldChoice = $state<Record<string, boolean>>({});
  const choiceKey = (key: string) => `${normalizeFilter(filter)}\n${key}`;
  const foldOpen = (key: string, members: readonly ReviewSummary[]) =>
    foldChoice[choiceKey(key)] ?? (filtering || members.some((review) => review.reviewId === activeId));
  function toggled(event: Event, key: string, members: readonly ReviewSummary[]) {
    const open = (event.currentTarget as HTMLDetailsElement).open;
    // Settling on the computed state is not the reader's choice.
    if (open !== foldOpen(key, members)) foldChoice[choiceKey(key)] = open;
  }

  /** Opens a review, the list (null), or the page at `page`. */
  function open(event: MouseEvent, reviewId: string | null, page?: typeof SCHEMA_PATH | typeof ARCHIVE_PATH) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!collapsed && narrow) {
      const side = (event.currentTarget as HTMLElement).closest("aside");
      const focused = document.activeElement;
      collapsed = true;
      // The picked row leaves the page with the list. Links that survive the collapse keep focus.
      if (focused && side && side.contains(focused)) void tick().then(() => {
        if (focused.isConnected || document.activeElement !== document.body) return;
        const rail = [...side.querySelectorAll<HTMLElement>(".railitem, .navitem")];
        const href = page ?? (reviewId === null ? null : reviewPath(reviewId));
        const target = href === null ? null : rail.find((item) => item.getAttribute("href") === href);
        (target ?? side.querySelector<HTMLElement>(".iconbtn"))?.focus();
      });
    }
    if (page === SCHEMA_PATH) onschema?.();
    else if (page === ARCHIVE_PATH) onarchive?.();
    else onopen(reviewId);
  }
</script>

{#snippet row(review: ReviewSummary)}
  <a class="row" class:on={review.reviewId === activeId} href={reviewPath(review.reviewId)} aria-current={review.reviewId === activeId ? "page" : undefined} onclick={(event) => open(event, review.reviewId)}>
    <span class="t">{review.title}</span>
    <span class="meta xs">
      <span>{formatDay(review.state === "submitted" && review.submittedAt ? review.submittedAt : review.createdAt)}</span>
      <span class="faint">·</span>
      <span>{`revision ${review.revision}`}</span>
    </span>
  </a>
{/snippet}

{#snippet reportRow({ review, title, editions, reviewIds }: ReportEntry)}
  {@const on = activeId !== null && reviewIds.includes(activeId)}
  <a class="row" class:on href={reviewPath(review.reviewId)} aria-current={on ? "page" : undefined} onclick={(event) => open(event, review.reviewId)}>
    <span class="t">{title}</span>
    <span class="meta xs">
      {#if editions}
        <span>{review.instanceDate ? `Latest ${formatInstanceDate(review.instanceDate)}` : formatDay(review.createdAt)}</span>
        <span class="faint">·</span>
        <span>Series · {editions} {editions === 1 ? "edition" : "editions"}</span>
      {:else}
        <span>{formatDay(review.state === "submitted" && review.submittedAt ? review.submittedAt : review.createdAt)}</span>
        <span class="faint">·</span>
        <span>Report</span>
      {/if}
    </span>
  </a>
{/snippet}

<svelte:window onkeydown={escape} onpointerdown={(event) => closeOutside(event.target)} />
<svelte:document onfocusin={(event) => closeOutside(event.target)} />

<aside bind:this={sidebar} class="side" class:collapsed class:narrow aria-label="Reviews">
  <div class="brandrow">
    <a class="brand" href="/" aria-label="Diffpanel" onclick={(event) => open(event, null)}>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M3.5 5.5L10.4 3V21L3.5 18.5V5.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
        <path d="M20.5 5.5L13.6 3V21L20.5 18.5V5.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
        <path d="M5.5 12H8.5M7 10.5V13.5M15.5 12H18.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      </svg>
      {#if !collapsed}<span>Diffpanel</span><span class="local xs">local</span>{/if}
    </a>
    <button class="iconbtn" onclick={() => (collapsed = !collapsed)} aria-expanded={!collapsed} aria-label={collapsed ? "Show the review list" : "Hide the review list"} title={collapsed ? "Show reviews" : "Hide reviews"}>
      <Icon name="sidebar" size={16} />
    </button>
  </div>

  {#if collapsed}
    <nav class="rail" aria-label="Reviews">
      {#each rail as { review, title, reviewIds } (review.reviewId)}
        {@const on = activeId !== null && reviewIds.includes(activeId)}
        <a class="railitem" class:on href={reviewPath(review.reviewId)} {title} aria-label="{title}, {isReportSummary(review) ? 'report' : review.state === 'submitted' ? 'submitted' : 'needs you'}" aria-current={on ? "page" : undefined} onclick={(event) => open(event, review.reviewId)}>
          <Icon name={isReportSummary(review) ? "report" : review.state === "submitted" ? "checkCircle" : "tray"} size={17} />
        </a>
      {/each}
      {#if onarchive}
        <a class="railitem" class:on={archiveOpen} href={ARCHIVE_PATH} title="Archive" aria-label="Archive" aria-current={archiveOpen ? "page" : undefined} onclick={(event) => open(event, null, ARCHIVE_PATH)}>
          <Icon name="archive" size={17} />
        </a>
      {/if}
    </nav>
  {:else}
    <label class="search">
      <Icon name="search" size={14} />
      <input placeholder="Filter reviews" bind:value={filter} aria-label="Filter reviews" />
    </label>
    <nav class="lists" aria-label="Reviews">
      <section aria-label="Needs you">
        <h2 class="sechead xs"><span>Needs you</span>{#if known(waiting)}<span class="faint">{groups.open.length}</span>{/if}</h2>
        {#each groups.open as review (review.reviewId)}
          {@render row(review)}
        {:else}
          <p class="empty xs faint">{known(waiting) ? (filtering ? "No match." : "Nothing waiting for you.") : unavailable ? "Review list unavailable." : "Loading…"}</p>
        {/each}
      </section>
      <!-- Reports have nothing to decide, so the section shows only while there is one to read. -->
      {#if groups.reports.length}
        <section aria-label="Reports">
          <h2 class="sechead xs"><span>Reports</span><span class="faint">{groups.reports.length}</span></h2>
          {#each groups.reports as entry (entry.review.reviewId)}
            {@render reportRow(entry)}
          {/each}
        </section>
      {/if}
      <section aria-label="Submitted">
        <h2 class="sechead xs"><span>Submitted</span>{#if known(submittedCount)}<span class="faint">{groups.submitted.length + groups.older.reduce((n, fold) => n + fold.reviews.length, 0)}</span>{/if}</h2>
        {#each groups.submitted as review (review.reviewId)}
          {@render row(review)}
        {/each}
        {#each groups.older as fold (fold.key)}
          <details class="fold" open={foldOpen(fold.key, fold.reviews)} ontoggle={(event) => toggled(event, fold.key, fold.reviews)}>
            <summary class="xs muted"><Icon name="caret" size={11} /><span>{fold.label}</span><span class="faint">{fold.reviews.length}</span></summary>
            {#each fold.reviews as review (review.reviewId)}
              {@render row(review)}
            {/each}
          </details>
        {/each}
        {#if known(submittedCount) && !groups.submitted.length && !groups.older.length}
          <p class="empty xs faint">{filtering ? "No match." : "Submitted reviews move here, newest first. Older ones fold by month."}</p>
        {/if}
      </section>
      <!-- Archived items leave the lists above; their page lists them. -->
      {#if onarchive}
        <a class="row archive" class:on={archiveOpen} href={ARCHIVE_PATH} aria-current={archiveOpen ? "page" : undefined} onclick={(event) => open(event, null, ARCHIVE_PATH)}>
          <span class="t"><Icon name="archive" size={14} /> Archive</span>
          <span class="meta xs">
            {#if known(archivedCount)}<span>{archivedCount} archived</span>{/if}
            {#if autoArchiveDays !== undefined}<span class="faint auto">{autoArchiveDays === null ? "auto off" : `auto after ${autoArchiveDays} days`}</span>{/if}
          </span>
        </a>
      {/if}
    </nav>
  {/if}

  <div class="foot">
    {#if onschema}
      <a class="navitem" class:on={schemaOpen} href={SCHEMA_PATH} title="Report schema" aria-label={collapsed ? "Report schema" : undefined} aria-current={schemaOpen ? "page" : undefined} onclick={(event) => open(event, null, SCHEMA_PATH)}>
        <Icon name="report" size={15} />{#if !collapsed}<span>Report schema</span>{/if}
      </a>
    {/if}
    {#if onsettings}
      <button type="button" class="navitem settings" title="Settings" aria-label={collapsed ? "Settings" : undefined} onclick={onsettings}>
        <Icon name="settings" size={15} />{#if !collapsed}<span>Settings</span>{/if}
      </button>
    {/if}
    {#if appearance?.canSet}
      <div class="appear"><AppearanceControl {appearance} compact vertical={collapsed} /></div>
      {#if appearance.error}<p role="alert" class="xs error" class:unseen={collapsed}>{appearance.error}</p>{/if}
    {/if}
    {#if !collapsed && known(waiting)}<p class="xs faint hint">{waiting} waiting · reviews from any agent over MCP</p>{/if}
  </div>
</aside>

<style>
  .side { --rail-width: 52px; --list-width: 248px; flex: none; width: var(--list-width); min-height: 0; display: flex; flex-direction: column; border-right: 1px solid var(--dp-border); background: var(--dp-surface); transition: width .18s; }
  .side.collapsed { width: var(--rail-width); }
  .side.narrow { max-width: 100vw; transition: none; }
  .side.narrow:not(.collapsed) {
    /* Reserve only the rail's width in the flex layout while the list overlaps the pane. */
    margin-inline-end: calc(var(--rail-width) - min(var(--list-width), 100vw));
    position: relative; z-index: 20; box-shadow: var(--dp-shadow);
  }
  .brandrow { display: flex; align-items: center; gap: 6px; height: 50px; padding: 0 8px 0 14px; }
  .collapsed .brandrow { flex-direction: column; justify-content: center; height: auto; padding: 12px 0 6px; gap: 8px; }
  .brand { display: inline-flex; align-items: center; gap: 7px; flex: 1; color: var(--dp-strong); font-weight: 500; }
  .collapsed .brand { flex: none; }
  .brand:hover { text-decoration: none; }
  .local { padding: 1px 6px; border-radius: 999px; background: var(--dp-sunken); color: var(--dp-muted); font-weight: 400; }
  .iconbtn { display: grid; place-items: center; width: 28px; height: 28px; border: 0; border-radius: 7px; background: transparent; color: var(--dp-muted); cursor: pointer; }
  .iconbtn:hover { background: var(--dp-hover); color: var(--dp-strong); }
  .search { display: flex; align-items: center; gap: 6px; margin: 0 10px 6px; padding: 0 8px; height: 30px; border: 1px solid var(--dp-border); border-radius: 7px; background: var(--dp-card); color: var(--dp-faint); }
  .search:focus-within { outline: 2px solid var(--dp-accent); outline-offset: 1px; }
  .search input { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; font: inherit; font-size: var(--dp-text-sm); color: var(--dp-fg); }
  .lists { flex: 1; min-height: 0; overflow: auto; padding: 0 6px 10px; }
  .sechead { display: flex; justify-content: space-between; margin: 0; padding: 12px 8px 4px; font-size: var(--dp-text-xs); font-weight: 500; color: var(--dp-muted); }
  .row { display: grid; gap: 4px; width: 100%; padding: 8px; border-radius: 8px; color: inherit; }
  .row:hover { background: var(--dp-hover); text-decoration: none; }
  .row.on { background: var(--dp-card); box-shadow: inset 0 0 0 1px var(--dp-border-strong), var(--dp-shadow-sm); }
  .t { font-size: var(--dp-text-sm); color: var(--dp-strong); line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
  .meta { display: flex; align-items: center; gap: 4px; color: var(--dp-muted); }
  .archive { margin-top: 12px; }
  .archive .t { display: flex; align-items: center; gap: 6px; }
  .auto { margin-left: auto; }
  .fold summary { display: flex; align-items: center; gap: 5px; padding: 6px 8px; cursor: pointer; list-style: none; }
  .fold summary::-webkit-details-marker { display: none; }
  .fold summary :global(.icon) { transform: rotate(-90deg); transition: transform .15s; }
  .fold[open] summary :global(.icon) { transform: none; }
  .empty { padding: 2px 8px 6px; margin: 0; }
  .rail { flex: 1; display: grid; align-content: start; justify-items: center; gap: 4px; padding-top: 6px; overflow: auto; }
  .railitem { position: relative; display: grid; place-items: center; width: 36px; height: 36px; border-radius: 8px; color: var(--dp-muted); }
  .railitem:hover { background: var(--dp-hover); }
  .railitem.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: inset 0 0 0 1px var(--dp-border-strong); }
  .foot { display: grid; gap: 2px; padding: 8px 6px 10px; border-top: 1px solid var(--dp-border); }
  .navitem { display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 8px; border-radius: 7px; color: var(--dp-muted); font-size: var(--dp-text-sm); }
  .settings { border: 0; background: transparent; cursor: pointer; }
  .navitem:hover { background: var(--dp-hover); color: var(--dp-strong); text-decoration: none; }
  .navitem.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: inset 0 0 0 1px var(--dp-border-strong); }
  .collapsed .navitem { justify-content: center; width: 36px; padding: 0; margin: 0 auto; }
  .appear { display: flex; padding: 6px 8px 0; }
  .collapsed .appear { justify-content: center; padding-inline: 0; }
  .error { padding: 4px 8px 0; margin: 0; color: var(--dp-danger-text); overflow-wrap: anywhere; }
  /* The rail has no room for the message, so it is only announced there. */
  .unseen { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .hint { padding: 4px 8px 0; margin: 0; }
</style>
