<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { isDecisionItem, type ReviewDecisions } from "diffpanel";
  import type { ArchiveClient, DecisionAnswer, DecisionClient, ExportClient, ReportClient, ReviewClient, ReviewSummary, SeriesClient, SeriesInstance, StaleClient, StoredReview, StreamStatus } from "../lib/api";
  import { isConflict } from "../lib/api";
  import { ARCHIVE_PATH, parseRoute, reviewPath, SCHEMA_PATH, type ItemDestination, type Route } from "../lib/route";
  import { setHostTools, type EditorBridge } from "../open-in/model";
  import type { HostClient } from "../settings/api";
  import { citedRepositories } from "../settings/repositories";
  import { HostSession } from "../settings/session.svelte";
  import Settings from "../settings/Settings.svelte";
  import ReviewScreen from "../review/ReviewScreen.svelte";
  import { standaloneReport } from "../reports/standalone/model";
  import ExportSheet from "../export/sheet/ExportSheet.svelte";
  import type { ExportChoice } from "../export/sheet/model";
  import SchemaDocs from "../schema-docs/SchemaDocs.svelte";
  import ArchiveActions from "../archive/ArchiveActions.svelte";
  import ArchivedBanner from "../archive/ArchivedBanner.svelte";
  import ArchivePage from "../archive/ArchivePage.svelte";
  import { doneAt } from "../archive/model";
  import { isArchived } from "../lib/sidebar";
  import JsonDrawer from "../submit/JsonDrawer.svelte";
  import SubmitActions from "../submit/SubmitActions.svelte";
  import SubmittedView from "../submit/SubmittedView.svelte";
  import { connection } from "./connection.svelte";
  import ReviewHeader from "./ReviewHeader.svelte";
  import ReviewSidebar from "./ReviewSidebar.svelte";
  import { matchesStale, type ReviewBasisCheck } from "../stale/model";

  const LIST_REFRESH_MS = 15_000;
  const RETRY_MIN_MS = 2_000;
  const RETRY_MAX_MS = 30_000;

  let { client, now, hostClient, editorBridge }: {
    client: ReviewClient & Partial<DecisionClient & ReportClient & StaleClient & ExportClient & SeriesClient & ArchiveClient>;
    now?: Date;
    hostClient?: HostClient;
    editorBridge?: EditorBridge;
  } = $props();
  const hostSession = $derived(hostClient && new HostSession(hostClient, folderChanged));
  let settingsOpen = $state(false);
  function openSettings() {
    settingsOpen = true;
    void hostSession?.refreshHost();
    // Settings lists the host's checkouts even from the review list, where no review has loaded them yet.
    void hostSession?.refreshFolders();
    // The Archive section shows once the host has answered: a first read that failed is tried again here.
    void hostSession?.autoArchive.refresh();
  }
  setHostTools({ getSession: () => hostSession, getBridge: () => editorBridge, openSettings });
  // Each loaded snapshot bumps loadCount. A decision's answer applies only when no snapshot loaded while it was
  // in flight; otherwise that snapshot may be newer, and the reload after the answer settles it.
  let loadCount = 0;
  // Each time the daemon may have taken a new checkout, a basis result from an earlier checkout becomes outdated.
  let folderGeneration = $state(0);
  // Bumped whenever an item is archived or restored here, or the list shows that one was elsewhere, so a mounted Archive page reloads even if the caller unmounted.
  let archiveRevision = $state(0);
  const answeredAt = new WeakMap<object, { target: Active | null; load: number; folderGeneration: number }>();
  // The checkout generation each review last completed a basis check for. After a folder save, a review waits for a
  // check at the new generation before a decision can be written. This outlives navigation and covers a save whose
  // reply arrives after the review is no longer shown.
  const checkedGeneration = new SvelteMap<string, number>();
  type WritePhase = "report" | "submit" | "refresh-after-submit";
  const writes = new SvelteMap<string, { revision: number; phase: WritePhase }>();

  function trackAnswer<Change, Answer extends ReviewDecisions>(
    apply: (id: string, revision: number, change: Change) => Promise<Answer>,
    phaseFor: (change: Change) => WritePhase | undefined,
  ) {
    return async (id: string, revision: number, change: Change) => {
      const before = { target: active, load: loadCount, folderGeneration };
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
  const currentRoute = () => parseRoute(location.pathname, location.hash);
  let route = $state<Route>(currentRoute());
  // An item entry remembers the report it came from and how many history entries ago it was.
  // Same-report anchor hops retain that origin without collapsing the browser's Back/Forward history.
  // Opening a series instance goes to another review: `fromReview` and `title` then name the report left behind.
  type ItemReturn = { itemId: string; steps: number; fromReview?: string; title?: string };
  let itemReturn = $state<ItemReturn | null>(history.state?.diffpanelItemReturn ?? null);
  // Archived reviews are listed too: the sidebar counts them and leaves them out of its groups.
  let reviews = $state<ReviewSummary[]>([]);
  let listLoaded = $state(false);
  let listError = $state<string | null>(null);
  // The sidebar folds by the current month, so the clock moves on with each list refresh.
  let clock = $state(new Date());
  let review = $state<StoredReview | null>(null);
  let basisCheck = $state<ReviewBasisCheck>();
  let basisError = $state<string>();
  let reviewState = $state<"idle" | "loading" | "ready" | "missing" | "error">("idle");
  let reviewError = $state<string | null>(null);
  let stream = $state<StreamStatus>("connecting");
  /** The lasting link of what is shown, which leads to the daemon that runs now. */
  const lasting = $derived(route && `${connection.links}${location.pathname}${location.hash}`);
  let json = $state(false);
  /** The report on screen, as the review screen reports it. */
  let shownReport = $state<string>();
  /** The open export sheet: the review and report it was opened on stay what it exports while the review refreshes behind it. */
  let exporting = $state<{ initial: ExportChoice; opener: HTMLElement; review: StoredReview; reportId?: string } | null>(null);
  let barHeight = $state(56);

  /** Opens the export sheet, and brings focus back to what opened it when it closes. */
  function openExport(initial: ExportChoice, opener: HTMLElement) {
    if (review) exporting = { initial, opener, review: $state.snapshot(review) as StoredReview, reportId: shownReport };
  }
  function closeExport() {
    const opener = exporting?.opener;
    exporting = null;
    void tick().then(() => {
      if (!opener?.isConnected || !focusOnBody()) return;
      if (reviewBehindList) holdFocus(opener);
      else opener.focus();
    });
  }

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
  /** Basis details checked for one snapshot of a review, at one checkout generation. */
  type CheckedBasis = { snapshot: ReviewDecisions; checked: ReviewBasisCheck; folderGeneration: number };

  function behindList({ request }: StoredReview): boolean {
    const listed = reviews.find((entry) => entry.reviewId === request.reviewId);
    return listed !== undefined && listed.revision > request.revision;
  }
  const reviewBehindList = $derived(review !== null && behindList(review));

  let catchUpNotice = $state<HTMLElement | null>(null);
  let reviewPane = $state<HTMLElement | null>(null);
  let submitActions = $state<SubmitActions>();
  /** What had focus before the catch-up notice took it. */
  let heldFocus: HTMLElement | null = null;
  const focusOnBody = () => !document.activeElement || document.activeElement === document.body;

  /** Moves focus to the catch-up notice, to go back to `from` once the newer snapshot shows. */
  function holdFocus(from: HTMLElement) {
    heldFocus = from;
    catchUpNotice?.focus({ preventScroll: true });
  }

  // The review is inert until a newer listed revision loads. A reader whose focus was in it, or in a confirmation
  // that closes with it, waits on the notice, then returns to the same control or else the bar's main action.
  // This reads focus before the page updates, because the update is what loses it.
  let wasBehind = false;
  $effect.pre(() => {
    const behind = reviewBehindList;
    if (behind === wasBehind) return;
    wasBehind = behind;
    const focused = document.activeElement;
    if (behind) {
      if (focused instanceof HTMLElement && focused !== document.body) void tick().then(() => {
        // An open sheet outside the review, the sidebar or another control the reader moved to keeps focus.
        if (reviewBehindList && (focusOnBody() || reviewPane?.contains(document.activeElement))) holdFocus(focused);
      });
      return;
    }
    const from = heldFocus;
    heldFocus = null;
    // Taken even when focus is not restored, so a later catch-up never returns to it.
    const opener = submitActions?.takeSavedOpener();
    if (!from || focused !== catchUpNotice) return;
    void tick().then(() => {
      if (reviewBehindList || !reviewPane || !focusOnBody()) return;
      if (from.isConnected) from.focus({ preventScroll: true });
      // The control may be gone or disabled in the newer revision.
      void submitActions?.refocus(opener);
    });
  });

  interface Retry {
    timer: ReturnType<typeof setTimeout> | null;
    delay: number;
  }
  const newRetry = (): Retry => ({ timer: null, delay: RETRY_MIN_MS });

  /** The routed review: one load at a time, retried with backoff after a failure, and its event stream. */
  interface Active {
    reviewId: string;
    closed: boolean;
    loading: Promise<boolean> | null;
    again: boolean;
    stop: (() => void) | null;
    snapshotRetry: Retry;
    streamRetry: Retry;
    retryingOlderSnapshot?: boolean;
    checking?: { revision: number; folderGeneration: number; promise: Promise<void>; token: object };
    pendingBasis?: CheckedBasis;
    /**
     * The newest store event cursor of any state this page accepted for the review, from a snapshot or a decision
     * answer. Anything carrying an older cursor is older than what the page shows, whatever order it arrived in.
     */
    cursor?: number;
    /** The newest revision the list was read again for. */
    listedFor?: number;
    /** The load count after the last answer without a cursor was shown; an older request cannot be ordered against it. */
    unorderedLoad?: number;
  }
  let active: Active | null = null;
  // A check whose evidence a matching guarded Submit has replaced still reloads the snapshot, but shows no details.
  const supersededChecks = new WeakSet<object>();

  /** Details describe one snapshot: its revision, state, submission time and ordered stale items. */
  function matchesBasisSnapshot(shown: ReviewDecisions, checked: ReviewDecisions) {
    return shown.revision === checked.revision && shown.state === checked.state &&
      shown.submittedAt === checked.submittedAt && matchesStale(shown.stale, checked.stale);
  }

  function refreshPinnedExport(target: Active, pinnedRevision: number) {
    void client.getReview(target.reviewId, pinnedRevision).then((updated) => {
      if (!target.closed && updated && exporting &&
        updated.request.reviewId === target.reviewId &&
        updated.request.revision === pinnedRevision &&
        exporting.review.request.reviewId === target.reviewId &&
        exporting.review.request.revision === pinnedRevision &&
        updated.cursor >= exporting.review.cursor) {
        exporting = {
          ...exporting,
          review: {
            ...exporting.review,
            backup: updated.backup,
            lastExport: updated.lastExport,
            exports: updated.exports,
            cursor: updated.cursor,
          },
        };
      }
    }).catch(() => undefined);
  }

  /** Shows a snapshot, dropping details and unchecked reasons that belong to a different one. */
  function showSnapshot(latest: StoredReview | null) {
    if (!review || !latest || !matchesBasisSnapshot(latest.decisions, review.decisions)) {
      basisCheck = undefined;
      basisError = undefined;
    }
    const previous = review;
    handOffArchiveFocus();
    review = latest;
    if (latest && exporting && exporting.review.request.reviewId === latest.request.reviewId) {
      if (latest.request.revision === exporting.review.request.revision) {
        if (latest.cursor >= exporting.review.cursor) {
          exporting = {
            ...exporting,
            review: {
              ...exporting.review,
              backup: latest.backup,
              lastExport: latest.lastExport,
              exports: latest.exports,
              cursor: latest.cursor,
            },
          };
        }
      } else if (previous?.request.revision === exporting.review.request.revision && active) {
        refreshPinnedExport(active, exporting.review.request.revision);
      }
    }
  }

  /** Gives a guarded Submit's check precedence over an in-flight re-check of the same snapshot. */
  function showSubmitBasis(target: Active, { checked, folderGeneration: generation }: CheckedBasis) {
    if (target.checking) supersededChecks.add(target.checking.token);
    basisCheck = checked;
    basisError = undefined;
    if (review) checkedGeneration.set(review.request.reviewId, Math.max(checkedGeneration.get(review.request.reviewId) ?? 0, generation));
  }

  function reload(target: Active | null = active) {
    if (!target || target.closed) return;
    if (target.loading) {
      target.again = true;
      return target.loading;
    }
    target.loading = Promise.resolve().then(() => load(target));
    return target.loading;
  }

  async function load(target: Active) {
    cancelRetry(target.snapshotRetry);
    target.retryingOlderSnapshot = false;
    let failed = false;
    let triedCatchUp = false;
    let triedNewer = false;
    try {
      if (target.closed) return false;
      do {
        target.again = false;
        try {
          const write = untrack(() => writes.get(target.reviewId));
          const pendingBasis = target.pendingBasis;
          const floor = target.cursor;
          const latest = await client.getReview(target.reviewId);
          if (target.closed) return false;
          if (latest && behindList(latest)) {
            // The list can see a publish while a review request is in flight. If the store stays behind, yield.
            if (!triedCatchUp) {
              triedCatchUp = true;
              target.again = true;
              continue;
            }
            target.again = false;
            target.retryingOlderSnapshot = true;
            throw new Error("The review list shows a newer revision. Retrying…");
          }
          // The second read is shown even with a lower cursor, unless a change was accepted while it was in flight.
          if (latest && target.cursor !== undefined && latest.cursor < target.cursor && (!triedNewer || target.cursor !== floor)) {
            // This read started before a change the page already accepted (a Clear, a Submit) and finished after it.
            // Showing it would bring the older state back, so read again. The second read starts after the accepted
            // change, so it is shown even with a lower cursor (a store restored from a backup counts from a lower one).
            triedNewer = true;
            target.again = true;
            continue;
          }
          if (write?.phase === "refresh-after-submit" && writes.get(target.reviewId) === write) writes.delete(target.reviewId);
          failed = false;
          target.snapshotRetry.delay = RETRY_MIN_MS;
          if (latest && typeof latest.cursor === "number") target.cursor = latest.cursor;
          showSnapshot(latest);
          if (pendingBasis && target.pendingBasis === pendingBasis) {
            target.pendingBasis = undefined;
            if (latest && (pendingBasis.snapshot.state !== "open" || pendingBasis.folderGeneration === folderGeneration) &&
              matchesBasisSnapshot(latest.decisions, pendingBasis.snapshot)) {
              showSubmitBasis(target, pendingBasis);
            }
          }
          loadCount += 1;
          reviewState = latest ? "ready" : "missing";
          reviewError = null;
          if (latest) openStream(target, latest.cursor);
          // A publish can restore an archived review, or move a run to another series: the list says so. Once per revision.
          const listed = reviews.find((entry) => entry.reviewId === target.reviewId);
          if (latest && listed && (isArchived(listed) || listed.series) && listed.revision < latest.request.revision && latest.request.revision > (target.listedFor ?? 0)) {
            target.listedFor = latest.request.revision;
            void loadList();
          }
        } catch (error) {
          if (target.closed) return false;
          failed = true;
          reviewError = message(error);
          if (!review) reviewState = "error";
        }
      } while (target.again && !target.closed);
    } finally {
      target.loading = null;
    }
    if (failed) scheduleRetry(target, target.snapshotRetry);
    return !failed;
  }

  function cancelRetry(retry: Retry) {
    if (retry.timer !== null) clearTimeout(retry.timer);
    retry.timer = null;
  }

  function scheduleRetry(target: Active, retry: Retry) {
    if (target.closed || retry.timer !== null) return;
    retry.timer = setTimeout(() => {
      retry.timer = null;
      // A load already in flight or waiting on snapshot backoff can supply the reconnect cursor.
      if (target.loading || target.snapshotRetry.timer !== null) return;
      reload(target);
    }, retry.delay);
    retry.delay = Math.min(retry.delay * 2, RETRY_MAX_MS);
  }

  // Each event reloads the review. A hidden tab holds no stream, so open tabs never use up the browser's
  // connections to the daemon; the tab reloads and resumes from the new cursor when it is shown again.
  function openStream(target: Active, cursor: number) {
    // A list refresh can load a newer snapshot while the stream is still waiting to reconnect.
    if (target.stop || target.closed || target.streamRetry.timer !== null || hidden()) return;
    target.stop = client.watch(target.reviewId, cursor, {
      onevent(event) {
        if (!target.retryingOlderSnapshot) reload(target);
        if (event.kind === "submitted" || event.kind === "reopened") void loadList();
        const pinned = exporting;
        if (pinned &&
          (event.kind === "backup_status" || event.kind === "export_ready") &&
          event.revision === pinned.review.request.revision &&
          pinned.review.request.revision !== review?.request.revision) {
          refreshPinnedExport(target, pinned.review.request.revision);
        }
      },
      onstatus(status) {
        if (target.closed) return;
        stream = status;
        if (status === "live") target.streamRetry.delay = RETRY_MIN_MS;
        // The browser gave up on the stream (for example a 503 while the daemon restarts): drop it and load
        // a fresh snapshot after a backoff, which opens a new stream from its cursor.
        if (status === "offline") {
          closeStream(target);
          scheduleRetry(target, target.streamRetry);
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
    const target = active;
    if (!target || target.snapshotRetry.timer !== null) return;
    const listed = reviews.find((entry) => entry.reviewId === target.reviewId);
    const behind = !!listed && !!review && review.request.reviewId === listed.reviewId && listed.revision !== review.request.revision;
    if (behind || reviewState === "missing" || reviewState === "error" || reviewError) reload();
  }

  let listing: Promise<void> | null = null;
  let listAgain = false;
  // List reads are numbered as they start: a read shows every change that finished before it started.
  let listReads = 0;
  let shownListRead = 0;
  // The next read is for a change made on this page, which the Archive page already knows about.
  let ownArchiveChange = false;
  const archivedIds = (list: readonly ReviewSummary[]) => list.filter(isArchived).map((entry) => entry.reviewId).sort().join("\n");
  function loadList(): Promise<void> {
    if (listing) {
      listAgain = true;
      return listing;
    }
    listing = (async () => {
      do {
        listAgain = false;
        const read = ++listReads;
        const own = ownArchiveChange;
        ownArchiveChange = false;
        try {
          const latest = await client.listReviews({ includeArchived: true });
          const changedElsewhere = listLoaded && !own && archivedIds(latest) !== archivedIds(reviews);
          handOffArchiveFocus();
          reviews = latest;
          shownListRead = read;
          if (changedElsewhere) archiveRevision += 1;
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

  const activeSummary = $derived(reviews.find((entry) => entry.reviewId === activeId));

  /** Call before an update that may take a focused archive control away (the banner's, or the series button): the header's gets its focus. */
  function handOffArchiveFocus() {
    const held = document.activeElement?.closest("[data-archive-control]");
    if (held) void tick().then(() => {
      if (!held.isConnected && (!document.activeElement || document.activeElement === document.body)) {
        mainPane?.querySelector<HTMLElement>("[data-archive-toggle]")?.focus();
      }
    });
  }

  function restoreFromBanner(reviewId: string) {
    return changeArchive(reviewId, false, async () => client.unarchiveReview?.(reviewId));
  }

  /** An item was archived or restored: settles once the lists show it. */
  function archiveChanged() {
    archiveRevision += 1;
    ownArchiveChange = true;
    return loadList();
  }

  // Reviews with an archive or restore under way, shared by the header and the banner.
  const archiving = new SvelteSet<string>();
  // Archives and restores go out one at a time from every screen. A series covers other reviews too, so a slow request
  // can then never land after a later choice for any of them.
  let archiveTurn: Promise<unknown> = Promise.resolve();
  function inTurn<T>(change: () => Promise<T>): Promise<T> {
    const turn = archiveTurn.then(change);
    archiveTurn = turn.catch(() => undefined);
    return turn;
  }
  const archivePageClient = $derived({
    listReviews: client.listReviews.bind(client),
    getReview: client.getReview.bind(client),
    getSeries: client.getSeries?.bind(client),
    unarchiveReview: client.unarchiveReview && ((reviewId: string) => inTurn(async () => client.unarchiveReview?.(reviewId))),
    unarchiveSeries: client.unarchiveSeries && ((seriesId: string) => inTurn(async () => (await client.unarchiveSeries?.(seriesId)) ?? { reviewIds: [] })),
  });

  /**
   * Archives or restores from a review's screen, and settles once the lists show it. `change` can run after another
   * review has opened, so it must hold the ID it was pressed for and not read what is on screen.
   */
  async function changeArchive(reviewId: string, archive: boolean, change: () => Promise<void | { reviewIds: string[] }>) {
    if (archiving.has(reviewId)) return;
    archiving.add(reviewId);
    try {
      const covered = new Set((await inTurn(change))?.reviewIds ?? [reviewId]);
      const before = listReads;
      await archiveChanged();
      // The host has made the change even when the list could not be read since: show it until the next refresh.
      if (shownListRead <= before) {
        const state = archive ? { archivedAt: new Date().toISOString(), archivedBy: "owner" as const } : { archivedAt: undefined, archivedBy: undefined };
        handOffArchiveFocus();
        reviews = reviews.map((entry) => (covered.has(entry.reviewId) ? { ...entry, ...state } : entry));
      }
    } catch (error) {
      // The host may have made the change before the reply was lost.
      void archiveChanged();
      throw error;
    } finally {
      archiving.delete(reviewId);
    }
  }

  /** Changing or clearing a decision deletes the item's agent progress in storage: the shown copy drops it with the decision. */
  function progressAfter(current: StoredReview, answer: ReviewDecisions): StoredReview["progress"] {
    const after = new Map(answer.decisions.map((decision) => [decision.itemId, JSON.stringify(decision)]));
    const dropped = new Set(current.decisions.decisions.filter((decision) => after.get(decision.itemId) !== JSON.stringify(decision)).map(({ itemId }) => itemId));
    return dropped.size ? current.progress.filter(({ itemId }) => !dropped.has(itemId)) : current.progress;
  }

  /** A decision's answer shows at once; the reload after it settles any change that raced with it. */
  function applied(next: DecisionAnswer) {
    const started = answeredAt.get(next);
    if (!started?.target || started.target !== active || !review || next.reviewId !== review.request.reviewId ||
        next.revision !== review.request.revision) {
      // Returning to a review before its write settles still needs a fresh snapshot to release its Submit lock.
      return active?.reviewId === next.reviewId ? reload(active) : undefined;
    }
    const target = started.target;
    // The cursor and the basis check describe the response, not the decisions document, which stays strict.
    const { basisCheck: checked, cursor, ...answer } = next;
    // With a cursor, the answer shows when it is newer than every state accepted so far, even if a snapshot loaded
    // while it was in flight; an older answer (a late item answer after a newer Submit) is ignored. An answer with no
    // cursor, or the same cursor as the shown state, shows only when no snapshot loaded meanwhile.
    const quiet = started.load === loadCount;
    // An answer with no cursor (a report receipt) that was applied after this one was requested may be newer than it,
    // and its place in the order is unknown, so the answer then falls back to the no-snapshot-meanwhile rule.
    const ordered = typeof cursor === "number" && target.cursor !== undefined && started.load >= (target.unorderedLoad ?? 0);
    const newest = !ordered ? quiet : cursor > target.cursor! || (cursor === target.cursor && quiet);
    if (newest) {
      showSnapshot({ ...review, decisions: answer, progress: progressAfter(review, answer) });
      loadCount += 1;
      if (typeof cursor === "number") target.cursor = Math.max(target.cursor ?? cursor, cursor);
      else target.unorderedLoad = loadCount;
    }
    // The checked details describe the checkout that was current when the answer was requested.
    const pendingBasis = checked && (answer.state !== "open" || started.folderGeneration === folderGeneration)
      ? { snapshot: answer, checked, folderGeneration: started.folderGeneration }
      : undefined;
    // The post-Submit GET can install matching details as it unlocks the sheet.
    if (pendingBasis) target.pendingBasis = pendingBasis;
    const refreshed = reload(target);
    if (!pendingBasis || !refreshed) return refreshed;
    return refreshed.then(async (loaded) => {
      if (active !== target || review?.request.revision !== next.revision) return loaded;
      if (answer.state === "open" && started.folderGeneration !== folderGeneration) return loaded;
      if (!loaded) {
        // A failed guarded Submit reload needs an explicit re-check. A submitted review can recover its details on retry.
        if (answer.state === "open" && target.pendingBasis === pendingBasis) target.pendingBasis = undefined;
        return false;
      }
      if (matchesBasisSnapshot(review.decisions, answer)) {
        // A snapshot read that already consumed the evidence installed it or discarded it. A newer check supplies the details.
        if (target.pendingBasis === pendingBasis) {
          target.pendingBasis = undefined;
          showSubmitBasis(target, pendingBasis);
        }
      } else if (answer.state === "open" && review.decisions.state === "open") {
        // An open guarded Submit is waiting for an updated sheet, so reconcile any newer basis results.
        try {
          await recheck();
        } catch {
          return false;
        }
      }
      return loaded;
    });
  }

  /** A saved folder replaces the checkout every shown basis result was computed from. */
  function folderChanged() {
    folderGeneration += 1;
    const target = active;
    if (!client.recheck || !target || !review || !openWithBases) return;
    basisCheck = undefined;
    retryBasis();
  }

  function retryBasis() {
    basisError = undefined;
    void recheck()?.catch(() => {});
  }

  /** Share the page-open and Submit checks when they overlap on the same revision and checkout. */
  function recheck(): Promise<void> | undefined {
    const target = active;
    const check = client.recheck?.bind(client);
    if (!check || !target || !review || review.request.reviewId !== target.reviewId) return;
    const { reviewId, revision } = review.request;
    const generation = folderGeneration;
    const prior = target.checking;
    // A check that a guarded Submit superseded shows nothing, so a new one queues behind it.
    if (prior?.revision === revision && prior.folderGeneration === generation && !supersededChecks.has(prior.token)) return prior.promise;
    const stillShowing = () => active === target && folderGeneration === generation &&
      review?.request.revision === revision && review.decisions.state === "open";
    const token = {};
    const isCurrentCheck = () => !supersededChecks.has(token);
    const promise = (async () => {
      // An older check can still persist its stale list. Let it settle before checking the new checkout.
      await prior?.promise.catch(() => {});
      if (!stillShowing()) return;
      // Another tab can persist a different stale list between the check and our snapshot GET.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const { decisions, basisCheck: checked } = await check(reviewId, revision);
        if (!stillShowing()) return;
        const loaded = await reload(target);
        if (!stillShowing() || !isCurrentCheck()) return;
        if (!loaded || !review) throw new Error("Could not load the review after checking its basis.");
        if (matchesBasisSnapshot(review.decisions, decisions)) {
          basisCheck = checked;
          basisError = undefined;
          checkedGeneration.set(reviewId, generation);
          return;
        }
      }
      throw new Error("The stale items changed while checking their basis.");
    })().catch((failure: unknown) => {
      if (!isCurrentCheck()) return;
      if (stillShowing()) {
        const conflict = isConflict(failure);
        basisCheck = undefined;
        basisError = conflict ? "The review changed during the check." : message(failure);
        if (conflict) reload(target);
      }
      throw failure;
    }).finally(() => {
      if (target.checking?.promise === promise) target.checking = undefined;
    });
    target.checking = { revision, folderGeneration: generation, promise, token };
    return promise;
  }

  const basisRevision = $derived(review && `${review.request.reviewId}/${review.request.revision}`);
  const openWithBases = $derived(review?.decisions.state === "open" && review.request.items.some((item) =>
    isDecisionItem(item) && item.basis.some(({ kind }) => kind === "git" || kind === "linear")));
  const checkingBasis = $derived(Boolean(client.recheck && openWithBases && !basisCheck && !basisError));
  const folderCheckPending = $derived(Boolean(client.recheck && openWithBases && review && (checkedGeneration.get(review.request.reviewId) ?? 0) < folderGeneration));
  // Decisions wait for the result for the saved checkout, including while a save or a failed check is unresolved.
  const decisionsWaitForBasis = $derived(checkingBasis || folderCheckPending || Boolean(client.recheck && openWithBases && hostSession?.folderSaving));
  $effect(() => {
    if (basisRevision && checkingBasis && !submitting) void untrack(recheck)?.catch(() => {});
  });

  function showRoute(next: Route, restartSchema = false) {
    const changed = route.kind !== next.kind ||
      (route.kind === "review" && next.kind === "review" && route.reviewId !== next.reviewId);
    if (changed || restartSchema) mainPane?.scrollTo?.({ top: 0 });
    route = next;
  }

  /** Opens a review, the list (null), or the page at `page`. */
  function navigate(reviewId: string | null, page?: typeof SCHEMA_PATH | typeof ARCHIVE_PATH) {
    // Refresh the current review in place, keeping the selected item and its history.
    if (route.kind === "review" && route.reviewId === reviewId) {
      const path = reviewPath(route.reviewId, route.item);
      if (location.pathname + location.hash !== path) history.replaceState(history.state, "", path);
      // Opening the review already shown is an explicit retry for both the snapshot and the stream.
      if (active) cancelRetry(active.streamRetry);
      reload();
      return;
    }
    const path = page ?? (reviewId === null ? "/" : reviewPath(reviewId));
    if (location.pathname + location.hash !== path) history.pushState(null, "", path);
    itemReturn = null;
    // The sidebar schema link opens the top, including when a reader is at a schema section.
    showRoute(parseRoute(path), page === SCHEMA_PATH);
  }

  function openItem(destination: ItemDestination, from: string | null, linked: boolean) {
    if (route.kind !== "review") return;
    const { reviewId, item } = route;
    const path = reviewPath(reviewId, destination);
    // A bare review URL chooses its default item on load. Preserve the item the owner actually saw.
    if (!item && from !== null) history.replaceState(null, "", reviewPath(reviewId, { itemId: from }));
    if (path !== location.pathname + location.search + location.hash) {
      if (linked && from !== null && from !== destination.itemId) {
        itemReturn = { itemId: from, steps: 1 };
      } else if (item?.itemId === destination.itemId && itemReturn) {
        itemReturn = { ...itemReturn, steps: itemReturn.steps + 1 };
      } else {
        itemReturn = null;
      }
      // History state is structured-cloned, which rejects a reactive proxy: store a plain copy.
      history.pushState({ diffpanelItemReturn: itemReturn && { ...itemReturn } }, "", path);
    }
    showRoute({ kind: "review", reviewId, item: destination });
  }

  /** Opens a report of another review, an earlier instance of a series, with Back returning to the report it left. */
  function openInstance(instance: SeriesInstance, from: { itemId: string; title: string }) {
    if (route.kind !== "review") return;
    const destination = { itemId: instance.itemId };
    itemReturn = { itemId: from.itemId, steps: 1, fromReview: route.reviewId, title: from.title };
    // A bare review URL chooses its default item on load. Preserve the report the owner was reading.
    if (!route.item) history.replaceState(null, "", reviewPath(route.reviewId, { itemId: from.itemId }));
    history.pushState({ diffpanelItemReturn: { ...itemReturn } }, "", reviewPath(instance.reviewId, destination));
    showRoute({ kind: "review", reviewId: instance.reviewId, item: destination });
  }

  function backToReport() {
    if (itemReturn) history.go(-itemReturn.steps);
  }

  onMount(() => {
    void loadList();
    void hostSession?.appearance.refresh();
    void hostSession?.autoArchive.refresh();
    const timer = setInterval(() => void loadList(), LIST_REFRESH_MS);
    const onpop = (event: PopStateEvent) => {
      itemReturn = event.state?.diffpanelItemReturn ?? null;
      showRoute(currentRoute());
    };
    const onfocus = () => {
      void loadList();
      void hostSession?.appearance.refresh();
      void hostSession?.autoArchive.refresh();
      if (activeId || settingsOpen) void hostSession?.refreshHost();
      if (activeId) void hostSession?.refreshFolders();
    };
    const onvisibility = () => {
      if (!active) return;
      if (hidden()) {
        closeStream(active);
        stream = "connecting";
      } else {
        reload();
        if (exporting && exporting.review.request.reviewId === active.reviewId &&
          exporting.review.request.revision !== review?.request.revision) {
          refreshPinnedExport(active, exporting.review.request.revision);
        }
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
      void session.refreshHost();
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
    const target: Active = { reviewId, closed: false, loading: null, again: false, stop: null, snapshotRetry: newRetry(), streamRetry: newRetry() };
    active = target;
    untrack(() => {
      review = null;
      reviewState = "loading";
      reviewError = null;
      basisCheck = undefined;
      basisError = undefined;
      stream = "connecting";
      json = false;
      exporting = null;
    });
    reload(target);
    return () => {
      target.closed = true;
      closeStream(target);
      cancelRetry(target.snapshotRetry);
      cancelRetry(target.streamRetry);
      if (active === target) active = null;
    };
  });
</script>

<div class="app" class:cut={connection.lost}>
  {#if connection.lost}
    <p class="lost" role="alert">
      <span><strong>Diffpanel has stopped or started again.</strong> This page no longer updates, and new decisions are not saved.</span>
      <a class="btn sm" href={lasting}>Open again</a>
    </p>
  {/if}
  <ReviewSidebar {reviews} {activeId} now={now ?? clock} loading={!listLoaded} unavailable={listError !== null}
    schemaOpen={route.kind === "schema"} archiveOpen={route.kind === "archive"} autoArchiveDays={hostSession?.autoArchive.days} appearance={hostSession?.appearance}
    onopen={(reviewId) => navigate(reviewId)} onschema={() => navigate(null, SCHEMA_PATH)} onarchive={() => navigate(null, ARCHIVE_PATH)} onsettings={hostSession ? openSettings : undefined} />
  <main bind:this={mainPane} style:--dp-bar-height="{barHeight}px">
    {#if listError && !connection.lost}
      <p class="notice xs" role="alert">Could not load the review list: {listError}</p>
    {/if}
    {#if route.kind === "review"}
      {#if reviewState === "ready" && review?.request.reviewId === route.reviewId}
        {@const shown = review}
        {#if reviewBehindList}
          <div class="catch-up" role="group" aria-label="Review update" tabindex="-1" bind:this={catchUpNotice}>
            {#if reviewError}
              <p class="notice xs" role="alert">Could not load the newer revision: {reviewError}</p>
            {:else}
              <p class="notice xs" role="status">Loading the newer review revision…</p>
            {/if}
          </div>
        {/if}
        <!-- Keep the editor and its draft comments mounted until the newer snapshot arrives. -->
        <div class:behind={reviewBehindList} inert={reviewBehindList} bind:this={reviewPane}>
          {#if activeSummary && isArchived(activeSummary) && client.unarchiveReview}
            {#key shown.request.reviewId}
              <ArchivedBanner archivedAt={activeSummary.archivedAt} archivedBy={activeSummary.archivedBy ?? "owner"}
                doneAt={activeSummary.revision === shown.request.revision ? doneAt(activeSummary, shown) : null}
                busy={archiving.has(activeSummary.reviewId)}
                onrestore={() => restoreFromBanner(shown.request.reviewId)} />
            {/key}
          {/if}
          <ReviewHeader review={shown} {stream} bind:barHeight>
            {#snippet actions()}
              {#key shown.request.reviewId}
                <SubmitActions bind:this={submitActions} review={shown} client={standaloneReport(shown.request) && shown.decisions.state === "open" ? undefined : decisions} checkingBasis={decisionsWaitForBasis} folderSaving={Boolean(hostSession?.folderSaving)} onrecheck={client.recheck && openWithBases ? recheck : undefined}
                  revisionPending={reviewBehindList} {json} {submitting} {reportWriting} onjson={() => (json = !json)} onexport={client.writeExport && ((opener) => openExport("review", opener))} onupdate={applied} onreload={() => reload()}>
                  {#snippet leading()}
                    {#if activeSummary}<ArchiveActions summary={activeSummary} revision={shown.request.revision} {client} busy={archiving.has(activeSummary.reviewId)}
                      onrun={(change) => changeArchive(shown.request.reviewId, !isArchived(activeSummary), change)} />{/if}
                  {/snippet}
                </SubmitActions>
              {/key}
            {/snippet}
          </ReviewHeader>
          {#if checkingBasis}<p class="notice xs" role="status">Re-checking item bases…</p>{/if}
          {#if folderCheckPending && basisError}
            <div class="notice xs" role="alert">
              Could not re-check item bases for the saved folder: {basisError}
              <button type="button" class="btn sm" onclick={retryBasis}>Retry basis check</button>
            </div>
          {/if}
          {#if reviewError && !reviewBehindList && !connection.lost}<p class="notice xs" role="alert">Could not refresh this review: {reviewError}</p>{/if}
          {#if shown.decisions.state === "submitted"}<SubmittedView review={shown} onjson={() => (json = true)} />{/if}
          {#key shown.request.reviewId}
            <ReviewScreen review={shown} client={decisions} {reportClient} {submitting} {reportWriting} checkingBasis={decisionsWaitForBasis} {basisCheck} {basisError} onrefresh={client.requestRefresh?.bind(client)} loadSeries={client.getSeries?.bind(client)}
              navigation={{
                destination: route.item, open: openItem, back: backToReport, openInstance,
                // A return to another review has no item here to go back to; its title stands in.
                ...(itemReturn?.fromReview === undefined ? { backTo: itemReturn?.itemId } : { backTitle: itemReturn.title }),
              }}
              onreload={() => reload()} onupdate={applied} bind:shownReport
              onexport={client.writeExport && ((opener) => openExport("report", opener))} />
          {/key}
          {#if exporting && client.writeExport}
            <ExportSheet
              review={exporting.review}
              client={{ writeExport: client.writeExport.bind(client), exportForm: client.exportForm?.bind(client), downloadExport: client.downloadExport }}
              reportId={exporting.reportId}
              initial={exporting.initial}
              backup={shown.request.revision === exporting.review.request.revision ? (shown.backup ?? null) : (exporting.review.backup ?? null)}
              lastExport={shown.request.revision === exporting.review.request.revision ? (shown.lastExport ?? null) : (exporting.review.lastExport ?? null)}
              exports={shown.request.revision === exporting.review.request.revision ? shown.exports : exporting.review.exports}
              onclose={closeExport}
            />
          {/if}
          {#if json}<JsonDrawer review={shown} onclose={() => (json = false)} />{/if}
        </div>
      {:else if reviewState === "missing"}
        <div class="empty"><h1>Review not found</h1><p class="muted sm">Diffpanel has no review with this ID. It may have been removed, or the link is incomplete.</p></div>
      {:else if reviewState === "error"}
        <div class="empty"><h1>Could not load this review</h1><p class="muted sm">{reviewError}</p></div>
      {:else}
        <div class="empty"><p class="muted sm">Loading…</p></div>
      {/if}
    {:else if route.kind === "schema"}
      <SchemaDocs />
    {:else if route.kind === "archive"}
      <ArchivePage client={archivePageClient} refresh={archiveRevision} autoArchive={hostSession?.autoArchive.days} loadSettings={hostClient && (() => hostClient.getSettings())} onopen={(reviewId) => navigate(reviewId)} onchange={() => void archiveChanged()} />
    {:else if route.kind === "home"}
      <div class="empty">
        <h1>Reviews</h1>
        <p class="muted sm">{!listLoaded ? (listError ? "The review list is not available yet." : "Loading…") : reviews.some((r) => !isArchived(r) && r.state === "open" && r.decisionItems !== 0) ? "Pick a review from the list." : listError ? "The review list could not be refreshed." : "Nothing is waiting for you. Agents post reviews here over MCP."}</p>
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
  .app.cut { display: grid; grid-template: auto minmax(0, 1fr) / auto minmax(0, 1fr); }
  .lost { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; margin: 0; padding: 8px 20px; background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  main { flex: 1; min-width: 0; overflow: auto; position: relative; }
  .empty { display: grid; gap: 6px; padding: 48px 20px; max-width: 560px; }
  .notice { margin: 8px 20px 0; padding: 6px 10px; border-radius: 7px; background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .catch-up { position: sticky; top: 0; height: 0; display: flow-root; }
  /* The wrapper has no height, so the notice inside it shows the ring. */
  .catch-up:focus { outline: none; }
  .catch-up:focus-visible .notice { outline: 2px solid var(--dp-accent); outline-offset: 2px; }
  .behind { visibility: hidden; }
</style>
