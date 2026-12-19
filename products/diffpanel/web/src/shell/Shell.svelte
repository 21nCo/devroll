<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import type { ReviewDecisions } from "diffpanel";
  import type { DecisionClient, ReportClient, ReviewClient, ReviewSummary, StoredReview, StreamStatus } from "../lib/api";
  import { parseRoute, reviewPath, SCHEMA_PATH, type Route } from "../lib/route";
  import { setHostTools, type EditorBridge } from "../open-in/model";
  import type { HostClient } from "../settings/api";
  import { citedRepositories } from "../settings/repositories";
  import { HostSession } from "../settings/session.svelte";
  import Settings from "../settings/Settings.svelte";
  import ReviewScreen from "../review/ReviewScreen.svelte";
  import SchemaDocs from "../schema-docs/SchemaDocs.svelte";
  import JsonDrawer from "../submit/JsonDrawer.svelte";
  import SubmitActions from "../submit/SubmitActions.svelte";
  import SubmittedView from "../submit/SubmittedView.svelte";
  import ReviewHeader from "./ReviewHeader.svelte";
  import ReviewSidebar from "./ReviewSidebar.svelte";

  const LIST_REFRESH_MS = 15_000;
  const RETRY_MIN_MS = 2_000;
  const RETRY_MAX_MS = 30_000;

  let { client, now, hostClient, editorBridge }: {
    client: ReviewClient & Partial<DecisionClient & ReportClient>;
    now?: Date;
    hostClient?: HostClient;
    editorBridge?: EditorBridge;
  } = $props();
  const hostSession = $derived(hostClient && new HostSession(hostClient));
  let settingsOpen = $state(false);
  function openSettings() {
    settingsOpen = true;
    void hostSession?.refreshHost();
    void hostSession?.refreshFolders();
  }
  setHostTools({ getSession: () => hostSession, getBridge: () => editorBridge, openSettings });
  // Each loaded snapshot bumps loadCount. A decision's answer applies only when no snapshot loaded while it was
  // in flight; otherwise that snapshot may be newer, and the reload after the answer settles it.
  let loadCount = 0;
  const answeredAt = new WeakMap<object, number>();
  type WritePhase = "report" | "submit" | "refresh-after-submit";
  const writes = new SvelteMap<string, { revision: number; phase: WritePhase }>();

  function trackAnswer<Change>(
    apply: (id: string, revision: number, change: Change) => Promise<ReviewDecisions>,
    phaseFor: (change: Change) => WritePhase | undefined,
  ) {
    return async (id: string, revision: number, change: Change) => {
      const before = loadCount;
      const phase = phaseFor(change);
      const pending = phase && { revision, phase };
      if (pending) writes.set(id, pending);
      try {
        const answer = await apply(id, revision, change);
        answeredAt.set(answer, before);
        // A concurrent snapshot or write may make the submit answer unsafe to apply directly. Keep writes locked
        // until a GET started after the submit has reconciled the state, even if that GET needs a retry.
        if (phase === "submit" && writes.get(id) === pending) writes.set(id, { revision, phase: "refresh-after-submit" });
        return answer;
      } finally {
        if (pending && writes.get(id) === pending) writes.delete(id);
      }
    };
  }
  const decisions = $derived(client.applyDecision && {
    applyDecision: trackAnswer(client.applyDecision.bind(client), (change) => change.type === "submit" ? "submit" : undefined),
  });
  const reportClient = $derived(client.applyReportChange && {
    applyReportChange: trackAnswer(client.applyReportChange.bind(client), (change) => change.type === "read-report" ? undefined : "report"),
  });

  let mainPane = $state<HTMLElement | null>(null);
  let route = $state<Route>(parseRoute(location.pathname));
  let reviews = $state<ReviewSummary[]>([]);
  let listLoaded = $state(false);
  let listError = $state<string | null>(null);
  // The sidebar folds by the current month, so the clock moves on with each list refresh.
  let clock = $state(new Date());
  let review = $state<StoredReview | null>(null);
  let reviewState = $state<"idle" | "loading" | "ready" | "missing" | "error">("idle");
  let reviewError = $state<string | null>(null);
  let stream = $state<StreamStatus>("connecting");
  let json = $state(false);
  let barHeight = $state(56);

  const activeId = $derived(route.kind === "review" ? route.reviewId : null);
  const writePhase = $derived.by(() => {
    if (!review) return undefined;
    const write = writes.get(review.request.reviewId);
    return write?.revision === review.request.revision ? write.phase : undefined;
  });
  const submitting = $derived(writePhase === "submit" || writePhase === "refresh-after-submit");
  const reportWriting = $derived(writePhase === "report");
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const hidden = () => document.visibilityState === "hidden";

  /** The routed review: one load at a time, retried with backoff after a failure, and its event stream. */
  interface Active {
    reviewId: string;
    closed: boolean;
    loading: boolean;
    again: boolean;
    stop: (() => void) | null;
    retry: ReturnType<typeof setTimeout> | null;
    delay: number;
  }
  let active: Active | null = null;

  function reload(target: Active | null = active) {
    if (!target || target.closed) return;
    if (target.loading) {
      target.again = true;
      return;
    }
    void load(target);
  }

  async function load(target: Active) {
    target.loading = true;
    if (target.retry) clearTimeout(target.retry);
    target.retry = null;
    let failed = false;
    try {
      do {
        target.again = false;
        try {
          const write = untrack(() => writes.get(target.reviewId));
          const latest = await client.getReview(target.reviewId);
          if (target.closed) return;
          if (write?.phase === "refresh-after-submit" && writes.get(target.reviewId) === write) writes.delete(target.reviewId);
          failed = false;
          review = latest;
          loadCount += 1;
          reviewState = latest ? "ready" : "missing";
          reviewError = null;
          if (latest) {
            target.delay = RETRY_MIN_MS;
            openStream(target, latest.cursor);
          }
        } catch (error) {
          if (target.closed) return;
          failed = true;
          reviewError = message(error);
          if (!review) reviewState = "error";
        }
      } while (target.again && !target.closed);
    } finally {
      target.loading = false;
    }
    if (failed) scheduleRetry(target);
  }

  function scheduleRetry(target: Active) {
    if (target.closed || target.retry) return;
    target.retry = setTimeout(() => reload(target), target.delay);
    target.delay = Math.min(target.delay * 2, RETRY_MAX_MS);
  }

  // Each event reloads the review. A hidden tab holds no stream, so open tabs never use up the browser's
  // connections to the daemon; the tab reloads and resumes from the new cursor when it is shown again.
  function openStream(target: Active, cursor: number) {
    if (target.stop || target.closed || hidden()) return;
    target.stop = client.watch(target.reviewId, cursor, {
      onevent(event) {
        reload(target);
        if (event.kind === "submitted" || event.kind === "reopened") void loadList();
      },
      onstatus(status) {
        if (target.closed) return;
        stream = status;
        // The browser gave up on the stream (for example a 503 while the daemon restarts): drop it and load
        // a fresh snapshot after a backoff, which opens a new stream from its cursor.
        if (status === "offline") {
          closeStream(target);
          scheduleRetry(target);
        }
      },
    });
  }

  function closeStream(target: Active) {
    target.stop?.();
    target.stop = null;
  }

  /** Reloads the routed review when the list shows a revision it has not loaded, or its last load did not succeed. */
  function syncActive() {
    // While a load is in flight, reload() queues one more after it, so a newer revision is never dropped.
    if (!active) return;
    const listed = reviews.find((entry) => entry.reviewId === active!.reviewId);
    const behind = !!listed && !!review && review.request.reviewId === listed.reviewId && listed.revision !== review.request.revision;
    if (behind || reviewState === "missing" || reviewState === "error" || reviewError) reload();
  }

  let listing: Promise<void> | null = null;
  let listAgain = false;
  function loadList(): Promise<void> {
    if (listing) {
      listAgain = true;
      return listing;
    }
    listing = (async () => {
      do {
        listAgain = false;
        try {
          reviews = await client.listReviews();
          listError = null;
          listLoaded = true;
          clock = new Date();
          syncActive();
        } catch (error) {
          listError = message(error);
        }
      } while (listAgain);
    })().finally(() => (listing = null));
    return listing;
  }

  /** A decision's answer shows at once; the reload after it settles any change that raced with it. */
  function applied(next: ReviewDecisions) {
    if (review && next.reviewId === review.request.reviewId && next.revision === review.request.revision &&
        answeredAt.get(next) === loadCount) {
      // Concurrent writes can answer out of order. Once one answer applies, reload for the rest.
      loadCount += 1;
      review = { ...review, decisions: next };
    }
    reload();
  }

  /** Opens a review, the list (null) or the schema page. */
  function navigate(reviewId: string | null, schema = false) {
    const path = schema ? SCHEMA_PATH : reviewId === null ? "/" : reviewPath(reviewId);
    // A path with a fragment (a section of the schema page) counts as elsewhere, so opening the page again starts at
    // its top. The main pane scrolls for every page, so a new page starts at its top too.
    const moved = location.pathname !== path;
    const again = schema && !moved;
    if (location.pathname + location.hash !== path) history.pushState(null, "", path);
    if (moved || again) mainPane?.scrollTo?.({ top: 0 });
    // Opening the review already shown loads it again, for example after a failed load.
    if (reviewId !== null && reviewId === activeId) reload();
    route = parseRoute(path);
  }

  onMount(() => {
    void loadList();
    const timer = setInterval(() => void loadList(), LIST_REFRESH_MS);
    const onpop = () => (route = parseRoute(location.pathname));
    const onfocus = () => {
      void loadList();
      if (activeId || settingsOpen) {
        void hostSession?.refreshHost();
        void hostSession?.refreshFolders();
      }
    };
    const onvisibility = () => {
      if (!active) return;
      if (hidden()) {
        closeStream(active);
        stream = "connecting";
      } else {
        reload();
        void loadList();
      }
    };
    addEventListener("popstate", onpop);
    addEventListener("focus", onfocus);
    document.addEventListener("visibilitychange", onvisibility);
    return () => {
      clearInterval(timer);
      removeEventListener("popstate", onpop);
      removeEventListener("focus", onfocus);
      document.removeEventListener("visibilitychange", onvisibility);
    };
  });

  $effect(() => {
    const session = hostSession;
    if (session && activeId !== null) untrack(() => {
      if (!session.host) void session.refreshHost();
      void session.refreshFolders();
    });
  });

  $effect(() => {
    const reviewId = activeId;
    if (reviewId === null) {
      untrack(() => {
        review = null;
        reviewState = "idle";
        reviewError = null;
      });
      return;
    }
    const target: Active = { reviewId, closed: false, loading: false, again: false, stop: null, retry: null, delay: RETRY_MIN_MS };
    active = target;
    untrack(() => {
      review = null;
      reviewState = "loading";
      reviewError = null;
      stream = "connecting";
      json = false;
    });
    reload(target);
    return () => {
      target.closed = true;
      closeStream(target);
      if (target.retry) clearTimeout(target.retry);
      if (active === target) active = null;
    };
  });
