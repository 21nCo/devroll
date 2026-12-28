<script lang="ts">
  import { onMount, untrack } from "svelte";
  import {
    exportUrl, type BackupStatus as ReviewBackupStatus, type ExportClient, type ExportFormPreview, type ExportWritten, type LastExport, type StoredReview,
  } from "../../lib/api";
  import Icon from "../../shell/Icon.svelte";
  import { plural } from "../../submit/model";
  import { portal } from "../../submit/portal";
  import BackupStatus from "../backup/BackupStatus.svelte";
  import { bundleFiles } from "../model";
  import { exportPlan, formReason, type ExportChoice } from "./model";

  let { review, client, reportId, initial = "review", backup, lastExport, exports: reviewExports, onclose }: {
    review: StoredReview;
    client: ExportClient;
    /** The report on screen: the one "This report" exports. Absent when the review is on a decision. */
    reportId?: string;
    initial?: ExportChoice;
    /** Live backup status for this revision; falls back to `review.backup` when omitted. */
    backup?: ReviewBackupStatus | null;
    /** Live latest export for this revision; falls back to `review.lastExport` when omitted. */
    lastExport?: LastExport | null;
    /** Live per-scope exports for this revision; falls back to `review.exports` when omitted. */
    exports?: LastExport[];
    onclose: () => void;
  } = $props();

  const { reviewId, revision } = $derived(review.request);
  const currentBackup = $derived(backup !== undefined ? backup : (review.backup ?? null));
  const currentLastExport = $derived(lastExport !== undefined ? lastExport : (review.lastExport ?? null));
  const currentExports = $derived(
    reviewExports !== undefined ? reviewExports : (review.exports ?? (currentLastExport ? [currentLastExport] : [])),
  );
  const report = $derived(review.request.items.find((item) => item.id === reportId));
  // Scope is a choice only when one report is a part of the review.
  const choosable = $derived(!!report && review.request.items.length > 1);
  let picked = $state<ExportChoice>(untrack(() => initial));
  const choice = $derived<ExportChoice>(choosable ? picked : "review");
  const plan = $derived(exportPlan(review, choice, reportId));

  // Keep a started pair for its other file even when the user switches scope.
  interface DownloadPair {
    id: string;
    requestedPage?: boolean;
    incomplete?: boolean;
  }
  const startedPairs = new Map<string, DownloadPair>();
  const downloadScope = $derived(JSON.stringify([reviewId, revision, plan.reportId]));
  // Returning to a scope gives a fresh preview and lets a new page download retry a previous incomplete page.
  const pair = $derived.by(() => {
    void downloadScope;
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  });
  const place = $derived(review.request.items.findIndex((item) => item.id === plan.reportId));
  function downloadUrl(format: "html" | "json" | "form", pairId?: string): string {
    return exportUrl(reviewId, revision, format, plan.reportId, { item: place < 0 ? undefined : place, pair: pairId });
  }
  /**
   * Gives the request of this click the pair ID. The browser reads the address right after the click's handlers; then the
   * link gets its drawn address back, so an address copied from it is still an export of its own.
   */
  function download({ currentTarget: link }: { currentTarget: HTMLAnchorElement }, format: "html" | "json") {
    const previous = startedPairs.get(downloadScope);
    const retryPage = format === "html" && previous?.incomplete && previous.id !== pair;
    const current: DownloadPair = previous && !retryPage ? previous : { id: pair };
    startedPairs.set(downloadScope, current);
    link.href = downloadUrl(format, current.id);
    setTimeout(() => link.setAttribute("href", downloadUrl(format)));
    if (format === "html") {
      current.requestedPage = true;
      if (formUrl) checkForm(formUrl, current);
    }
  }
  /** The middle button follows a link too, but sends `auxclick` in place of `click`. The right button sends it as well. */
  function auxDownload(event: MouseEvent & { currentTarget: HTMLAnchorElement }, format: "html" | "json") {
    if (event.button === 1) download(event, format);
  }

  let sheet: HTMLElement | undefined = $state();
  let mounted = false;
  onMount(() => {
    mounted = true;
    sheet?.querySelector<HTMLElement>('[aria-pressed="true"], a[href]')?.focus();
  });

  let busy = $state(false);
  // What a save answered, with the revision and report it was asked for: it shows only while those are what the
  // sheet shows, so a save still in flight when the scope or the revision changes never reads as the new one.
  const target = $derived(`${revision}/${plan.reportId ?? ""}`);
  let outcome = $state<{ target: string; written?: ExportWritten; error?: string; backupAtSave?: ReviewBackupStatus | null } | null>(null);
  const written = $derived(outcome?.target === target ? outcome.written : undefined);
  const writtenReason = $derived(
    written?.form !== undefined && written.screenshots !== undefined && written.imageBytes !== undefined
      ? formReason({ form: written.form, screenshots: written.screenshots, imageBytes: written.imageBytes })
      : undefined,
  );
  const error = $derived(outcome?.target === target ? outcome.error : undefined);
  const scopeExport = $derived(
    currentExports.find((entry) =>
      choice === "review"
        ? entry.scope.kind === "review"
        : entry.scope.kind === "report" && entry.scope.itemId === plan.reportId) ?? null,
  );
  const anyPersistedExport = $derived(currentExports.length > 0 || currentLastExport !== null);
  function notNewerThanSavedBackup(candidate: ReviewBackupStatus, before: ReviewBackupStatus | null | undefined): boolean {
    if (!before) return false;
    if (candidate === before) return true;
    if (candidate.sequence !== undefined && before.sequence !== undefined) return candidate.sequence <= before.sequence;
    return candidate.step === before.step && candidate.updatedAt === before.updatedAt;
  }

  const effectiveBackup = $derived.by(() => {
    const scopeBound = scopeExport?.backup ?? null;
    const isOnlyOrLatestExport = scopeExport !== null && (currentExports.length <= 1 || scopeExport.sequence === currentLastExport?.sequence);
    // An eligible newer untagged status (for example an untagged retry on a single export) supersedes an older bound status.
    const untaggedSupersedesBound = scopeBound !== null &&
      isOnlyOrLatestExport &&
      currentBackup !== null &&
      currentBackup.exportSequence === undefined &&
      currentBackup.sequence !== undefined &&
      scopeBound.sequence !== undefined &&
      currentBackup.sequence > scopeBound.sequence &&
      currentBackup.sequence > scopeExport!.sequence;
    const candidate = untaggedSupersedesBound ? currentBackup : (scopeBound ?? currentBackup);
    if (!candidate) return null;
    if (written && notNewerThanSavedBackup(candidate, outcome?.backupAtSave)) return null;
    if (scopeBound && !untaggedSupersedesBound) return scopeBound;
    if (scopeExport) {
      if (candidate.exportSequence !== undefined) return candidate.exportSequence === scopeExport.sequence ? candidate : null;
      if (candidate.sequence !== undefined) {
        return isOnlyOrLatestExport && candidate.sequence > scopeExport.sequence ? candidate : null;
      }
      return isOnlyOrLatestExport ? candidate : null;
    }
    if (anyPersistedExport) return null;
    return candidate;
  });

  // Only the daemon knows how large the images become, so it says which form the export has. It keeps the images it read
  // for this pair, and the download uses them again.
  const formUrl = $derived.by(() => {
    const pairId = pair; // Track the visit even when the scope has no screenshots to preview.
    return plan.screenshots && client.exportForm ? downloadUrl("form", pairId) : undefined;
  });
  let checked = $state.raw<{ url: string; form?: ExportFormPreview }>();
  let formRequest: AbortController | undefined;
  function checkForm(url: string, downloaded?: DownloadPair) {
    formRequest?.abort();
    const stop = new AbortController();
    formRequest = stop;
    const endpoint = downloaded ? `${downloadUrl("form", downloaded.id)}&download=1` : url;
    void client.exportForm!(endpoint, stop.signal).then(
      (form) => {
        if (stop.signal.aborted) return;
        if (downloaded?.requestedPage) downloaded.incomplete = form.incomplete;
        // The file's form is known after a download, even when some images were missing.
        checked = { url, form: downloaded && form.incomplete ? { ...form, incomplete: false } : form };
      },
      () => { if (!stop.signal.aborted) checked = { url }; },
    );
  }
  $effect(() => {
    const url = formUrl;
    if (!url) return;
    untrack(() => {
      const downloaded = startedPairs.get(downloadScope);
      checkForm(url, downloaded?.incomplete ? undefined : downloaded);
    });
    return () => formRequest?.abort();
  });
  const form = $derived(checked?.url === formUrl ? checked?.form : undefined);
  const checking = $derived(formUrl !== undefined && checked?.url !== formUrl);
  const incomplete = $derived(form?.incomplete);
  const unknown = $derived(plan.screenshots && (!form || incomplete));
  const bundled = $derived(form?.form === "bundle");
  const files = $derived(bundled ? bundleFiles(plan.files) : plan.files);

  const exported = $derived(Boolean(written) || Boolean(scopeExport));

  $effect(() => {
    // Keep keyboard focus inside the modal if a live backup update removes the focused "Open backup" link.
    void effectiveBackup?.step;
    void effectiveBackup?.url;
    if (mounted && sheet && !sheet.contains(document.activeElement)) {
      (sheet.querySelector<HTMLElement>('button[aria-label="Close"]') ?? sheet).focus();
    }
  });

  async function save() {
    if (busy) return;
    busy = true;
    const asked = target;
    // Capture prior status before starting the request so a live SSE update arriving before the response is not hidden.
    const backupBeforeSave = effectiveBackup;
    outcome = null;
    try {
      const saved = await client.writeExport(reviewId, revision, plan.reportId);
      outcome = { target: asked, written: saved, backupAtSave: backupBeforeSave };
    } catch (failure) {
      outcome = { target: asked, error: failure instanceof Error ? failure.message : String(failure) };
    } finally {
      busy = false;
    }
  }

  /** Escape closes the sheet; Tab stays inside it while it is open. */
  function onkeydown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      onclose();
      return;
    }
    if (event.key !== "Tab" || !sheet) return;
    const focusable = [...sheet.querySelectorAll<HTMLElement>("button:not(:disabled), a[href]")];
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
</script>

