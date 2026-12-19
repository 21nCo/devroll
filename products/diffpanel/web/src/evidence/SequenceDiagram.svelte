<script lang="ts">
  import { parseSequence } from "./model";

  let { source }: { source: string } = $props();
  const uid = $props.id();
  const diagram = $derived(parseSequence(source));

  const COL = 180;
  const PAD = 16;
  const HEAD = 34;
  const ROW = 40;
  const CHAR = 6.6;
  const x = (index: number) => PAD + COL * index + COL / 2;
  /** Cuts text to fit `space` pixels; the full text stays in the element's title. */
  const fit = (text: string, space: number) => {
    const max = Math.max(4, Math.floor(space / CHAR));
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };
  const width = $derived(diagram ? PAD * 2 + COL * diagram.participants.length : 0);
  const height = $derived(diagram ? HEAD + 18 + diagram.rows.length * ROW + 8 : 0);
  const stroke = (tone: string) => (tone === "danger" ? "var(--dp-danger)" : tone === "muted" ? "var(--dp-muted)" : "var(--dp-fg)");
  const label = $derived(diagram
    ? `Sequence diagram${diagram.title ? `: ${diagram.title}` : ""}, ${diagram.participants.length} participants, ${diagram.rows.filter((row) => row.kind === "message").length} messages`
    : "");
</script>

{#if diagram}
  <figure class="block seq" data-evidence="diagram">
    {#if diagram.title}<figcaption class="head xs"><span class="strong trunc">{diagram.title}</span></figcaption>{/if}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling block takes focus so keyboard users can scroll it) -->
    <div class="scroll" tabindex="0" role="group" aria-label={label}>
      <svg viewBox="0 0 {width} {height}" width={width} height={height} role="img" aria-label={label}>
        <defs>
          {#each [["n", "var(--dp-fg)"], ["m", "var(--dp-muted)"], ["d", "var(--dp-danger)"]] as [key, fill] (key)}
            <marker id="{uid}-{key}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill={fill} /></marker>
          {/each}
          <marker id="{uid}-x" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="9" markerHeight="9"><path d="M1 1 9 9M9 1 1 9" stroke="var(--dp-danger)" stroke-width="2" /></marker>
        </defs>
        {#each diagram.participants as participant, index (index)}
          <line class="life" x1={x(index)} x2={x(index)} y1={HEAD} y2={height - 4} />
          <rect class="actor" x={x(index) - COL / 2 + 10} y="4" width={COL - 20} height={HEAD - 8} rx="7" />
          <text class="actor-text" x={x(index)} y={HEAD / 2 + 4} text-anchor="middle"><title>{participant.label}</title>{fit(participant.label, COL - 32)}</text>
        {/each}
        {#each diagram.rows as row, index (index)}
          {@const y = HEAD + 30 + index * ROW}
          {#if row.kind === "note"}
            {@const left = x(row.from) - COL / 2 + 14}
            {@const span = x(row.to) - x(row.from) + COL - 28}
            <rect class="note" x={left} y={y - 13} width={span} height="20" rx="4" />
            <text class="ref" x={left + span / 2} y={y + 1} text-anchor="middle"><title>{row.text}</title>{fit(row.text, span - 12)}</text>
          {:else}
            {@const marker = row.arrow === "cross" ? "x" : row.tone === "muted" ? "m" : "n"}
            {@const color = stroke(row.tone)}
            {#if row.from === row.to}
              <path d="M{x(row.from)} {y - 8} h 30 v 14 h -27" fill="none" stroke={color} stroke-width="1.4" stroke-dasharray={row.dashed ? "4 3" : undefined} marker-end="url(#{uid}-{marker})" />
              <text class="msg" x={x(row.from) + 38} y={y + 2} fill={color}><title>{row.text}</title>{fit(row.text, COL - 46)}</text>
            {:else}
              {@const x1 = x(row.from)}
              {@const x2 = x(row.to)}
              <line x1={x1} x2={x2 + (x2 > x1 ? -3 : 3)} y1={y} y2={y} stroke={color} stroke-width="1.4" stroke-dasharray={row.dashed ? "4 3" : undefined} marker-end="url(#{uid}-{marker})" />
              <text class="msg" x={(x1 + x2) / 2} y={y - 7} text-anchor="middle" fill={color}><title>{row.text}</title>{fit(row.text, Math.abs(x2 - x1) - 12)}</text>
            {/if}
          {/if}
        {/each}
      </svg>
    </div>
  </figure>
{:else}
  <figure class="block seq" data-evidence="diagram">
    <figcaption class="head xs"><span class="muted">This diagram can't be drawn here; its source follows.</span></figcaption>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling block takes focus so keyboard users can scroll it) -->
    <pre class="lines" tabindex="0" aria-label="Diagram source"><code>{source}</code></pre>
  </figure>
{/if}

<style>
  .seq { margin: 0; }
  .strong { color: var(--dp-strong); }
  .scroll { overflow: auto; max-height: 480px; padding: 8px; background: var(--dp-card); border-radius: 0 0 var(--dp-radius) var(--dp-radius); }
  svg { display: block; margin: 0 auto; font-family: var(--dp-font); }
  .life { stroke: var(--dp-border-strong); stroke-dasharray: 3 4; }
  .actor { fill: var(--dp-surface); stroke: var(--dp-border-strong); }
  .actor-text { font-size: 12.5px; font-weight: 500; fill: var(--dp-strong); }
  .msg { font-size: 12px; }
  .note { fill: var(--dp-warn-soft); stroke: var(--dp-border-strong); }
  .ref { font-size: 11px; font-family: var(--dp-mono); fill: var(--dp-warn-text); }
  pre code { white-space: pre; }
</style>
