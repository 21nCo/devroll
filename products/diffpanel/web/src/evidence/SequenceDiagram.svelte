<script lang="ts">
  import { parseSequence, sequenceTranscript, type SequenceRow } from "./model";

  let { source }: { source: string } = $props();
  const uid = $props.id();
  let entityParser: HTMLTemplateElement | undefined;
  const diagram = $derived.by(() => {
    const parsed = parseSequence(source);
    if (!parsed) return null;
    return {
      ...parsed,
      title: parsed.title && decodeText(parsed.title),
      accessibleTitle: parsed.accessibleTitle && decodeText(parsed.accessibleTitle),
      description: parsed.description && decodeText(parsed.description),
      participants: parsed.participants.map((participant) => ({ ...participant, label: decodeText(participant.label) })),
      rows: parsed.rows.map((row) => ({ ...row, text: decodeText(row.text) })),
    };
  });
  const transcript = $derived(diagram ? sequenceTranscript(diagram) : []);

  function decodeText(text: string): string {
    return text.replace(/#([a-z][a-z0-9]*|[0-9]+);/gi, (_, code: string) => {
      entityParser ??= document.createElement("template");
      // Only a single alphanumeric reference reaches the inert parser. Attribute context requires the full name.
      const reference = /^[0-9]/.test(code) ? `&#${code};` : `&${code};`;
      entityParser.innerHTML = `<span title="${reference}"></span>`;
      const decoded = entityParser.content.firstElementChild?.getAttribute("title");
      return decoded && decoded !== reference ? decoded : `#${code};`;
    });
  }

  const COL = 180;
  const PAD = 16;
  const HEAD = 34;
  const ROW = 40;
  const CHAR = 6.6;
  /** Room a self-message's label takes to the right of its lifeline. */
  const SELF = COL - 46;
  const x = (index: number) => PAD + COL * index + COL / 2;
  /** Cuts text to fit `space` pixels; the full text stays in the element's title and the transcript. */
  const fit = (text: string, space: number) => {
    const max = Math.max(4, Math.floor(space / CHAR));
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };
  const last = $derived(diagram ? diagram.participants.length - 1 : 0);
  // A self-message on the last lifeline writes past its column, so the drawing widens to keep it in view.
  // Labels are cut by an average character width, so wide characters get half as much room again.
  const extra = $derived(diagram?.rows.some((row) => row.kind === "message" && row.from === row.to && row.from === last) ? SELF * 1.5 + 38 - COL / 2 : 0);
  const width = $derived(diagram ? PAD * 2 + COL * diagram.participants.length + Math.max(0, extra) : 0);
  const height = $derived(diagram ? HEAD + 18 + diagram.rows.length * ROW + 8 : 0);
  const stroke = (tone: string) => (tone === "danger" ? "var(--dp-danger)" : tone === "muted" ? "var(--dp-muted)" : "var(--dp-fg)");
  const label = $derived(diagram
    ? `Sequence diagram${diagram.accessibleTitle ?? diagram.title ? `: ${diagram.accessibleTitle ?? diagram.title}` : ""}, ${diagram.participants.length} participants, ${diagram.rows.filter((row) => row.kind === "message").length} messages`
    : "");
  type Message = Extract<SequenceRow, { kind: "message" }>;
  /** The marker key at the arrow's end: a filled, open or cross head in the row's tone, or none. */
  const endMarker = (row: Message) => {
    if (row.head === "none") return undefined;
    if (row.head === "cross") return `url(#${uid}-x)`;
    const tone = row.tone === "muted" ? "m" : "n";
    return `url(#${uid}-${row.head === "open" ? "o" : "f"}${tone})`;
  };
  const startMarker = (row: Message) => (row.head === "both" ? `url(#${uid}-f${row.tone === "muted" ? "m" : "n"})` : undefined);
</script>

