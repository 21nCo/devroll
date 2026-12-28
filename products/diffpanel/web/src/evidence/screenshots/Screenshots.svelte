<script lang="ts">
  import { Tabs } from "@uifn/components-svelte/tabs";
  import { onMount, tick, untrack } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { plural } from "../../submit/model";
  import Compare from "./compare/Compare.svelte";
  import { isChanged, linkedPair, type CompareMode, type ScreenshotsEvidence } from "./compare/pair";
  import { rememberMode, rememberedMode, shotDetails, shotKey, tabLabels, type LibraryDiff, type ScreenshotLibrary, type Shot } from "./library";
  import ScreenshotSide from "./ScreenshotSide.svelte";
  import StoredImage from "./StoredImage.svelte";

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
  let unavailable = $state<string>();
  const compared = new SvelteMap<string, LibraryDiff>();
  const diff = $derived(key ? compared.get(key) ?? (unavailable === key ? null : undefined) : undefined);
  const pair = $derived(diff && before && after
    ? linkedPair(library, label, { ref: before, ...diff.beforeSize }, { ref: after, ...diff.afterSize }, diff)
    : null);
  const missingImages = new SvelteSet<string>();
  const missing = $derived(!!shot && isMissing(shot));
  let retryComparison = $state(0);

  function isMissing(view: Shot) {
    return (!!view.before && missingImages.has(view.before)) || (!!view.after && missingImages.has(view.after));
  }

  // Only a fresh block retries failed sources. Keep each placeholder visible until that image loads.
  const retrySources = $derived.by(() => {
    const refs = new Set(block.shots.flatMap(({ before, after }) => [before, after]));
    return untrack(() => [...refs].filter((ref): ref is string => ref !== null && missingImages.has(ref)));
  });

  function recovered(ref: string) {
    if (!missingImages.delete(ref)) return;
    const views = tabs ? block.shots : shot ? [shot] : [];
    if (views.some((view) => (view.before === ref || view.after === ref)
      && view.before && view.after && !isMissing(view) && !compared.has(shotKey(view)))) {
      retryComparison += 1;
    }
  }

  const requests = $derived.by(() => {
    retryComparison;
    // A fresh snapshot can restore comparison metadata even when both source images were already available.
    const shots = block.shots;
    const views = tabs ? shots : shot ? [shot] : [];
    const source = library;
    const controller = new AbortController();
    const pending = new Map<string, Promise<LibraryDiff | null>>();

    function load(view: Shot) {
      const current = shotKey(view);
      if (controller.signal.aborted || !view.before || !view.after
        || untrack(() => isMissing(view) || compared.has(current))) return;
      const existing = pending.get(current);
      if (existing) return existing;
      const request = source.diff(view.before, view.after, controller.signal).catch(() => null).then((loaded) => {
        if (loaded && !controller.signal.aborted) compared.set(current, loaded);
        return loaded;
      }).finally(() => pending.delete(current));
      pending.set(current, request);
      return request;
    }
    return { views, load, abort: () => controller.abort() };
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

  $effect(() => {
    const open = shot;
    if (!open) return;
    let current = true;
    // Start the selected comparison immediately, or join it if tab status already requested the pair.
    void requests.load(open)?.then((loaded) => {
      if (current && !loaded) unavailable = shotKey(open);
    });
    return () => { current = false; };
  });

  const labels = $derived(tabLabels(block.shots));
  // A tab's value is its position: UIfn builds element ids from it, and two shot ids can come out as the same element id.
  const tabValues = $derived(block.shots.map((_, index) => String(index)));
  /** The tabs start afresh when the shots change, because UIfn takes a new value before it knows the new tabs. */
  const shotIds = $derived(JSON.stringify(block.shots.map(({ id }) => id)));
  /** The images to check for a missing file. Tabs check every shot, for their dots; the filmstrip has thumbnails. */
  const sources = $derived([...new Set((tabs ? block.shots : shot ? [shot] : []).flatMap((view) => [view.before, view.after]))]);

  function statusOf(view: Shot): "Missing" | "Unavailable" | "New" | "Removed" | "Changed" | "Same" | undefined {
    const failed = [view.before, view.after].filter((ref) => ref !== null && missingImages.has(ref));
    if (failed.length) return failed.every((ref) => library.problem?.(ref!)) ? "Unavailable" : "Missing";
    if (!view.before) return "New";
    if (!view.after) return "Removed";
    const comparedDiff = compared.get(shotKey(view));
    return comparedDiff && (isChanged(comparedDiff, block.threshold) ? "Changed" : "Same");
  }

  function pickMode(next: CompareMode | undefined) {
    if (!next) return;
    pickedMode = next;
    rememberMode(next);
  }

  async function step(event: KeyboardEvent) {
    if (block.shots.length < 2 || event.defaultPrevented || event.metaKey
      || (event.key !== "[" && event.key !== "]")) return;
    const macOption = event.altKey && !event.ctrlKey && navigator.platform.startsWith("Mac");
    if ((event.altKey || event.ctrlKey) && !event.getModifierState("AltGraph") && !macOption) return;
    event.preventDefault();
    const next = (at + (event.key === "]" ? 1 : -1) + block.shots.length) % block.shots.length;
    selectedId = block.shots[next]?.id;
    await tick();
    const selected = strip?.querySelectorAll("button")[next];
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
</script>

{#snippet comparison(shot: Shot)}
  <p class="xs muted"><strong>{shot.label}</strong> · {shotDetails(shot)}</p>
  {#if tabs || (pair && !missing)}
    <!-- A stored diff can outlive either image. Check both sources even in modes that draw only one. -->
    {#each sources as ref (ref)}
      {#if ref}<img src={library.image(ref)} alt="" hidden onerror={() => missingImages.add(ref)} />{/if}
    {/each}
  {/if}
  {#if pair && !missing}
    <div class="shown" class:capped={tabs} style:--ratio={pair.diff.width / pair.diff.height}>
      <Compare {pair} threshold={block.threshold}
        bind:mode={() => pickedMode ?? block.mode ?? (tabs ? "slider" : rememberedMode()), pickMode} bind:marked />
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
    {#key block}
      {#each retrySources as ref (ref)}
        {#if missingImages.has(ref)}
          <img src={library.image(ref)} alt="" hidden onload={() => recovered(ref)} />
        {/if}
      {/each}
    {/key}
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
                  {@const status = statusOf(view)}
                  <Tabs.Trigger unstyled type="button" value={String(index)}>{labels[index]}{#if status}
                      {" "}<span class="dot" class:same={status === "Same"} class:missing={status === "Missing" || status === "Unavailable"} title={status} aria-hidden="true"></span><span class="sr">{status}</span>
                    {/if}</Tabs.Trigger>
                {/each}
              </Tabs.List>
            </div>
            <!-- One panel that follows the open tab, so the comparison keeps its place. The comparison's controls are the tab stops;
                 a panel without them, such as a new screen or a missing image, is one itself. -->
            <Tabs.Content unstyled class="tab-panel" value={String(at)} tabindex={pair && !missing ? -1 : 0}>{@render comparison(shot)}</Tabs.Content>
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
                  {@const turned = library.turned?.(ref)}
                  {#if turned}
                    <StoredImage stored={turned} href={library.image(ref)} cover onerror={() => missingImages.add(ref)} />
                  {:else}
                    <img src={library.image(ref)} alt="" loading="lazy" onerror={() => missingImages.add(ref)} />
                  {/if}
                {/each}
              </span>
              <span class="name xs">
                <strong>{view.label}</strong>
                {#if status}<span class="chip" class:warn={status === "Missing" || status === "Unavailable"} class:ok={status === "Same"}>{status}</span>{/if}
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
