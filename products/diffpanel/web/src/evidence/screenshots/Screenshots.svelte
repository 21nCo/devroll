<script lang="ts">
  import { Tabs } from "@uifn/components-svelte/tabs";
  import { onMount, tick, untrack } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { plural } from "../../submit/model";
  import Compare from "./compare/Compare.svelte";
  import { isChanged, linkedPair, pairKey, type CompareMode, type ScreenshotsEvidence } from "./compare/pair";
  import { rememberMode, rememberedMode, shotDetails, shotKey, tabLabels, type LibraryDiff, type ScreenshotLibrary, type Shot } from "./library";
  import ScreenshotSide from "./ScreenshotSide.svelte";

  let { block, library, switcher = "strip" }: {
    block: ScreenshotsEvidence;
    library: ScreenshotLibrary;
    /** Tabs above the images, as in a decision review, which also opens in Slider and caps the image height. */
    switcher?: "strip" | "tabs";
  } = $props();
  const tabs = $derived(switcher === "tabs");

  // The viewer needs a script to run. An HTML export carries this same viewer and its images (export/screenshots).
  let interactive = $state(false);
  onMount(() => { interactive = true; });

  const sides = ["Before", "After"] as const;
  let selectedId = $state(untrack(() => block.shots[0]?.id));
  let pickedMode = $state<CompareMode>();
  let marked = $state(false);
  let strip: HTMLElement | undefined = $state();
  const at = $derived(Math.max(0, block.shots.findIndex(({ id }) => id === selectedId)));
  const shot = $derived(block.shots[at]);
  $effect(() => {
    selectedId = shot?.id;
  });
  const key = $derived(shot && shotKey(shot));
  const before = $derived(shot?.before);
  const after = $derived(shot?.after);
  const label = $derived(shot?.label ?? "");
  /** Where Slider's divider stands. Kept here, because the slider goes away while the next comparison loads. */
  let divider = $state(50);
  /** By `pairKey`: a comparison, or null when asking for it brought none. */
  const compared = new SvelteMap<string, LibraryDiff | null>();
  const diff = $derived(shot && comparisonOf(shot));
  const pair = $derived(diff && before && after
    ? linkedPair(library, label, { ref: before, ...diff.beforeSize }, { ref: after, ...diff.afterSize }, diff)
    : null);
  const missingImages = new SvelteSet<string>();
  const loadedImages = new SvelteSet<string>();
  const missing = $derived(!!shot && isMissing(shot));

  function comparisonOf({ before, after }: Shot) {
    return before && after ? compared.get(pairKey(before, after)) : undefined;
  }

  function isMissing(view: Shot) {
    return (!!view.before && missingImages.has(view.before)) || (!!view.after && missingImages.has(view.after));
  }

  const missingOf = (views: readonly Shot[]) =>
    [...new Set(views.flatMap(({ before, after }) => [before, after]))].filter((ref): ref is string => ref !== null && missingImages.has(ref));
  // A fresh block checks all failed sources again, and opening a view checks its own. Each placeholder stays until its
  // image loads.
  const retrySources = $derived.by(() => {
    const { shots } = block;
    return untrack(() => missingOf(shots));
  });
  const openedId = $derived(shot?.id);
  const reopenedSources = $derived.by(() => {
    openedId;
    return untrack(() => missingOf(shot ? [shot] : []));
  });

  function recovered(ref: string) {
    loadedImages.add(ref);
    if (!missingImages.delete(ref)) return;
    for (const view of requests.views) if (view.before === ref || view.after === ref) void requests.load(view, true);
  }

  const requests = $derived.by(() => {
    // A fresh snapshot can restore comparison metadata even when both source images were already available.
    const shots = block.shots;
    const views = tabs ? shots : shot ? [shot] : [];
    const source = library;
    const controller = new AbortController();
    /** What this snapshot asked for, by `pairKey`. A pair without a comparison stays; a request that failed does not. */
    const asked = new Map<string, Promise<void>>();

    /** Asks for a view's comparison, or joins the request for its pair. `again` is for a source that came back. */
    function load(view: Shot, again = false): Promise<void> | undefined {
      const { before, after } = view;
      if (controller.signal.aborted || !before || !after || untrack(() => isMissing(view) || comparisonOf(view))) return;
      const key = pairKey(before, after);
      const existing = again ? undefined : asked.get(key);
      if (existing) return existing;
      const settle = (loaded: LibraryDiff | null) => {
        if (controller.signal.aborted || asked.get(key) !== request) return false;
        compared.set(key, loaded);
        return true;
      };
      const request: Promise<void> = source.diff(before, after, controller.signal).then(
        (loaded) => { settle(loaded); },
        () => { if (settle(null)) asked.delete(key); },
      );
      asked.set(key, request);
      return request;
    }
    return { views, load, abort: () => controller.abort() };
  });

  $effect(() => {
    // The open comparison goes first. It joins a request that a tab's status already made for the pair.
    if (shot) void requests.load(shot);
  });

  $effect(() => {
    const { views, load, abort } = requests;
    // Tab status requests belong to the snapshot, so selecting a different tab leaves them running.
    const open = untrack(() => shot);
    void (async () => {
      for (const view of views) if (view !== open) await load(view);
    })();
    return abort;
  });

  const labels = $derived(tabLabels(block.shots));
  // A tab's value is its position: UIfn builds element ids from it, and two shot ids can come out as the same element id.
  const tabValues = $derived(block.shots.map((_, index) => String(index)));
  /** The tabs start afresh when the shots change, because UIfn takes a new value before it knows the new tabs. */
  const shotIds = $derived(JSON.stringify(block.shots.map(({ id }) => id)));
  /** The images to check for a missing file. Tabs check every shot, for their dots; the filmstrip has thumbnails. */
  const sources = $derived([...new Set((tabs ? block.shots : shot ? [shot] : []).flatMap((view) => [view.before, view.after]))]);

  function statusOf(view: Shot): "Missing" | "New" | "Removed" | "Changed" | "Same" | "Unavailable" | undefined {
    if (isMissing(view)) return "Missing";
    if (!view.before) return "New";
    if (!view.after) return "Removed";
    const comparison = comparisonOf(view);
    if (comparison) return isChanged(comparison, block.threshold) ? "Changed" : "Same";
    // Until both images have loaded, the cause can still be a missing one.
    return tabs && comparison === null && loadedImages.has(view.before) && loadedImages.has(view.after) ? "Unavailable" : undefined;
  }

  function pickMode(next: CompareMode | undefined) {
    if (!next) return;
    pickedMode = next;
    rememberMode(next);
  }

  function focusTab(index: number) {
    const button = strip?.querySelectorAll("button")[index];
    button?.focus({ preventScroll: true });
    return button;
  }

  // A refresh that changes the shots builds the tabs again, so a focused tab hands its focus to the new tab of its shot.
  let tabIds: string[] = [];
  $effect.pre(() => {
    shotIds;
    untrack(() => {
      const focused = tabs && strip ? [...strip.querySelectorAll("button")].findIndex((button) => button === document.activeElement) : -1;
      const held = tabIds[focused];
      tabIds = block.shots.map(({ id }) => id);
      if (held === undefined) return;
      void tick().then(() => {
        const index = tabIds.indexOf(held);
        focusTab(index < 0 ? at : index);
      });
    });
  });

  async function step(event: KeyboardEvent) {
    if (block.shots.length < 2 || event.defaultPrevented || event.metaKey
      || (event.key !== "[" && event.key !== "]")) return;
    const macOption = event.altKey && !event.ctrlKey && navigator.platform.startsWith("Mac");
    if ((event.altKey || event.ctrlKey) && !event.getModifierState("AltGraph") && !macOption) return;
    event.preventDefault();
    const next = (at + (event.key === "]" ? 1 : -1) + block.shots.length) % block.shots.length;
    selectedId = block.shots[next]?.id;
    await tick();
    focusTab(next)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
</script>

{#snippet statusDot(status: ReturnType<typeof statusOf>)}
  {#if status}
    {" "}<span class="dot" class:same={status === "Same"} class:missing={status === "Missing"} class:unavailable={status === "Unavailable"} title={status} aria-hidden="true"></span><span class="sr">{status}</span>
  {/if}
{/snippet}

{#snippet retries(refs: readonly string[])}
  {#each refs as ref (ref)}
    {#if missingImages.has(ref)}
      <img src={library.image(ref)} alt="" hidden onload={() => recovered(ref)} />
    {/if}
  {/each}
{/snippet}

{#snippet comparison(shot: Shot)}
  <!-- One viewport has no tab to carry its status. -->
  <p class="xs muted"><strong>{shot.label}</strong>{#if tabs && block.shots.length === 1}{@render statusDot(statusOf(shot))}{/if} · {shotDetails(shot)}</p>
  {#if tabs || (pair && !missing)}
    <!-- A stored diff can outlive either image. Check both sources even in modes that draw only one. -->
    {#each sources as ref (ref)}
      {#if ref}<img src={library.image(ref)} alt="" hidden onload={() => loadedImages.add(ref)} onerror={() => missingImages.add(ref)} />{/if}
    {/each}
  {/if}
  {#if pair && !missing}
    <div class="shown" class:capped={tabs} style:--ratio={pair.diff.width / pair.diff.height}>
      <Compare {pair} threshold={block.threshold}
        bind:mode={() => pickedMode ?? block.mode ?? (tabs ? "slider" : rememberedMode()), pickMode} bind:marked bind:divider />
    </div>
  {:else if before && after && !missing && diff === undefined}
    <p class="loading xs muted" role="status">Loading comparison…</p>
  {:else}
    {#if before && after && !missing}
      <p class="xs muted">Comparison unavailable</p>
    {/if}
    {#key key}
      <div class="sides" class:capped={tabs}>
        {#each sides as side}
          {@const ref = side === "Before" ? before : after}
          <ScreenshotSide {library} {side} label={shot.label} ref={ref ?? null} missing={!!ref && missingImages.has(ref)}
            onfailure={() => ref && missingImages.add(ref)} />
        {/each}
      </div>
    {/key}
  {/if}
{/snippet}

{#if interactive && shot}
  <!-- The shortcut is scoped to focus within this viewer, including the controls of the selected comparison. -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <section class="block" data-evidence="screenshots" aria-label="Screenshots: {block.title}" onkeydown={step}>
    {#key block}{@render retries(retrySources)}{/key}
    {#key openedId}{@render retries(reopenedSources)}{/key}
    <header class="head">
      <strong class="path sm">{block.title}</strong>
      <span class="xs">{plural(block.shots.length, "view")}</span>
    </header>
    <div class="body">
      {#if block.caption}<p class="muted sm">{block.caption}</p>{/if}
      {#if tabs && block.shots.length > 1}
        {#key shotIds}
          <Tabs.Root unstyled class="tab-root" items={tabValues} value={String(at)}
            onValueChange={(value: string) => (selectedId = block.shots[Number(value)]?.id)}>
            <div class="tabs" bind:this={strip}>
              <Tabs.List unstyled aria-label="Viewports">
                {#each block.shots as view, index (view.id)}
                  <Tabs.Trigger unstyled type="button" value={String(index)}>{labels[index]}{@render statusDot(statusOf(view))}</Tabs.Trigger>
                {/each}
              </Tabs.List>
            </div>
            <!-- One panel that follows the open tab, so the comparison keeps its place. The comparison's controls are the tab stops;
                 a panel without them, such as a new screen or a missing image, is one itself. -->
            <Tabs.Content unstyled class="tab-panel" value={String(at)} tabindex={pair && !missing ? -1 : 0}>{@render comparison(shot)}</Tabs.Content>
            <!-- The other tabs name a panel too: an empty, hidden one. These take over each other's tabs as well, because UIfn
                 drops a focus move when a panel comes or goes with it. -->
            {#each tabValues.filter((value) => value !== String(at)) as value, index (index)}
              <Tabs.Content unstyled {value} />
            {/each}
          </Tabs.Root>
        {/key}
      {:else}
        {@render comparison(shot)}
      {/if}

      {#if !tabs && block.shots.length > 1}
        <div class="strip" role="group" aria-label="Viewports and themes" bind:this={strip}>
          {#each block.shots as view (view.id)}
            {@const thumbnail = [view.after, view.before].find((ref) => ref && !missingImages.has(ref))}
            {@const status = statusOf(view)}
            <button type="button" class="thumb" aria-pressed={shot.id === view.id} onclick={() => (selectedId = view.id)}>
              <span class="preview" aria-hidden="true">
                <!-- The error can arrive after a source check has already picked the other thumbnail. -->
                {#each thumbnail ? [thumbnail] : [] as ref (ref)}
                  <img src={library.image(ref)} alt="" loading="lazy" onerror={() => missingImages.add(ref)} />
                {/each}
              </span>
              <span class="name xs">
                <strong>{view.label}</strong>
                {#if status}<span class="chip" class:warn={status === "Missing"} class:ok={status === "Same"}>{status}</span>{/if}
              </span>
              <span class="xs muted">{shotDetails(view)}</span>
            </button>
          {/each}
        </div>
      {/if}
      {#if block.shots.length > 1}
        <p class="xs muted"><kbd>[</kbd> <kbd>]</kbd> Previous or next view</p>
      {/if}
    </div>
  </section>
{/if}

<style>
  .head { justify-content: space-between; overflow-wrap: anywhere; }
  .head span { flex: none; }
  .body { display: grid; gap: 8px; min-width: 0; padding: 10px; overflow-wrap: anywhere; }
  p { margin: 0; }
  .loading { padding: 16px 0; }
  .sides { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .shown { min-width: 0; }
  /* An image keeps its shape, so its height is capped through its width. The labels at its ends follow it. */
  .capped { --cap: min(360px, 50vh); }
  .shown.capped :global(:is(.stack, .ends, .compare > .frame, .sides > figure)) { width: 100%; max-width: calc(var(--cap) * var(--ratio)); margin-inline: auto; }
  .sides.capped :global(img) { max-height: var(--cap); }
  .body :global(:is(.tab-root, .tab-panel)) { display: grid; gap: 8px; min-width: 0; }
  .tabs { min-width: 0; }
  /* The look of shell/Segments.svelte, with buttons that grow with a wrapped label. A tab's corner follows the row's, less its 2px padding. */
  .tabs :global([role="tablist"]) { display: inline-flex; flex-wrap: wrap; justify-self: start; gap: 2px; padding: 2px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-sunken); }
  .tabs :global([role="tab"]) { min-height: 24px; padding: 0 9px; border: 0; border-radius: var(--uifn-shape-tab-radius, calc(var(--dp-radius) - 2px)); background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .tabs :global([role="tab"]:hover) { color: var(--dp-strong); }
  .tabs :global([role="tab"][aria-selected="true"]) { background: var(--dp-card); color: var(--dp-strong); box-shadow: 0 0 0 1px var(--dp-border); }
  .dot { display: inline-block; width: 6px; height: 6px; margin-left: 3px; border-radius: 50%; vertical-align: middle; background: var(--dp-accent); }
  .dot.same { background: var(--dp-ok); }
  .dot.missing { background: var(--dp-warn); }
  .dot.unavailable { background: transparent; box-shadow: inset 0 0 0 1.5px var(--dp-muted); }
  .strip { display: flex; align-items: stretch; gap: 8px; min-width: 0; padding: 3px; overflow-x: auto; }
  .thumb { display: grid; align-content: start; gap: 4px; width: 168px; max-width: 85%; flex: none; padding: 4px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); color: var(--dp-fg); text-align: left; cursor: pointer; }
  .thumb:hover { border-color: var(--dp-border-strong); }
  .thumb[aria-pressed="true"] { border-color: var(--dp-accent); box-shadow: 0 0 0 1px var(--dp-accent); }
  .thumb:focus-visible { outline-offset: 1px; }
  .preview { height: 64px; border-radius: var(--dp-radius); overflow: hidden; background: var(--dp-sunken); }
  .preview img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top left; }
  .name { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 4px; }
  kbd { padding: 0 4px; border: 1px solid var(--dp-border-strong); border-radius: 4px; background: var(--dp-surface); font: inherit; font-family: var(--dp-mono); }
</style>
