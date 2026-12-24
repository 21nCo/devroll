<script lang="ts">
  import { issuesTitle, safeHref, stateTone, type IssuesEvidence } from "./model";

  let { issues }: { issues: IssuesEvidence } = $props();
  const title = $derived(issuesTitle(issues));
</script>

<div class="block issues" data-evidence="issues">
  <div class="head xs"><span class="eyebrow">{title}</span><span class="faint">{issues.issues.length}</span></div>
  {#if issues.issues.length}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling block takes focus so keyboard users can scroll it) -->
    <div class="scroll" role="region" aria-label={title} tabindex="0">
      <ul>
        {#each issues.issues as issue, index (index)}
          {@const href = safeHref(issue.url)}
          <li>
            {#if href}
              <a class="key mono xs" {href} target="_blank" rel="noopener noreferrer">{issue.identifier}</a>
            {:else}
              <span class="key mono xs">{issue.identifier}</span>
            {/if}
            <span class="title trunc sm" title={issue.title}>{issue.title}</span>
            <span class="where xs muted trunc" title={issue.project ? `${issue.team} · ${issue.project}` : issue.team}>{issue.project ? `${issue.team} · ${issue.project}` : issue.team}</span>
            <span class="chip {stateTone(issue.state)}">{issue.state}</span>
          </li>
        {/each}
      </ul>
    </div>
  {:else}
    <p class="empty xs muted">No issues listed.</p>
  {/if}
</div>

<style>
  .scroll { max-height: 320px; overflow: auto; }
  ul { list-style: none; margin: 0; padding: 2px 0; }
  li { display: flex; align-items: center; gap: 8px; padding: 6px 10px; min-width: 0; }
  li + li { border-top: 1px solid var(--dp-border); }
  .key { flex: none; min-width: 64px; }
  .title { flex: 1 1 auto; }
  .where { flex: 0 1 auto; max-width: 35%; }
  .chip { flex: none; }
  .empty { padding: 8px 10px; }
</style>
