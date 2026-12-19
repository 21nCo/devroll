<script lang="ts">
  import type { ReviewDecision, ReviewRequest } from "diffpanel";
  import { layoutGraph, type GraphVisual } from "./graph";

  let { request, visual, decided, selected, onpick }: {
    request: ReviewRequest;
    visual: GraphVisual;
    decided: ReadonlyMap<string, ReviewDecision>;
    selected: string | null;
    onpick: (id: string) => void;
  } = $props();
  const layout = $derived(layoutGraph(request, visual));
  const uid = $props.id();
  const arrow = `${uid}-arrow`;
</script>

{#if layout.lanes.length}
  <div class="graph">
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (the swimlane canvas scrolls with the keyboard) -->
    <div class="scroll" role="region" aria-label="Release swimlanes" tabindex="0">
      <div class="canvas" style:min-width="{layout.width}px" style:height="{layout.height}px">
        <svg class="edges" width={layout.width} height={layout.height} aria-hidden="true">
          <defs>
            <marker id={arrow} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M0 0 L8 4 L0 8 Z" fill="context-stroke" />
            </marker>
          </defs>
          {#each layout.edges as edge, index (index)}
            <path
              d={edge.path}
              class:active={selected === edge.from || selected === edge.to}
              marker-end="url(#{arrow})"
              data-from={edge.from}
              data-to={edge.to}
            ><title>{edge.via ?? edge.relationship}</title></path>
          {/each}
        </svg>

        {#each layout.lanes as lane (lane.id)}
          <section class="lane" aria-label={lane.title} style:top="{lane.y}px" style:height="{lane.height}px">
            <h3 class="lane-title xs trunc" title={lane.title} style:top="{lane.labelTop}px">{lane.title}</h3>
            {#each lane.nodes as node (node.id)}
              {@const decision = decided.get(node.id)}
              {#if node.kind === "item"}
                <button
                  type="button"
                  class="node k-{decision?.kind ?? 'open'}"
                  aria-current={selected === node.id ? "true" : undefined}
                  aria-label={decision ? `${node.title}, ${decision.label}` : node.title}
                  title={node.title}
                  style:left="{node.x}px"
                  style:top="{node.y - lane.y}px"
                  style:width="{node.w}px"
                  onclick={() => onpick(node.id)}
                >
                  <span class="sm trunc">{node.title}</span>
                  {#if decision}<span class="status trunc">{decision.label}</span>{/if}
                </button>
              {:else}
                <span class="node reference xs" class:external={node.kind === "external"} title={node.title} style:left="{node.x}px" style:top="{node.y - lane.y}px" style:width="{node.w}px">
                  {#if node.url}
                    <a class="trunc" href={node.url} target="_blank" rel="noopener noreferrer">{node.title}</a>
                  {:else}
                    <span class="trunc">{node.title}</span>
                  {/if}
                </span>
              {/if}
            {/each}
          </section>
        {/each}
      </div>
    </div>

    {#if layout.edges.length}
      <details class="dependencies xs">
        <summary>Dependencies ({layout.edges.length})</summary>
        <ul>
          {#each layout.edges as edge, index (index)}
            <li>{edge.relationship}{#if edge.via} <span class="muted">· {edge.via}</span>{/if}</li>
          {/each}
        </ul>
      </details>
    {/if}
  </div>
{:else}
  <p class="empty sm muted">No release lanes or external issues.</p>
{/if}

<style>
  .graph { border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); }
  .scroll { overflow: auto; border-radius: inherit; }
  .canvas { position: relative; background: var(--dp-card); }
  .lane { position: absolute; inset-inline: 0; border-bottom: 1px solid var(--dp-border); pointer-events: none; }
  .lane:nth-of-type(even) { background: rgb(0 0 0 / .022); }
  .lane:last-child { border-bottom: 0; }
  .lane-title { position: absolute; left: 12px; width: 136px; padding-block: 10px; pointer-events: auto; }
  .edges { position: absolute; inset: 0; z-index: 1; pointer-events: none; }
  .edges > path { pointer-events: stroke; fill: none; stroke: var(--dp-faint); stroke-width: 1.25; }
  .edges > path:hover, .edges > path.active { stroke: var(--dp-accent); stroke-width: 2; }
  .node {
    position: absolute; z-index: 2; pointer-events: auto; height: 38px; padding: 0 10px;
    display: grid; align-content: center; text-align: left; border: 1px solid var(--k);
    border-left-width: 3px; border-radius: 7px; background: var(--k-soft); color: var(--dp-strong);
  }
  button.node { cursor: pointer; }
  button.node:hover, button.node[aria-current="true"] { border-color: var(--dp-accent); }
  .k-open { border-style: dashed; border-left-width: 1px; }
  .status { font-size: 10px; color: var(--k-text); }
  .reference { border: 1px solid var(--dp-border-strong); background: var(--dp-sunken); color: var(--dp-muted); }
  .external { border-style: dashed; }
  .dependencies { padding: 8px 12px; border-top: 1px solid var(--dp-border); overflow-wrap: anywhere; }
  .dependencies summary { cursor: pointer; }
  .dependencies ul { margin: 6px 0 0; padding-inline-start: 20px; }
  .empty { padding: 10px 12px; }
</style>
