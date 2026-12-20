<script lang="ts">
  import EvidenceOpenIn from "../open-in/EvidenceOpenIn.svelte";
  import Icon from "../shell/Icon.svelte";
  import { codeLines, codeLink, lineRange, shortCommit, type CodeEvidence } from "./model";

  let { code, repository }: { code: CodeEvidence; repository?: string } = $props();
  const lines = $derived(codeLines(code));
  const openLine = $derived(lines.find((line) => line.focus)?.number ?? code.startLine);
  const link = $derived(codeLink(code));
</script>

<figure class="block code" data-evidence="code">
  <figcaption class="head xs">
    <span class="path mono trunc" title={code.path}>{code.path}</span>
    <span class="mono muted">{lineRange(code)}</span>
    <span class="mono faint trunc commit" title={code.commit}>@ {shortCommit(code.commit)}</span>
    {#if code.repo}<span class="faint trunc repo" title={code.repo}>{code.repo}</span>{/if}
    <span class="grow"></span>
    {#if link}<a href={link.href} target="_blank" rel="noopener noreferrer">{link.label} <Icon name="link" size={12} /></a>{/if}
    <EvidenceOpenIn path={code.path} line={openLine} repository={code.repo ?? repository} />
  </figcaption>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling block takes focus so keyboard users can scroll it) -->
  <pre class="lines" tabindex="0" role="region" aria-label="{code.path}, {lineRange(code)}"><code>{#each lines as line, index (index)}<span class="ln" class:focus={line.focus}><span class="num" aria-hidden="true">{line.number}</span>{line.text || " "}
</span>{/each}</code></pre>
</figure>

<style>
  .code { margin: 0; }
  .repo { max-width: 30%; }
  .commit { flex: 0 1 auto; max-width: 25%; }
  pre code { display: block; width: max-content; min-width: 100%; }
  .ln { display: block; padding-right: 12px; white-space: pre; }
  .num { display: inline-block; width: 52px; padding-right: 12px; text-align: right; color: var(--dp-faint); user-select: none; }
  .focus { background: var(--dp-warn-soft); box-shadow: inset 3px 0 0 var(--dp-warn); }
  .focus .num { color: var(--dp-warn-text); font-weight: 600; }
</style>
