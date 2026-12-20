<script lang="ts">
  import { reviewRequestJsonSchema } from "diffpanel";
  import { EXAMPLE } from "./example";
  import { blocksUsed, describeSchema, type ShapeDoc, type TypePart } from "./model";

  let { schema = reviewRequestJsonSchema(), example = EXAMPLE }: {
    /** The JSON Schema of `diffpanel.review/1`; the validator's own export unless a test passes another. */
    schema?: Record<string, unknown>;
    example?: { request: unknown; url: string; name: string };
  } = $props();

  const docs = $derived(describeSchema(schema));
  const blockIds = $derived(new Map(docs.blocks.map((block) => [block.title, block.id])));
  const shapeIds = $derived(new Set([...docs.items, ...docs.blocks].map((shape) => shape.id)));
  const used = $derived(blocksUsed(example.request, docs.blocks.map((block) => block.title)));
  const exampleJson = $derived(JSON.stringify(example.request, null, 2));

  // Keep old heading fragments on the heading text unless a section already owns that ID.
  function legacyHeadingId(id: string): string | undefined {
    const legacy = `${id}-title`;
    return shapeIds.has(legacy) ? undefined : legacy;
  }

  // What each block holds, beside its fields. Fields, types and whether they are required come from the schema; a
  // block without a line here is still listed in full.
  const PURPOSE: Record<string, string> = {
    text: "A paragraph. Inline links: [label](r:<item>), [label](r:<item>#<anchor>) or [label](https://…).",
    stats: "Headline figures, each with an optional change since the last period.",
    list: "Lines of text as bullets, changes with a direction, or points that need attention.",
    "chart · bar": "One bar per series entry; prev holds last period's value.",
    "chart · line": "One line per series over the x labels.",
    "chart · stacked": "Stacked values, one column per category.",
    "chart · timeline": "When things ran in a day, one row per run.",
    "chart · graph": "Nodes and the edges between them.",
    table: "Rows of cells under labelled columns; sort keys, a filter flag and row IDs as anchors.",
    checklist: "Items that are done or not.",
    section: "A titled group of blocks. Its id is an anchor.",
    columns: "Blocks meant to sit side by side.",
    report: "A reference to another report item in the same review.",
    decision: "A reference to a decision item in the same review.",
  };
  const SHORT_PATTERN = 48;
</script>

