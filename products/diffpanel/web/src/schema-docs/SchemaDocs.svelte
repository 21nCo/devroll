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
  const used = $derived(blocksUsed(example.request, docs.blocks.map((block) => block.title)));
  const exampleJson = $derived(JSON.stringify(example.request, null, 2));

  // What each block is for. Fields, types and whether they are required come from the schema; a block without a
  // line here is still listed in full.
  const PURPOSE: Record<string, string> = {
    text: "A paragraph. Inline links: [label](r:<item>), [label](r:<item>#<anchor>) or [label](https://…).",
    stats: "Headline tiles. The first stat is the report's glance on cards and list rows unless the report sets glance.",
    list: "Bullets, changes with trend marks, or attention lines that count on the report's card.",
    "chart · bar": "Horizontal bars; prev draws last period's bar behind.",
    "chart · line": "One line per series over the x labels.",
    "chart · stacked": "Stacked columns, one per category, with totals.",
    "chart · timeline": "When things ran in a day; rows open what they link to.",
    "chart · graph": "Left-to-right graph laid out by depth from its roots.",
    table: "Sortable columns; filter adds a filter box. A row with a link opens it; a row id is a deep-link anchor.",
    checklist: "Done count in the title.",
    section: "Collapsible group of blocks. Its id is an anchor.",
    columns: "Lays its blocks side by side, wrapping on narrow screens.",
    report: "A card for another report in the same review; opens it in place.",
    decision: "A decision item of the same review, decided right here.",
  };
</script>

{#snippet typeOf(parts: TypePart[])}
  {#each parts as part, index (index)}{#if part.href}<a href={part.href}>{part.text}</a>{:else}{part.text}{/if}{/each}
{/snippet}

{#snippet fields(shape: ShapeDoc)}
  <table class="fields sm">
    <thead><tr><th scope="col">Field</th><th scope="col">Type</th><th scope="col">Required</th><th scope="col">Notes</th></tr></thead>
    <tbody>
      {#each shape.fields as field, index (index)}
        <tr>
          <td><code class="path">{field.path}</code></td>
          <td class="mono xs">{@render typeOf(field.type)}</td>
          <td class="xs">{#if field.required}<span class="req">required</span>{:else}<span class="faint">optional</span>{/if}</td>
          <td class="xs muted">{[field.when ? `when ${field.when}` : "", ...field.notes].filter(Boolean).join("; ")}</td>
        </tr>
      {/each}
    </tbody>
  </table>
{/snippet}

<article class="doc" aria-labelledby="schema-title">
  <header class="intro">
    <h1 id="schema-title">Report schema</h1>
    <p class="sm muted">
      How any agent or tool sends Diffpanel a review with reports. A request (<code>diffpanel.review/1</code>) holds
      decision items and report items; a report is a list of blocks, a set of reports is a bundle, and links tie them
      together. Every field below is read from the JSON Schema the validator exports, so this page always matches what
      Diffpanel accepts. Cross-references, size limits and nesting depth are checked only by the validator.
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

  <section class="card" id="request" aria-labelledby="request-title">
    <h2 id="request-title">Request</h2>
    {@render fields(docs.request)}
  </section>

  {#each docs.items as item (item.id)}
    <section class="card" id={item.id} aria-labelledby="{item.id}-title">
      <h2 id="{item.id}-title">{item.title}</h2>
      {@render fields(item)}
    </section>
  {/each}

  {#if docs.bundle}
    <section class="card" id="bundle" aria-labelledby="bundle-title">
      <h2 id="bundle-title">Bundle</h2>
      <p class="sm muted">Set on the request to make its reports one set: <code>main</code> is the entry report, and every other report reaches it through its <code>parent</code> chain.</p>
      {@render fields(docs.bundle)}
    </section>
  {/if}

  {#if docs.link.length}
    <section class="card" id="link" aria-labelledby="link-title">
      <h2 id="link-title">Link</h2>
      <p class="sm muted">A link takes one of these shapes: <code>to</code> is an item ID in the same review and <code>at</code> an anchor inside it; <code>url</code> leaves Diffpanel.</p>
      {#each docs.link as shape (shape.id)}
        <h3 id={shape.id} class="sm"><code>{shape.title}</code></h3>
        {@render fields(shape)}
      {/each}
    </section>
  {/if}

  <section class="card" id="blocks" aria-labelledby="blocks-title">
    <h2 id="blocks-title">Blocks</h2>
    <p class="sm muted">A report's <code>blocks</code> hold any of these, chosen by <code>type</code> (and <code>kind</code> for charts and diagrams).</p>
    <nav aria-label="Block types" class="toc xs">
      {#each docs.blocks as block (block.id)}<a href="#{block.id}"><code>{block.title}</code></a>{/each}
    </nav>
    {#each docs.blocks as block (block.id)}
      <section class="block" id={block.id} aria-labelledby="{block.id}-title">
        <h3 id="{block.id}-title" class="sm"><code>{block.title}</code></h3>
        {#if PURPOSE[block.title]}<p class="xs muted">{PURPOSE[block.title]}</p>{/if}
        {@render fields(block)}
      </section>
    {/each}
  </section>

  <section class="card" id="example" aria-labelledby="example-title">
    <h2 id="example-title">Worked example</h2>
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
  .intro { display: grid; gap: 8px; max-width: 860px; }
  .toc { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-bottom: 4px; }
  .card { padding: 14px 16px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); min-width: 0; scroll-margin-top: 12px; }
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
  pre { margin: 8px 0 0; padding: 12px; border-radius: 8px; background: var(--dp-surface); font-size: 11.5px; line-height: 1.5; overflow: auto; max-height: 520px; }
  /* Narrow windows stack each field: its path on one line, then its type, whether it is required and its notes. */
  @media (max-width: 640px) {
    .doc { padding: 16px 12px 32px; }
    .card { padding: 12px; }
    .fields thead { display: none; }
    .fields, .fields tbody, .fields tr { display: block; }
    .fields tr { padding: 6px 0; border-bottom: 1px solid var(--dp-border); }
    .fields td { display: inline; padding: 0 8px 0 0; border: 0; }
    .fields td:first-child { display: block; }
    .fields td:nth-child(3) { white-space: normal; }
    .fields td:last-child { display: block; }
    .fields td:last-child:empty { display: none; }
  }
</style>
