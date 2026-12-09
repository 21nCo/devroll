<script lang="ts">
  import type { Evidence } from "../lib/schema";
  import Icon from "./Icon.svelte";
  import OpenIn from "./OpenIn.svelte";
  let { ev }: { ev: Extract<Evidence, { type: "diff" }> } = $props();
  const lines = $derived(ev.patch.split("\n"));
  const adds = $derived(lines.filter((l) => l.startsWith("+")).length);
</script>

<details class="diff" open>
  <summary>
    <Icon name="diff" size={14} />
    <span class="trunc grow strong">{ev.label}</span>
    <span class="add xs">+{adds}</span>
    <a href={ev.url} target="_blank" rel="noopener noreferrer" class="xs" onclick={(e) => e.stopPropagation()}>PR <Icon name="link" size={12} /></a>
  </summary>
  {#if ev.note}<p class="note xs muted">{ev.note}</p>{/if}
  <div class="file mono xs"><span class="grow trunc">{ev.path}</span>{#if ev.repo}<OpenIn repo={ev.repo} path={ev.path} line={1} />{/if}</div>
  <pre>{#each lines.slice(0, 40) as line}<span class="ln" class:plus={line.startsWith("+")} class:minus={line.startsWith("-")} class:hunk={line.startsWith("@@")}>{line || " "}
</span>{/each}{#if lines.length > 40}<span class="ln more">… {lines.length - 40} more lines</span>{/if}</pre>
</details>

<style>
  .diff { border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); }
  summary { display: flex; align-items: center; gap: 8px; padding: 7px 10px; cursor: pointer; list-style: none; color: var(--dp-muted); font-size: var(--dp-text-xs); }
  summary::-webkit-details-marker { display: none; }
  .strong { color: var(--dp-strong); }
  .add { color: var(--dp-ok-text); font-weight: 600; }
  a { display: inline-flex; align-items: center; gap: 3px; }
  .note { padding: 0 10px 8px; }
  .file { display: flex; align-items: center; gap: 8px; padding: 4px 8px 4px 12px; background: var(--dp-sunken); border-top: 1px solid var(--dp-border); color: var(--dp-strong); }
  pre { margin: 0; padding: 4px 0; overflow: auto; max-height: 280px; background: var(--dp-surface); border-radius: 0 0 var(--dp-radius) var(--dp-radius); line-height: 1.55; }
  .ln { display: block; padding: 0 12px; white-space: pre; }
  .plus { background: hsl(140 60% 92%); color: hsl(140 50% 22%); }
  .minus { background: hsl(0 80% 95%); color: hsl(0 55% 35%); }
  .hunk { color: var(--dp-accent); background: var(--dp-accent-soft); }
  .more { color: var(--dp-muted); font-style: italic; }
</style>