</script>

<div class="app">
  <ReviewSidebar {reviews} {activeId} now={now ?? clock} loading={!listLoaded} schemaOpen={route.kind === "schema"} onopen={navigate} onschema={() => navigate(null, true)} onsettings={hostSession ? openSettings : undefined} />
  <main bind:this={mainPane} style:--dp-bar-height="{barHeight}px">
    {#if listError}
      <p class="notice xs" role="alert">Could not load the review list: {listError}</p>
    {/if}
    {#if route.kind === "review"}
      {#if reviewState === "ready" && review}
        {@const shown = review}
        <ReviewHeader review={shown} {stream} bind:barHeight>
          {#snippet actions()}
            {#key shown.request.reviewId}
              <SubmitActions review={shown} client={decisions} {json} {submitting} {reportWriting} onjson={() => (json = !json)} onupdate={applied} onreload={() => reload()} />
            {/key}
          {/snippet}
        </ReviewHeader>
        {#if reviewError}<p class="notice xs" role="alert">Could not refresh this review: {reviewError}</p>{/if}
        {#if shown.decisions.state === "submitted"}<SubmittedView review={shown} onjson={() => (json = true)} />{/if}
        {#key shown.request.reviewId}
          <ReviewScreen review={shown} client={decisions} {reportClient} {submitting} {reportWriting} onreload={() => reload()} onupdate={applied} />
        {/key}
        {#if json}<JsonDrawer review={shown} onclose={() => (json = false)} />{/if}
      {:else if reviewState === "missing"}
        <div class="empty"><h1>Review not found</h1><p class="muted sm">Diffpanel has no review with this ID. It may have been removed, or the link is incomplete.</p></div>
      {:else if reviewState === "error"}
        <div class="empty"><h1>Could not load this review</h1><p class="muted sm">{reviewError}</p></div>
      {:else}
        <div class="empty"><p class="muted sm">Loading…</p></div>
      {/if}
    {:else if route.kind === "schema"}
      <SchemaDocs />
    {:else if route.kind === "home"}
      <div class="empty">
        <h1>Reviews</h1>
        <p class="muted sm">{!listLoaded ? (listError ? "The review list is not available yet." : "Loading…") : reviews.some((r) => r.state === "open") ? "Pick a review from the list." : "Nothing is waiting for you. Agents post reviews here over MCP."}</p>
      </div>
    {:else}
      <div class="empty"><h1>Page not found</h1><p class="muted sm"><a href="/" onclick={(event) => { event.preventDefault(); navigate(null); }}>Open the review list</a></p></div>
    {/if}
  </main>
</div>

{#if settingsOpen && hostSession}
  <Settings session={hostSession} repositoryNames={citedRepositories(review?.request)}
    hostName={editorBridge?.currentEditor === "cursor" ? "the Cursor extension" : editorBridge ? "the VS Code extension" : undefined}
    onclose={() => (settingsOpen = false)} />
{/if}

<style>
  .app { display: flex; height: 100vh; }
  main { flex: 1; min-width: 0; overflow: auto; position: relative; }
  .empty { display: grid; gap: 6px; padding: 48px 20px; max-width: 560px; }
  .notice { margin: 8px 20px 0; padding: 6px 10px; border-radius: 7px; background: var(--dp-warn-soft); color: var(--dp-warn-text); }
</style>
