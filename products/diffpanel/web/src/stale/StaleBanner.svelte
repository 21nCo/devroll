<script lang="ts">
  import { formatDateTime } from "../lib/review";
  import Icon from "../shell/Icon.svelte";
  import type { BasisCheck } from "./model";

  let { stale, checks, error, requested, busy, onrefresh }: {
    stale: boolean;
    checks: BasisCheck[];
    error?: string;
    requested: boolean;
    busy: boolean;
    onrefresh?: () => void;
  } = $props();

  const moved = $derived(checks.filter(({ status }) => status === "stale"));
  const unchecked = $derived(checks.filter(({ status }) => status === "not-rechecked"));
</script>

{#if stale}
  <div class="notice warning">
    <p class="row"><Icon name="warning" size={16} /> <strong>This item’s basis has changed since it was written.</strong></p>
    {#each moved as check, index (index)}
      {#if check.issue}
        <p class="sm"><b>{check.issue}</b> changed{#if check.updatedAt}{" on "}<time datetime={check.updatedAt}>{formatDateTime(check.updatedAt)}</time>{/if}.</p>
      {:else}
        <div class="xs">
          <b class="mono">{check.repository}@{check.ref}</b>
          {#if check.change?.files.length}
            <ul>
              {#each check.change.files as file, fileIndex (fileIndex)}
                <li><span class="mono">{file.path}</span> <span class="mono">+{file.additions} −{file.deletions}</span></li>
              {/each}
            </ul>
          {/if}
          {#if check.change?.commits.length}
            <ul>
              {#each check.change.commits as commit (commit.commit)}
                <li><span class="mono">{commit.commit.slice(0, 9)}</span> {commit.subject}</li>
              {/each}
            </ul>
          {/if}
        </div>
      {/if}
    {/each}
    {#if onrefresh}
      <div class="row options">
        <button type="button" class="btn sm" aria-disabled={busy || requested || undefined} onclick={() => {
          if (!busy && !requested) onrefresh?.();
        }}>
          <Icon name="refresh" size={13} /> {requested ? "Refresh requested" : "Ask the agent to re-check"}
        </button>
        {#if requested}<span class="xs" role="status">You can keep reviewing other items.</span>{/if}
      </div>
    {/if}
  </div>
{/if}
{#if unchecked.length || error}
  <div class="notice xs" role="status">
    <p><strong>Not re-checked</strong></p>
    {#if error}<p>{error}</p>{/if}
    {#each unchecked as check, index (index)}
      <p>{check.issue ?? `${check.repository}@${check.ref}`}: {check.reason}</p>
    {/each}
  </div>
{/if}

<style>
  .notice { display: grid; gap: 6px; padding: 10px 12px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); overflow-wrap: anywhere; }
  .warning { background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  .options { flex-wrap: wrap; }
  .options .btn[aria-disabled="true"] { opacity: .75; cursor: default; }
  ul { margin: 3px 0; padding-left: 18px; }
</style>
