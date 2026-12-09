<script lang="ts">
  import type { Evidence } from "../lib/schema";
  import Icon from "./Icon.svelte";
  import OpenIn from "./OpenIn.svelte";
  let { ev, open = true }: { ev: Extract<Evidence, { type: "code" }>; open?: boolean } = $props();
</script>

<details class="code" {open}>
  <summary>
    <Icon name="code" size={14} />
    <span class="path trunc mono">{ev.label}</span>
    <span class="faint xs mono">{ev.commit.slice(0, 9)}</span>
    <OpenIn repo={ev.repo} path={ev.path} line={ev.focus[0]} commit={ev.commit} />
    <a href={ev.url} target="_blank" rel="noopener noreferrer" class="xs" onclick={(e) => e.stopPropagation()}>GitHub <Icon name="link" size={12} /></a>
  </summary>
  <pre>{#each ev.lines as line, i}{@const n = ev.startLine + i}<span class="ln" class:focus={n >= ev.focus[0] && n <= ev.focus[1]}><span class="num">{n}</span>{line || " "}
</span>{/each}</pre>
</details>

<style>
  .code { border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); }
  summary { display: flex; align-items: center; gap: 8px; padding: 7px 10px; cursor: pointer; list-style: none; color: var(--dp-muted); font-size: var(--dp-text-xs); }
  summary::-webkit-details-marker { display: none; }
  .path { flex: 1; color: var(--dp-strong); }
  a { display: inline-flex; align-items: center; gap: 3px; }
  pre { margin: 0; padding: 6px 0; overflow: auto; max-height: 300px; background: var(--dp-surface); border-top: 1px solid var(--dp-border); border-radius: 0 0 var(--dp-radius) var(--dp-radius); line-height: 1.55; }
  .ln { display: block; padding: 0 12px 0 0; white-space: pre; }
  .num { display: inline-block; width: 46px; padding-right: 12px; text-align: right; color: var(--dp-faint); user-select: none; }
  .focus { background: hsl(48 100% 88% / .7); }
  .focus .num { color: var(--dp-warn-text); font-weight: 600; }
</style>