<!-- Moved to the end of the page, like the submit sheet: the pinned bar would clip a fixed scrim to the bar. The page behind it is inert. -->
<div class="layer" use:portal>
<div class="scrim" role="presentation" onclick={onclose}></div>
<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="export-title" tabindex="-1" bind:this={sheet} {onkeydown}>
  <div class="row">
    <h2 id="export-title">Export</h2>
    <span class="grow"></span>
    <button type="button" class="btn ghost sm" onclick={onclose} aria-label="Close"><Icon name="x" size={14} /></button>
  </div>

  {#if choosable}
    <div class="seg" role="group" aria-label="What to export">
      <button type="button" aria-pressed={choice === "review"} class:on={choice === "review"} onclick={() => (picked = "review")}>
        Whole review <span class="faint">{plural(exportPlan(review, "review").reports, "report")}, {plural(exportPlan(review, "review").decisions, "decision")}</span>
      </button>
      <button type="button" aria-pressed={choice === "report"} class:on={choice === "report"} onclick={() => (picked = "report")}>
        This report <span class="faint">{report?.title}</span>
      </button>
    </div>
  {/if}

  <section class="card" aria-label="Files">
    <div class="eyebrow">Files</div>
    <div class="file">
      <div class="grow">
        <div class="sm mono" data-testid="html-name">{unknown ? "Review export" : files.html}</div>
        {#if unknown}
          <div class="xs muted">Open the HTML file in a browser. If you get a ZIP file, unzip it first and open <code>review.html</code>.</div>
        {:else if bundled}
          <div class="xs muted">Unzip it and open <code>review.html</code> in any browser, without Diffpanel. Its images are in the <code>assets</code> folder beside it.</div>
        {:else}
          <div class="xs muted">Opens in any browser without Diffpanel: styles and fonts are inside the file{choice === "review" ? ", and links between reports stay in the page" : ""}.</div>
        {/if}
        <div class="xs form" role="status" data-testid="export-form">
          {plan.screenshots ? formReason(incomplete ? undefined : form, checking) : "One HTML file because this export has no screenshots."}
        </div>
      </div>
      <a class="btn sm" href={downloadUrl("html")} onclick={(event) => download(event, "html")} onauxclick={(event) => auxDownload(event, "html")} download={unknown ? "" : files.html}>Download {unknown ? "export" : bundled ? "ZIP" : "HTML"}</a>
    </div>
    <div class="file">
      <div class="grow">
        <div class="sm mono" data-testid="json-name">{plan.files.json}</div>
        <div class="xs muted">The source: {choice === "review" ? "the request, the decisions and the report receipts" : "this report, its receipt and the decisions it shows"} as they are now.</div>
      </div>
      <a class="btn sm" href={downloadUrl("json")} onclick={(event) => download(event, "json")} onauxclick={(event) => auxDownload(event, "json")} download={plan.files.json}>Download JSON</a>
    </div>
    <p class="xs muted">{plural(plan.reports, "report")}{plan.decisions ? `, ${plural(plan.decisions, "decision")} with their state at export` : ""}. Revision {revision}.</p>
  </section>

  <section class="card" aria-label="Exports folder">
    <div class="eyebrow">Exports folder</div>
    <p class="xs muted">Save both files into the exports folder of the Diffpanel data directory. <code>diffpanel export</code> writes the same files.</p>
    {#if written}
      <div class="written sm" role="status" data-testid="written">
        <p><Icon name="check" size={13} /> Written to the exports folder.</p>
        <p class="mono xs" data-testid="written-directory">{written.directory}</p>
        <ul class="mono xs">
          <li>{written.files.html}</li>
          <li>{written.files.json}</li>
        </ul>
        {#if writtenReason}<div class="xs">{writtenReason}</div>{/if}
      </div>
    {/if}
    {#if error}<p class="warn xs" role="alert"><Icon name="warning" size={12} /> {error}</p>{/if}
    <div class="row end">
      <button type="button" class="btn sm" aria-disabled={busy || undefined} onclick={save}>
        <Icon name={written ? "refresh" : "send"} size={13} /> {written ? "Save again" : "Save to the exports folder"}
      </button>
    </div>
  </section>

  <BackupStatus backup={effectiveBackup} {exported} />

</div>
</div>

<style>
  .scrim { position: fixed; inset: 0; z-index: 40; background: var(--dp-scrim); }
  .sheet {
    position: fixed; z-index: 41; top: 10vh; left: 50%; transform: translateX(-50%); width: min(580px, calc(100vw - 32px));
    max-height: 80vh; overflow: auto; display: grid; gap: 12px; padding: 18px 20px; border-radius: 12px; background: var(--dp-card); box-shadow: var(--dp-shadow);
  }
  .sheet:focus { outline: none; }
  h2 { font-size: 17px; }
  .seg { display: flex; gap: 2px; padding: 2px; border-radius: 8px; background: var(--dp-sunken); }
  .seg button { flex: 1; min-width: 0; display: grid; gap: 1px; padding: 6px 10px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-sm); text-align: left; cursor: pointer; }
  .seg button span { font-size: var(--dp-text-xs); overflow-wrap: anywhere; }
  .seg button.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .card { display: grid; gap: 9px; padding: 12px 14px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-surface); }
  .file { display: flex; gap: 10px; align-items: center; }
  .file .btn { flex: none; }
  .form { margin-top: var(--uifn-space-1, 0.25rem); }
  .mono { font-family: var(--dp-mono); color: var(--dp-strong); overflow-wrap: anywhere; }
  .written { display: grid; gap: 4px; padding: 8px 10px; border-radius: 7px; background: var(--dp-ok-soft); color: var(--dp-ok-text); }
  .written p { display: flex; gap: 6px; align-items: center; }
  .written ul { margin: 0; padding-left: 19px; }
  .warn { display: flex; gap: 5px; align-items: center; color: var(--dp-warn-text); }
  .end { justify-content: flex-end; }
  .btn[aria-disabled="true"] { cursor: progress; }
</style>
