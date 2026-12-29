<script lang="ts">
  import { Tabs } from "@uifn/components-svelte/tabs";
  import { onMount, tick, untrack } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { plural } from "../../submit/model";
  import Icon from "../../shell/Icon.svelte";
  import Compare from "./compare/Compare.svelte";
  import { isChanged, linkedPair, pairKey, type CompareMode, type CompareSide, type ScreenshotsEvidence } from "./compare/pair";
  import Sides from "./compare/Sides.svelte";
  import FullSize, { type FullSizePicture } from "./FullSize.svelte";
  import { fileDetails, rememberMode, rememberedMode, shotDetails, shotKey, shotLabels, tabLabels, type ImageFile, type LibraryDiff, type ScreenshotLibrary, type Shot } from "./library";
  import ScreenshotSide from "./ScreenshotSide.svelte";
  import StoredImage from "./StoredImage.svelte";

  let { block, library, switcher = "strip", capped }: {
    block: ScreenshotsEvidence;
    library: ScreenshotLibrary;
    /** Tabs above the images, as in a decision review, which also opens in Slider and caps the image height. */
    switcher?: "strip" | "tabs";
    /** Caps the image height with a filmstrip too, as in an HTML export. */
    capped?: boolean;
  } = $props();
  const tabs = $derived(switcher === "tabs");
  const limited = $derived(capped ?? tabs);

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
  /** Keep the divider through a tab's loading state. Filmstrips use the slider's own position. */
  let divider = $state(50);
  const compared = new SvelteMap<string, LibraryDiff>();
  const viewedComparisons = new SvelteSet<string>();
  const diff = $derived(shot && comparisonOf(shot));
  const pair = $derived(diff && before && after
    ? linkedPair(library, label, { ref: before, ...diff.beforeSize }, { ref: after, ...diff.afterSize }, diff)
    : null);
  const missingImages = new SvelteSet<string>();
  const missing = $derived(!!shot && isMissing(shot));

  // The type and size of the open shot's files, asked for once their images have loaded.
  const loadedImages = new SvelteSet<string>();
  const files = new SvelteMap<string, ImageFile>();
  /** The files asked for and not answered yet, so no image is read twice at a time. */
  const reading = new Set<string>();
  $effect(() => {
    for (const ref of [before, after]) {
      if (!ref || !loadedImages.has(ref) || reading.has(ref) || untrack(() => files.has(ref))) continue;
      reading.add(ref);
      void library.file(ref).then((file) => { if (file) files.set(ref, file); }).catch(() => { /* The ref alone still names it. */ })
        .finally(() => reading.delete(ref));
    }
  });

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
    return tabs ? untrack(() => missingOf(shot ? [shot] : [])) : [];
  });

  function recovered(ref: string) {
    if (!missingImages.delete(ref)) return;
    // The filmstrip renders a new visible image, which reports its own load.
    if (tabs) loadedImages.add(ref);
    const { views, load } = requests;
    const retried = new Set<string>();
    for (const view of views) {
      const { before, after } = view;
      if (!before || !after || (before !== ref && after !== ref)) continue;
      const key = pairKey(before, after);
      if (retried.has(key)) continue;
      retried.add(key);
      void load(view, "recover");
    }
  }

  const requests = $derived.by(() => {
    // A fresh snapshot can restore comparison metadata even when both source images were already available.
    const shots = block.shots;
    const views = tabs ? shots : shot ? [shot] : [];
    const source = library;
    const controller = new AbortController();
    const pending = new Map<string, Promise<LibraryDiff | null | undefined>>();
    const unavailable = new SvelteMap<string, "missing" | "failed">();

    function load(view: Shot, reason: "open" | "preload" | "recover" = "open"): Promise<LibraryDiff | null | undefined> | undefined {
      const { before, after } = view;
      if (controller.signal.aborted || !before || !after) return;
      const current = pairKey(before, after);
      if (untrack(() => isMissing(view))) return;
      // A filmstrip reveals a shot's comparison only after the reader visits it or opens it at full size.
      if (!tabs) viewedComparisons.add(shotKey(view));
      const previous = untrack(() => unavailable.get(current));
      if (untrack(() => compared.has(current)) || (reason === "preload" && previous) || (reason === "open" && previous === "missing")) return;
      const existing = pending.get(current);
      if (existing) {
        // A request started before recovery may still fail or answer that the pair is missing.
        if (reason !== "recover") return existing;
        return existing.then((loaded) => loaded ?? pending.get(current) ?? load(view, "recover"));
      }
      const request = source.diff(before, after, controller.signal).then((loaded) => {
        if (!controller.signal.aborted) {
          if (loaded) compared.set(current, loaded);
          else unavailable.set(current, "missing");
        }
        return loaded;
      }, () => {
        // Keep the fallback visible, but let the next visit retry a failed request.
        if (!controller.signal.aborted) unavailable.set(current, "failed");
        return undefined;
      }).finally(() => pending.delete(current));
      pending.set(current, request);
      return request;
    }
    return { views, load, unavailable, abort: () => controller.abort() };
  });

  function comparisonOf(view: Shot) {
    const { before, after } = view;
    if (!before || !after) return undefined;
    if (!tabs && !viewedComparisons.has(shotKey(view))) return undefined;
    const key = pairKey(before, after);
    return compared.get(key) ?? (requests.unavailable.has(key) ? null : undefined);
  }

  $effect(() => {
    // The open comparison goes first. It joins a request that a tab's status already made for the pair.
    if (shot) void requests.load(shot);
  });

  $effect(() => {
    const { views, load, abort } = requests;
    // Tab status requests belong to the snapshot, so selecting a different tab leaves them running.
    const open = untrack(() => shot);
    void (async () => {
      for (const view of views) if (view !== open) await load(view, "preload");
    })();
    return abort;
  });

  const labels = $derived(tabs ? tabLabels(block.shots) : shotLabels(block.shots));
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
    const comparison = comparisonOf(view);
    if (comparison) return isChanged(comparison, block.threshold) ? "Changed" : "Same";
    // Until both images have loaded, the cause can still be a missing one.
    return tabs && comparison === null && loadedImages.has(view.before) && loadedImages.has(view.after) ? "Unavailable" : undefined;
  }

  type Side = { shot: string; side: CompareSide };
  const holds = (ref: string | null | undefined) => !!ref && !missingImages.has(ref);
  /** Every picture there is to open, before then after per shot. A missing one is left out. */
  const pictures = $derived(block.shots.flatMap((view, index) => (["before", "after"] as const).flatMap((side): (FullSizePicture & Side)[] => {
    const ref = view[side];
    if (!ref || !holds(ref)) return [];
    const pair = view.before && view.after && !isMissing(view);
    const sizes = pair ? comparisonOf(view) : null;
    const recorded = side === "before" ? sizes?.beforeSize : sizes?.afterSize;
    const turned = sizes === null ? library.turned?.(ref) : undefined;
    return [{
      ref, shot: view.id, side, src: library.image(ref), alt: `${view.label}, ${side}`,
      label: `${side === "before" ? "Before" : "After"} · ${labels[index]}`,
      size: recorded && (library.carried?.(recorded) ?? recorded),
      asStored: !!sizes,
      pending: sizes === undefined,
      turned: turned && { ...turned, ...library.carried?.(turned) },
    }];
  })));
  let opened = $state<Side & { stepped?: boolean }>();
  let opener: HTMLElement | undefined;
  let viewer: HTMLElement | undefined = $state();
  const openedAt = $derived(opened ? pictures.findIndex(({ shot, side }) => shot === opened?.shot && side === opened.side) : -1);
  const openedShot = $derived(opened && block.shots.find(({ id }) => id === opened?.shot));
  $effect(() => {
    // Full-size navigation can reach a shot whose comparison the filmstrip has not requested yet.
    if (openedShot && openedShot !== shot) void requests.load(openedShot);
  });
  /** A picture opens once it has loaded: until then its file can still turn out to be missing. */
  const ready = (ref: string | null | undefined) => holds(ref) && loadedImages.has(ref!);

  function open(side: CompareSide) {
    if (shot && ready(shot[side])) opened = { shot: shot.id, side };
  }
  /** Focus goes to `target`, or to the viewer's button when that is gone, or to the viewer when it has no button. */
  async function restoreFocus(target?: HTMLElement) {
    await tick();
    if (!viewer) return;
    for (const next of [target, viewer.querySelector<HTMLElement>("[data-full-size]")]) {
      next?.focus({ preventScroll: true });
      if (next && document.activeElement === next) return;
    }
    focusViewer();
  }
  function focusViewer() {
    if (!viewer) return;
    viewer.tabIndex = -1;
    viewer.focus({ preventScroll: true });
  }
  function closeFullSize() {
    opened = undefined;
    void restoreFocus(opener);
  }
  // A refresh can take away the shot that is open.
  $effect(() => { if (opened && openedAt < 0) untrack(closeFullSize); });

  function stepTo(index: number) {
    const next = pictures[index];
    if (next) opened = { shot: next.shot, side: next.side, stepped: true };
  }
  /** Any image element can find a file missing. At full size, that picture is skipped while stepping, and closes when it was the one opened. */
  function imageMissing(ref: string) {
    const index = openedAt;
    const shown = pictures[index]?.ref === ref;
    const focused = viewer?.contains(document.activeElement) ? document.activeElement : null;
    missingImages.add(ref);
    if (shown && opened?.stepped && pictures.length) stepTo(index % pictures.length);
    else if (shown) closeFullSize();
    // The controls of the comparison go with it.
    else if (focused) void tick().then(() => { if (!focused.isConnected) void restoreFocus(); });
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
        if (!focusTab(index < 0 ? at : index)) focusViewer();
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

{#snippet details(side: CompareSide)}
  {@const picked = [side, side === "after" ? "before" : "after"].find((name): name is CompareSide => holds(shot?.[name as CompareSide]))}
  {#if picked && shot?.[picked]}
    <div class="details">
      <button type="button" class="btn ghost sm" data-full-size disabled={!ready(shot[picked])} onclick={() => open(picked)}><Icon name="expand" size={12} /> Full size</button>
      <span class="xs faint mono" title={shot[picked]} data-file>{fileDetails(shot[picked], files.get(shot[picked]))}</span>
    </div>
  {/if}
{/snippet}

{#snippet statusDot(status: ReturnType<typeof statusOf>, missingImage: boolean)}
  {#if status}
    {" "}<span class="dot" class:same={status === "Same"} class:missing={status === "Missing" || (status === "Unavailable" && missingImage)} class:unavailable={status === "Unavailable" && !missingImage} title={status} aria-hidden="true"></span><span class="sr">{status}</span>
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
  <p class="xs muted"><strong>{shot.label}</strong>{#if tabs && block.shots.length === 1}{@render statusDot(statusOf(shot), missing)}{/if} · {shotDetails(shot)}</p>
  {#if tabs || (pair && !missing)}
    <!-- A stored diff can outlive either image. Check both sources even in modes that draw only one. -->
    {#each sources as ref (ref)}
      {#if ref}<img src={library.image(ref)} alt="" hidden onload={() => loadedImages.add(ref)} onerror={() => imageMissing(ref)} />{/if}
    {/each}
  {/if}
  {#if pair && !missing}
    <div class="shown" class:capped={limited} style:--ratio={pair.diff.width / pair.diff.height}>
      <Compare {pair} threshold={block.threshold}
        bind:mode={() => pickedMode ?? block.mode ?? (tabs ? "slider" : rememberedMode()), pickMode} bind:marked
        divider={tabs ? divider : undefined} ondividermove={tabs ? (next) => (divider = next) : undefined}
        onopen={open} canopen={(side) => ready(shot[side])}>
        {#snippet children(side)}{@render details(side)}{/snippet}
      </Compare>
    </div>
  {:else if before && after && !missing && diff === undefined}
    <p class="loading xs muted" role="status">Loading comparison…</p>
  {:else}
    {#if before && after && !missing}
      <p class="xs muted">Comparison unavailable</p>
    {/if}
    {#key key}
      <div class="alone" class:capped={limited}><Sides>
        {#each sides as side}
          {@const ref = side === "Before" ? before : after}
          <ScreenshotSide {library} {side} label={shot.label} ref={ref ?? null} missing={!!ref && missingImages.has(ref)}
            onload={() => ref && loadedImages.add(ref)} onfailure={() => ref && imageMissing(ref)}
            onopen={() => open(side === "Before" ? "before" : "after")} />
        {/each}
      </Sides></div>
    {/key}
    {@render details("after")}
  {/if}
{/snippet}

{#if interactive && shot}
  <!-- A click names its button here, because Safari does not focus a button on a click. -->
  <!-- The shortcut is scoped to focus within this viewer, including the controls of the selected comparison. -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <section class="block" data-evidence="screenshots" bind:this={viewer} aria-label="Screenshots: {block.title}" onkeydown={step}
    onclickcapture={({ target }) => { opener = (target as Element).closest<HTMLElement>("button") ?? undefined; }}>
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
                  <Tabs.Trigger unstyled type="button" value={String(index)}>{labels[index]}{@render statusDot(statusOf(view), isMissing(view))}</Tabs.Trigger>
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
                  {@const turned = library.turned?.(ref)}
                  {#if turned}
                    <StoredImage stored={turned} href={library.image(ref)} cover onerror={() => imageMissing(ref)} />
                  {:else}
                    <img src={library.image(ref)} alt="" loading="lazy" onerror={() => imageMissing(ref)} />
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
  {#if openedAt >= 0}
    <FullSize {pictures} at={openedAt} onstep={stepTo} onclose={closeFullSize} onfailure={imageMissing} />
  {/if}
{/if}

<style>
  .head { justify-content: space-between; overflow-wrap: anywhere; }
  .head span { flex: none; }
  .body { display: grid; gap: 8px; min-width: 0; padding: 10px; overflow-wrap: anywhere; }
  p { margin: 0; }
  .loading { padding: 16px 0; }
  .shown, .alone { min-width: 0; }
  .details { display: flex; flex: 1 1 auto; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 0 8px; min-width: 0; }
  /* An image keeps its shape, so its height is capped through its width. Its margins fill the row, so nothing moves up beside it. */
  .capped { --cap: min(360px, 50vh); }
  .shown.capped :global(:is(.stack, .compare > .frame, .sides > figure)) { width: 100%; max-width: calc(var(--cap) * var(--ratio)); margin-inline: max(0px, (100% - var(--cap) * var(--ratio)) / 2); }
  .alone.capped :global(.frame > :is(img, svg)) { max-height: var(--cap); }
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
  .dot.unavailable { background: transparent; box-shadow: inset 0 0 0 var(--uifn-border-width-default, 1px) var(--dp-muted); }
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
