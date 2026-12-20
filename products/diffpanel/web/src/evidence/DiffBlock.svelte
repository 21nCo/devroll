<script lang="ts">
  import EvidenceOpenIn from "../open-in/EvidenceOpenIn.svelte";
  import Icon from "../shell/Icon.svelte";
  import { diffView, MAX_DIFF_LINES, safeHref, type DiffEvidence } from "./model";

  let { diff, repository }: { diff: DiffEvidence; repository?: string } = $props();
  const view = $derived(diffView(diff.patch, MAX_DIFF_LINES, diff.path));
  const href = $derived(safeHref(diff.url));
</script>

<figure class="block diff" data-evidence="diff">
  <figcaption class="head xs">
    <span class="path mono trunc" title={diff.path}>{diff.path}</span>
    {#if diff.repo}<span class="faint trunc repo" title={diff.repo}>{diff.repo}</span>{/if}
    <span class="add"><span aria-hidden="true">+{view.additions}</span><span class="sr">{view.additions} added</span></span>
    <span class="remove"><span aria-hidden="true">−{view.removals}</span><span class="sr">{view.removals} removed</span></span>
    <span class="grow"></span>
    {#if href}<a {href} target="_blank" rel="noopener noreferrer">Source <Icon name="link" size={12} /></a>{/if}
    <EvidenceOpenIn path={diff.path} line={view.openLine} repository={diff.repo ?? repository} />
  </figcaption>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling block takes focus so keyboard users can scroll it) -->
  <pre class="lines" tabindex="0" role="region" aria-label="Changes to {diff.path}"><code>{#each view.lines as line, index (index)}<span class="ln {line.kind}">{line.text || " "}
</span>{/each}{#if view.hidden}<span class="ln more">… {view.hidden} more {view.hidden === 1 ? "line" : "lines"}{href ? " in the source" : ""}</span>{/if}</code></pre>
</figure>

<style>
  .diff { margin: 0; }
  .repo { max-width: 30%; }
  .head .add { color: var(--dp-ok-text); font-weight: 600; }
  .head .remove { color: var(--dp-danger-text); font-weight: 600; }
  pre code { display: block; width: max-content; min-width: 100%; }
  .ln { display: block; padding: 0 12px; white-space: pre; }
  .ln.add { background: var(--dp-ok-soft); color: var(--dp-ok-text); }
  .ln.remove { background: var(--dp-danger-soft); color: var(--dp-danger-text); }
  .ln.hunk { background: var(--dp-accent-soft); color: var(--dp-accent); }
  .ln.meta { color: var(--dp-muted); }
  .ln.more { color: var(--dp-muted); font-style: italic; }
</style>