{#snippet typeOf(parts: TypePart[])}
  {#each parts as part, index (index)}{#if part.href}<a href={part.href}>{part.text}</a>{:else}{part.text}{/if}{/each}
{/snippet}

{#snippet fields(shape: ShapeDoc)}
  <!-- Explicit roles keep the table's semantics when narrow cards stack its cells. -->
  <!-- svelte-ignore a11y_no_redundant_roles -->
  <table class="fields sm" role="table">
    <!-- svelte-ignore a11y_no_redundant_roles -->
    <thead role="rowgroup"><!-- svelte-ignore a11y_no_redundant_roles --><tr role="row"><th role="columnheader" scope="col">Field</th><th role="columnheader" scope="col">Type</th><th role="columnheader" scope="col">Required</th><th role="columnheader" scope="col">Notes</th></tr></thead>
    <!-- svelte-ignore a11y_no_redundant_roles -->
    <tbody role="rowgroup">
      {#each shape.fields as field, index (index)}
        {@const notes = [field.when ? `when ${field.when}` : "", ...field.notes].filter(Boolean)}
        <!-- svelte-ignore a11y_no_redundant_roles -->
        <tr role="row">
          <td role="cell"><code class="path">{field.path}</code></td>
          <td role="cell" class="mono xs">{@render typeOf(field.type)}</td>
          <td role="cell" class="xs">{#if field.required}<span class="req">required</span>{:else}<span class="faint">optional</span>{/if}</td>
          <td role="cell" class="xs muted">{notes.join("; ")}{#if field.pattern !== undefined}{#if notes.length}; {/if}{#if field.pattern.length <= SHORT_PATTERN}matches <code>{field.pattern}</code>{:else}<details class="pattern"><summary>matches a pattern</summary><code>{field.pattern}</code></details>{/if}{/if}</td>
        </tr>
      {/each}
    </tbody>
  </table>
{/snippet}

<article class="doc" aria-labelledby="heading-schema">
  <header class="intro">
    <h1 id="heading-schema"><span id="schema-title">Report schema</span></h1>
    <p class="sm muted">
      How any agent or tool sends Diffpanel a review with reports. A request (<code>diffpanel.review/1</code>) holds
      decision items and report items; a report is a list of blocks, a set of reports is a bundle, and links tie them
      together. Every field below is read from the JSON Schema the validator exports. The validator also applies rules
      that schema cannot state, such as non-blank text, matching array lengths, cross-references between items, size
      limits and nesting depth.
    </p>
    <nav aria-label="On this page" class="toc xs">
      <a href="#request">Request</a>
      {#each docs.items as item (item.id)}<a href="#{item.id}">{item.title}</a>{/each}
      {#if docs.bundle}<a href="#bundle">Bundle</a>{/if}
      {#if docs.link.length}<a href="#link">Link</a>{/if}
      <a href="#blocks">Blocks</a>
      <a href="#example">Example</a>
    </nav>
  </header>

  <section class="card" id="request" aria-labelledby="heading-request">
    <h2 id="heading-request"><span id="request-title">Request</span></h2>
    <p class="sm muted">
      In a roadmap review, a release's optional <code>doneLine</code> describes what completion looks like.
      The <code>done</code> boolean records whether it is complete. An optional graph edge <code>via</code> labels
      the specific link behind its <code>kind</code>, such as “EXAMPLE-1 blocks EXAMPLE-2”.
    </p>
    {@render fields(docs.request)}
  </section>

  {#each docs.items as item (item.id)}
    <section class="card" id={item.id} aria-labelledby="heading-{item.id}">
      <h2 id="heading-{item.id}"><span id={legacyHeadingId(item.id)}>{item.title}</span></h2>
      {@render fields(item)}
    </section>
  {/each}

  {#if docs.bundle}
    <section class="card" id="bundle" aria-labelledby="heading-bundle">
      <h2 id="heading-bundle"><span id="bundle-title">Bundle</span></h2>
      <p class="sm muted">Set on the request to make its reports one set: <code>main</code> is the entry report, and every other report reaches it through its <code>parent</code> chain.</p>
      {@render fields(docs.bundle)}
    </section>
  {/if}

  {#if docs.link.length}
    <section class="card" id="link" aria-labelledby="heading-link">
      <h2 id="heading-link"><span id="link-title">Link</span></h2>
      <p class="sm muted">A link takes one of these shapes: <code>to</code> is an item ID in the same review and <code>at</code> an anchor inside it; <code>url</code> leaves Diffpanel.</p>
      {#each docs.link as shape (shape.id)}
        <section id={shape.id} aria-labelledby="heading-{shape.id}">
          <h3 id="heading-{shape.id}" class="sm"><code>{shape.title}</code></h3>
          {@render fields(shape)}
        </section>
      {/each}
    </section>
  {/if}

  <section class="card" id="blocks" aria-labelledby="heading-blocks">
    <h2 id="heading-blocks"><span id="blocks-title">Blocks</span></h2>
    <p class="sm muted">A report's <code>blocks</code> hold any of these, chosen by <code>type</code> (and <code>kind</code> for charts and diagrams).</p>
    <nav aria-label="Block types" class="toc xs">
      {#each docs.blocks as block (block.id)}<a href="#{block.id}"><code>{block.title}</code></a>{/each}
    </nav>
    {#each docs.blocks as block (block.id)}
      <section class="block" id={block.id} aria-labelledby="heading-{block.id}">
        <h3 id="heading-{block.id}" class="sm"><code id={legacyHeadingId(block.id)}>{block.title}</code></h3>
        {#if PURPOSE[block.title]}<p class="xs muted">{PURPOSE[block.title]}</p>{/if}
        {@render fields(block)}
      </section>
    {/each}
  </section>

  <section class="card" id="example" aria-labelledby="heading-example">
    <h2 id="heading-example"><span id="example-title">Worked example</span></h2>
    <p class="sm muted">
      A standalone report: one invented week in an open-source build tool's repository, as one request with a single
      report item. <a class="json" href={example.url}>Open the example JSON ({example.name})</a>
    </p>
    {#if used.length}
      <p class="xs muted uses">Blocks it uses:
        {#each used as title (title)}{#if blockIds.has(title)}<a href="#{blockIds.get(title)}"><code>{title}</code></a>{:else}<code>{title}</code>{/if}{/each}
      </p>
    {/if}
    <details>
      <summary class="xs">Show the JSON</summary>
      <pre class="mono">{exampleJson}</pre>
    </details>
  </section>
</article>

<style>
  .doc { display: grid; gap: 16px; padding: 22px 28px 40px; max-width: 1180px; }
  h1 { font-size: 22px; margin: 0; }
  h2 { font-size: 15px; margin: 0 0 8px; }
  h3 { margin: 14px 0 4px; font-weight: 500; }
  p { margin: 0 0 8px; }
  .doc > * { min-width: 0; }
  .intro { display: grid; gap: 8px; max-width: 860px; }
  .intro code { overflow-wrap: anywhere; }
  .toc { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-bottom: 4px; }
  .doc a { text-decoration: underline; text-underline-offset: 2px; }
  .card { container-type: inline-size; padding: 14px 16px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); min-width: 0; scroll-margin-top: 12px; }
  .block { scroll-margin-top: 12px; }
  /* Fixed columns line every shape's table up with the next. */
  .fields { width: 100%; border-collapse: collapse; table-layout: fixed; }
  th:nth-child(1) { width: 30%; }
  th:nth-child(2) { width: 36%; }
  th:nth-child(3) { width: 88px; }
  th { text-align: left; font-weight: 500; color: var(--dp-muted); padding: 6px 8px; border-bottom: 1px solid var(--dp-border); }
  td { padding: 5px 8px; border-bottom: 1px solid var(--dp-border); vertical-align: top; overflow-wrap: anywhere; }
  td:nth-child(3) { white-space: nowrap; }
  .req { color: var(--dp-strong); }
  code { font-family: var(--dp-mono); font-size: 12px; }
  .path { color: var(--dp-strong); }
  .uses { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; }
  summary { cursor: pointer; color: var(--dp-muted); }
  .pattern summary { cursor: pointer; }
  .pattern code { display: block; margin-top: 4px; overflow-wrap: anywhere; font-size: 11px; }
  pre { margin: 8px 0 0; padding: 12px; border-radius: 8px; background: var(--dp-surface); font-size: 11.5px; line-height: 1.5; overflow: auto; max-height: 520px; }
  @media (max-width: 640px) {
    .doc { padding: 16px 12px 32px; }
    .card { padding: 12px; }
  }
  /* Narrow cards stack each field: its path on one line, then its type, whether it is required and its notes. The
     header stays for screen readers. */
  @container (max-width: 560px) {
    .fields thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    .fields, .fields tbody, .fields tr { display: block; }
    .fields tr { padding: 6px 0; border-bottom: 1px solid var(--dp-border); }
    .fields td { display: inline; padding: 0 8px 0 0; border: 0; }
    .fields td:first-child { display: block; }
    .fields td:nth-child(3) { white-space: normal; }
    .fields td:last-child { display: block; }
    .fields td:last-child:empty { display: none; }
  }
</style>