{#if diagram}
  <figure class="block seq" data-evidence="diagram">
    {#if diagram.title}<figcaption class="head xs"><span class="strong trunc">{diagram.title}</span></figcaption>{/if}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling block takes focus so keyboard users can scroll it) -->
    <div class="scroll" tabindex="0" role="region" aria-label="Diagram">
      <svg viewBox="0 0 {width} {height}" width={width} height={height} role="img" aria-label={label} aria-describedby="{uid}-transcript">
        <defs>
          {#each [["n", "var(--dp-fg)"], ["m", "var(--dp-muted)"]] as [key, color] (key)}
            <marker id="{uid}-f{key}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill={color} /></marker>
            <marker id="{uid}-o{key}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1 1 9 5 1 9" fill="none" stroke={color} stroke-width="1.5" /></marker>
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
          {#if row.kind === "section"}
            <line class="section" x1={PAD} x2={width - PAD} y1={y - 12} y2={y - 12} />
            {#if !row.end}<text class="section-text" x={PAD + 4} y={y + 2}><title>{row.text}</title>{fit(row.text, width - PAD * 2 - 8)}</text>{/if}
          {:else if row.kind === "note"}
            {@const span = row.placement === "over" ? x(row.to) - x(row.from) + COL - 28 : COL / 2 - 12}
            {@const center = row.placement === "left of" ? x(row.from) - COL / 4
              : row.placement === "right of" ? x(row.to) + COL / 4 : (x(row.from) + x(row.to)) / 2}
            <rect class="note" x={center - span / 2} y={y - 13} width={span} height="20" rx="4" />
            {#if row.placement === "over"}
              <text class="ref" x={center} y={y + 1} text-anchor="middle"><title>{row.text}</title>{fit(row.text, span - 12)}</text>
            {:else}
              <foreignObject class="side-note" x={center - span / 2 + 6} y={y - 13} width={span - 12} height="20">
                <div><span title={row.text}>{row.text}</span></div>
              </foreignObject>
            {/if}
          {:else}
            {@const color = stroke(row.tone)}
            {#if row.from === row.to}
              <path d="M{x(row.from)} {y - 8} h 30 v 14 h -27" fill="none" stroke={color} stroke-width="1.4" stroke-dasharray={row.dashed ? "4 3" : undefined} marker-start={startMarker(row)} marker-end={endMarker(row)} />
              <text class="msg" x={x(row.from) + 38} y={y + 2} fill={color}><title>{row.text}</title>{fit(row.text, SELF)}</text>
            {:else}
              {@const x1 = x(row.from)}
              {@const x2 = x(row.to)}
              {@const inset = x2 > x1 ? 3 : -3}
              <line x1={row.head === "both" ? x1 + inset : x1} x2={x2 - inset} y1={y} y2={y} stroke={color} stroke-width="1.4" stroke-dasharray={row.dashed ? "4 3" : undefined} marker-start={startMarker(row)} marker-end={endMarker(row)} />
              <text class="msg" x={(x1 + x2) / 2} y={y - 7} text-anchor="middle" fill={color}><title>{row.text}</title>{fit(row.text, Math.abs(x2 - x1) - 12)}</text>
            {/if}
          {/if}
        {/each}
      </svg>
    </div>
    <details class="transcript sm">
      <summary>Show as text</summary>
      <ol id="{uid}-transcript">
        {#each transcript as line, index (index)}<li>{line}</li>{/each}
      </ol>
    </details>
  </figure>
{:else}
  <figure class="block seq" data-evidence="diagram">
    <figcaption class="head xs"><span class="muted">This diagram can't be drawn here; its source follows.</span></figcaption>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling block takes focus so keyboard users can scroll it) -->
    <pre class="lines" tabindex="0" role="region" aria-label="Diagram source"><code>{source}</code></pre>
  </figure>
{/if}

<style>
  .seq { margin: 0; }
  .strong { color: var(--dp-strong); }
  .scroll { overflow: auto; max-height: 480px; padding: 8px; background: var(--dp-card); }
  .transcript { border-top: 1px solid var(--dp-border); }
  summary { padding: 7px 10px; color: var(--dp-fg); cursor: pointer; }
  summary:focus-visible { outline-offset: -2px; }
  ol { margin: 0 10px 10px; padding-inline-start: 24px; overflow-wrap: anywhere; white-space: pre-wrap; }
  svg { display: block; margin: 0 auto; font-family: var(--dp-font); }
  .life { stroke: var(--dp-border-strong); stroke-dasharray: 3 4; }
  .actor { fill: var(--dp-surface); stroke: var(--dp-border-strong); }
  .actor-text { font-size: 12.5px; font-weight: 500; fill: var(--dp-strong); }
  .msg { font-size: 12px; }
  .note { fill: var(--dp-warn-soft); stroke: var(--dp-border-strong); }
  .ref { font-size: 11px; font-family: var(--dp-mono); fill: var(--dp-warn-text); }
  .side-note div { display: flex; justify-content: center; font: 11px/20px var(--dp-mono); color: var(--dp-warn-text); }
  .side-note span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .section { stroke: var(--dp-border-strong); stroke-dasharray: 6 4; }
  .section-text { font-size: 11px; font-weight: 500; fill: var(--dp-muted); }
  pre code { white-space: pre; }
</style>
