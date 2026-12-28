<script lang="ts">
  import type { ComponentProps, Snippet } from "svelte";
  import Icon from "../shell/Icon.svelte";
  import CodeBlock from "./CodeBlock.svelte";
  import DiffBlock from "./DiffBlock.svelte";
  import IssueList from "./IssueList.svelte";
  import { safeHref, type Evidence } from "./model";
  import type { ScreenshotsEvidence } from "./screenshots/compare/pair";
  import { matchScreenshots, type ScreenshotGroups } from "./screenshots/identity";
  import { daemonLibrary } from "./screenshots/library";
  import Screenshots from "./screenshots/Screenshots.svelte";
  import SequenceDiagram from "./SequenceDiagram.svelte";

  let { evidence, repository, label = "Evidence", switcher, screenshots }: {
    evidence: readonly Evidence[];
    repository?: string;
    /** The heading above the blocks; null leaves it out, as inside a report, where each block stands alone. */
    label?: string | null;
    /** How a screenshots block moves between its viewports; decision reviews use tabs. */
    switcher?: ComponentProps<typeof Screenshots>["switcher"];
    /** Draws a screenshots block in the viewer's place, as in an HTML export, which has no local daemon to ask. */
    screenshots?: Snippet<[ScreenshotsEvidence]>;
  } = $props();

  let previousScreenshots: ScreenshotGroups<symbol> = new Map();

  const entries = $derived.by(() => {
    const { keys, groups } = matchScreenshots(evidence.filter((entry) => entry.type === "screenshots"), previousScreenshots, Symbol);
    previousScreenshots = groups;
    let screenshot = 0;
    return evidence.map((entry, index) => ({ entry, key: entry.type === "screenshots" ? keys[screenshot++]! : index }));
  });
</script>

{#if evidence.length}
  <section class="evidence" aria-label={label ?? undefined}>
    {#if label}<div class="eyebrow">{label}</div>{/if}
    {#each entries as { entry, key } (key)}
      {#if entry.type === "code"}
        <CodeBlock code={entry} {repository} />
      {:else if entry.type === "diff"}
        <DiffBlock diff={entry} {repository} />
      {:else if entry.type === "diagram"}
        <SequenceDiagram source={entry.source} />
      {:else if entry.type === "issues"}
        <IssueList issues={entry} />
      {:else if entry.type === "screenshots"}
        {#if screenshots}{@render screenshots(entry)}{:else}<Screenshots block={entry} library={daemonLibrary} {switcher} />{/if}
      {:else if entry.type === "link"}
        {@const href = safeHref(entry.url)}
        <div class="link sm" data-evidence="link">
          <Icon name="link" size={14} />
          {#if href}<a {href} target="_blank" rel="noopener noreferrer">{entry.label}</a>{:else}<span>{entry.label}</span>{/if}
          {#if entry.note}<span class="muted xs">{entry.note}</span>{/if}
        </div>
      {/if}
    {/each}
  </section>
{/if}

<style>
  .evidence { display: grid; gap: 10px; min-width: 0; }
  .link { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 6px; min-width: 0; overflow-wrap: anywhere; }
  .link :global(.icon) { align-self: center; color: var(--dp-muted); }
  /* Shared by every block: a bordered card whose long content scrolls inside it instead of widening the page. */
  .evidence :global(.block) { position: relative; min-width: 0; max-width: 100%; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); overflow: hidden; }
  .evidence :global(.block > .head) { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 7px 10px; border-bottom: 1px solid var(--dp-border); background: var(--dp-surface); color: var(--dp-muted); }
  .evidence :global(.block:is(.code, .diff) > .head) { flex-wrap: wrap; }
  .evidence :global(.block > .head a) { display: inline-flex; align-items: center; gap: 3px; flex: none; }
  .evidence :global(.block .path) { color: var(--dp-strong); }
  .evidence :global(.block :is(pre.lines, .scroll):focus-visible) { outline-offset: -2px; }
  .evidence :global(.sr) { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
  .evidence :global(.block > pre.lines) { margin: 0; padding: 6px 0; max-height: 360px; overflow: auto; background: var(--dp-surface); line-height: 1.55; }
</style>
