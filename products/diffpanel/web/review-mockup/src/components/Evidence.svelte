<script lang="ts">
  import type { Evidence } from "../lib/schema";
  import CodeExcerpt from "./CodeExcerpt.svelte";
  import DiffView from "./DiffView.svelte";
  import IssueList from "./IssueList.svelte";
  import SequenceDiagram from "./SequenceDiagram.svelte";
  import Icon from "./Icon.svelte";
  let { evidence }: { evidence: Evidence[] } = $props();
  const codeCount = $derived(evidence.filter((e) => e.type === "code").length);
</script>

{#if evidence.length}
  <section class="evidence">
    {#each evidence as ev, i}
      {#if ev.type === "diagram"}
        <div class="block">
          <div class="label"><Icon name="flow" size={14} /> <span>Diagram</span> <span class="muted">{ev.label}</span></div>
          <SequenceDiagram diagram={ev.diagram} />
        </div>
      {:else if ev.type === "diff"}
        <div class="block">
          <div class="label"><Icon name="diff" size={14} /> <span>Code diff</span></div>
          <DiffView {ev} />
        </div>
      {:else if ev.type === "code"}
        {#if evidence.findIndex((e) => e.type === "code") === i}
          <div class="label"><Icon name="code" size={14} /> <span>Code at the audited commit</span> <span class="muted">{codeCount} location{codeCount > 1 ? "s" : ""}</span></div>
        {/if}
        <CodeExcerpt {ev} open={evidence.findIndex((e) => e.type === "code") === i} />
      {:else if ev.type === "issues"}
        <IssueList {ev} />
      {:else if ev.type === "link"}
        <a class="link" href={ev.url} target="_blank" rel="noopener noreferrer"><Icon name="link" size={14} /> {ev.label}</a>
      {/if}
    {/each}
  </section>
{/if}

<style>
  .evidence { display: grid; gap: 8px; }
  .block { display: grid; gap: 6px; }
  .label { display: flex; align-items: center; gap: 6px; font-size: var(--dp-text-xs); font-weight: 500; color: var(--dp-strong); margin-top: 4px; }
  .label .muted { font-weight: 400; }
  .link { display: inline-flex; gap: 6px; align-items: center; font-size: var(--dp-text-sm); }
</style>
