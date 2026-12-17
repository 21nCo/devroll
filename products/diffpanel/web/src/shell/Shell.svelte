<script lang="ts">
  import { onMount, untrack } from "svelte";
  import type { ReviewClient, ReviewSummary, StoredReview, StreamStatus } from "../lib/api";
  import { parseRoute, reviewPath, type Route } from "../lib/route";
  import ReviewHeader from "./ReviewHeader.svelte";
  import ReviewSidebar from "./ReviewSidebar.svelte";

  const LIST_REFRESH_MS = 15_000;

  let { client, now }: { client: ReviewClient; now?: Date } = $props();

  let route = $state<Route>(parseRoute(location.pathname));
  let reviews = $state<ReviewSummary[]>([]);
  let listError = $state<string | null>(null);
  let review = $state<StoredReview | null>(null);
  let reviewState = $state<"idle" | "loading" | "ready" | "missing" | "error">("idle");
  let reviewError = $state<string | null>(null);
  let stream = $state<StreamStatus>("connecting");

  const activeId = $derived(route.kind === "review" ? route.reviewId : null);
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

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
        } catch (error) {
          listError = message(error);
        }
      } while (listAgain);
    })().finally(() => (listing = null));
    return listing;
  }

  function navigate(reviewId: string | null) {
    const path = reviewId === null ? "/" : reviewPath(reviewId);
    if (location.pathname !== path) history.pushState(null, "", path);
    route = parseRoute(path);
  }

  onMount(() => {
    void loadList();
    const timer = setInterval(() => void loadList(), LIST_REFRESH_MS);
    const onpop = () => (route = parseRoute(location.pathname));
    const onfocus = () => void loadList();
    addEventListener("popstate", onpop);
    addEventListener("focus", onfocus);
    return () => {
      clearInterval(timer);
      removeEventListener("popstate", onpop);
      removeEventListener("focus", onfocus);
    };
  });

  // Load the routed review, then follow its event stream. Each event reloads the review, one load at a time,
  // so a slow response never replaces a newer one.
  $effect(() => {
    const reviewId = activeId;
    if (reviewId === null) {
      untrack(() => {
        review = null;
        reviewState = "idle";
      });
      return;
    }
    let closed = false;
    let stop: (() => void) | null = null;
    let loading = false;
    let again = false;

    async function load(): Promise<StoredReview | null | undefined> {
      if (loading) {
        again = true;
        return undefined;
      }
      loading = true;
      let latest: StoredReview | null | undefined;
      try {
        do {
          again = false;
          try {
            latest = await client.getReview(reviewId!);
            if (closed) return undefined;
            review = latest;
            reviewState = latest ? "ready" : "missing";
            reviewError = null;
          } catch (error) {
            if (closed) return undefined;
            reviewError = message(error);
            if (!review) reviewState = "error";
          }
        } while (again && !closed);
      } finally {
        loading = false;
      }
      return latest;
    }

    untrack(() => {
      review = null;
      reviewState = "loading";
      reviewError = null;
      stream = "connecting";
    });
    void load().then((loaded) => {
      if (closed || !loaded) return;
      stop = client.watch(reviewId, loaded.cursor, {
        onevent(event) {
          void load();
          if (event.kind === "submitted" || event.kind === "reopened") void loadList();
        },
        onstatus(status) {
          if (!closed) stream = status;
        },
      });
    });
    return () => {
      closed = true;
      stop?.();
    };
  });
</script>

<div class="app">
  <ReviewSidebar {reviews} {activeId} {now} onopen={navigate} />
  <main>
    {#if listError}
      <p class="notice xs" role="alert">Could not load the review list: {listError}</p>
    {/if}
    {#if route.kind === "review"}
      {#if reviewState === "ready" && review}
        <ReviewHeader {review} {stream} />
        {#if reviewError}<p class="notice xs" role="alert">Could not refresh this review: {reviewError}</p>{/if}
      {:else if reviewState === "missing"}
        <div class="empty"><h1>Review not found</h1><p class="muted sm">Diffpanel has no review with this ID. It may have been removed, or the link is incomplete.</p></div>
      {:else if reviewState === "error"}
        <div class="empty"><h1>Could not load this review</h1><p class="muted sm">{reviewError}</p></div>
      {:else}
        <div class="empty"><p class="muted sm">Loading…</p></div>
      {/if}
    {:else if route.kind === "home"}
      <div class="empty">
        <h1>Reviews</h1>
        <p class="muted sm">{reviews.some((r) => r.state === "open") ? "Pick a review from the list." : "Nothing is waiting for you. Agents post reviews here over MCP."}</p>
      </div>
    {:else}
      <div class="empty"><h1>Page not found</h1><p class="muted sm"><a href="/" onclick={(event) => { event.preventDefault(); navigate(null); }}>Open the review list</a></p></div>
    {/if}
  </main>
</div>

<style>
  .app { display: flex; height: 100vh; }
  main { flex: 1; min-width: 0; overflow: auto; position: relative; }
  .empty { display: grid; gap: 6px; padding: 48px 20px; max-width: 560px; }
  .notice { margin: 8px 20px 0; padding: 6px 10px; border-radius: 7px; background: var(--dp-warn-soft); color: var(--dp-warn-text); }
</style>
