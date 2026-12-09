<script lang="ts">
  import type { Evidence } from "../lib/schema";
  let { ev }: { ev: Extract<Evidence, { type: "issues" }> } = $props();
  const stateTone = (s: string) => (/done|complete|merged/i.test(s) ? "ok" : /progress|review/i.test(s) ? "info" : /hold|block/i.test(s) ? "warn" : "");
</script>

<div class="issues">
  <div class="head xs"><span class="eyebrow">{ev.label}</span></div>
  <ul>
    {#each ev.issues as i (i.key)}
      <li>
        <a class="key mono xs" href={i.url} target="_blank" rel="noopener noreferrer">{i.key}</a>
        <span class="title trunc sm" title={i.title}>{i.title}</span>
        {#if i.parent}<span class="chip" title="Sub-issue of {i.parent}">sub of {i.parent}</span>{/if}
        {#if i.state}<span class="chip {stateTone(i.state)}">{i.state}</span>{/if}
      </li>
    {/each}
  </ul>
</div>

<style>
  .issues { border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); overflow: hidden; }
  .head { padding: 7px 10px; border-bottom: 1px solid var(--dp-border); background: var(--dp-surface); }
  ul { list-style: none; margin: 0; padding: 2px 0; max-height: 300px; overflow: auto; }
  li { display: flex; align-items: center; gap: 8px; padding: 5px 10px; }
  li + li { border-top: 1px solid var(--dp-border); }
  .key { flex: none; width: 70px; }
  .title { flex: 1; }
</style>
