<script lang="ts">
  import type { SequenceDiagram } from "../lib/schema";
  let { diagram, compact = false }: { diagram: SequenceDiagram; compact?: boolean } = $props();

  const colW = 210;
  const pad = 24;
  const headH = 40;
  const rowH = $derived(compact ? 40 : 50);
  const width = $derived(pad * 2 + colW * diagram.participants.length);
  const height = $derived(headH + 22 + diagram.messages.length * rowH + 20);
  const x = (id: string) => pad + colW * diagram.participants.findIndex((p) => p.id === id) + colW / 2;
  const color = (tone?: string) => (tone === "danger" ? "var(--dp-danger)" : tone === "ok" ? "var(--dp-ok)" : "var(--dp-fg)");
</script>

<figure class="seq">
  <svg viewBox="0 0 {width} {height}" style="max-width:{width}px" role="img" aria-label={diagram.title}>
    <defs>
      <marker id="arrow-n" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="var(--dp-fg)" /></marker>
      <marker id="arrow-d" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="var(--dp-danger)" /></marker>
    </defs>
    {#each diagram.participants as p}
      <line x1={x(p.id)} x2={x(p.id)} y1={headH} y2={height - 8} class="life" />
      <rect x={x(p.id) - colW / 2 + 14} y="6" width={colW - 28} height={headH - 10} rx="7" class="head" />
      <text x={x(p.id)} y={headH / 2 + 6} text-anchor="middle" class="headt">{p.label}</text>
    {/each}
    {#each diagram.messages as m, i}
      {@const y = headH + 30 + i * rowH}
      {@const danger = m.tone === "danger"}
      {#if m.from === m.to}
        <path d="M{x(m.from)} {y - 8} h 34 v 16 h -30" fill="none" stroke={color(m.tone)} stroke-width="1.4" marker-end="url(#arrow-{danger ? 'd' : 'n'})" />
        <text x={x(m.from) + 42} y={y - 2} class="msg" fill={color(m.tone)}>{m.text}</text>
        {#if m.ref && !compact}<text x={x(m.from) + 42} y={y + 12} class="ref">{m.ref}</text>{/if}
      {:else}
        {@const x1 = x(m.from)}
        {@const x2 = x(m.to)}
        <line x1={x1} x2={x2 + (x2 > x1 ? -3 : 3)} y1={y} y2={y} stroke={color(m.tone)} stroke-width="1.4" marker-end="url(#arrow-{danger ? 'd' : 'n'})" />
        <text x={(x1 + x2) / 2} y={y - 7} text-anchor="middle" class="msg" fill={color(m.tone)}>{m.text}</text>
        {#if m.ref && !compact}<text x={(x1 + x2) / 2} y={y + 14} text-anchor="middle" class="ref">{m.ref}</text>{/if}
      {/if}
    {/each}
  </svg>
  {#if diagram.note}<figcaption class="xs muted">{diagram.note}</figcaption>{/if}
</figure>

<style>
  .seq { margin: 0; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); padding: 10px 10px 8px; overflow-x: auto; }
  svg { display: block; width: 100%; min-width: 560px; height: auto; margin: 0 auto; font-family: var(--dp-font); }
  .life { stroke: var(--dp-border-strong); stroke-dasharray: 3 4; }
  .head { fill: var(--dp-surface); stroke: var(--dp-border-strong); }
  .headt { font-size: 12.5px; font-weight: 500; fill: var(--dp-strong); }
  .msg { font-size: 12px; }
  .ref { font-size: 10px; font-family: var(--dp-mono); fill: var(--dp-faint); }
  figcaption { padding: 6px 4px 0; }
</style>
