<script lang="ts">
  import { onMount, tick } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { plural } from "../../submit/model";
  import Compare from "./compare/Compare.svelte";
  import { isChanged, linkedPair, type CompareMode, type ScreenshotsEvidence } from "./compare/pair";
  import { rememberMode, rememberedMode, shotDetails, shotKey, type LibraryDiff, type ScreenshotLibrary } from "./library";
  import ScreenshotSide from "./ScreenshotSide.svelte";

  let { block, library }: { block: ScreenshotsEvidence; library: ScreenshotLibrary } = $props();

  // The viewer needs a script to run. An HTML export carries this same viewer and its images (export/screenshots).
  let interactive = $state(false);
  onMount(() => { interactive = true; });

  const sides = ["Before", "After"] as const;
  let selectedId = $state<string>();
  let pickedMode = $state<CompareMode>();
  let marked = $state(false);
  let strip: HTMLElement | undefined = $state();
  const at = $derived(Math.max(0, block.shots.findIndex(({ id }) => id === selectedId)));
  const shot = $derived(block.shots[at]);
  const key = $derived(shot && shotKey(shot));
  const before = $derived(shot?.before);
  const after = $derived(shot?.after);
  const label = $derived(shot?.label ?? "");
  let result = $state.raw<{ key: string; diff: LibraryDiff | null }>();
  const diff = $derived(result?.key === key ? result?.diff : undefined);
  const pair = $derived(diff && before && after
    ? linkedPair(library, label, { ref: before, ...diff.beforeSize }, { ref: after, ...diff.afterSize }, diff)
    : null);
  const compared = new SvelteMap<string, LibraryDiff>();
  const missingImages = new SvelteSet<string>();
  const missing = $derived((!!before && missingImages.has(before)) || (!!after && missingImages.has(after)));

  $effect(() => {
    if (!key || !before || !after) return;
    const current = key;
    const controller = new AbortController();
    void library.diff(before, after, controller.signal).then((nextDiff) => {
      if (controller.signal.aborted) return;
      result = { key: current, diff: nextDiff };
      if (nextDiff) compared.set(current, nextDiff);
    }).catch(() => {
      if (!controller.signal.aborted) result = { key: current, diff: null };
    });
    return () => controller.abort();
  });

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
    const selected = strip?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
</script>

{#if interactive && shot}
  <!-- The shortcut is scoped to focus within this viewer, including the controls of the selected comparison. -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <section class="block" data-evidence="screenshots" aria-label="Screenshots: {block.title}" onkeydown={step}>
    <header class="head">
      <strong class="path sm">{block.title}</strong>
      <span class="xs">{plural(block.shots.length, "view")}</span>
    </header>
    <div class="body">
      {#if block.caption}<p class="muted sm">{block.caption}</p>{/if}
      <p class="xs muted"><strong>{shot.label}</strong> · {shotDetails(shot)}</p>
      {#if pair && !missing}
        <!-- A stored diff can outlive either image. Check both sources even in modes that draw only one. -->
        {#each new Set([before, after]) as ref (ref)}
          {#if ref}<img src={library.image(ref)} alt="" hidden onerror={() => missingImages.add(ref)} />{/if}
        {/each}
        <Compare {pair} threshold={block.threshold} bind:mode={() => pickedMode ?? block.mode ?? rememberedMode(), pickMode} bind:marked />
      {:else if before && after && !missing && diff === undefined}
        <p class="loading xs muted" role="status">Loading comparison…</p>
      {:else}
        {#if before && after && !missing}
          <p class="xs muted">Comparison unavailable</p>
        {/if}
        {#key key}
          <div class="sides">
            {#each sides as side}
              {@const ref = side === "Before" ? before : after}
              <ScreenshotSide {library} {side} label={shot.label} ref={ref ?? null} missing={!!ref && missingImages.has(ref)}
                onfailure={() => ref && missingImages.add(ref)} />
            {/each}
          </div>
        {/key}
      {/if}

      {#if block.shots.length > 1}
        <div class="strip" role="group" aria-label="Viewports and themes" bind:this={strip}>
          {#each block.shots as view (view.id)}
            {@const missing = (view.before && missingImages.has(view.before)) || (view.after && missingImages.has(view.after))}
            {@const thumbnail = [view.after, view.before].find((ref) => ref && !missingImages.has(ref))}
            {@const comparedDiff = compared.get(shotKey(view))}
            {@const status = missing ? "Missing" : !view.before ? "New" : !view.after ? "Removed"
              : comparedDiff && (isChanged(comparedDiff, block.threshold) ? "Changed" : "Same")}
            <button type="button" class="thumb" aria-pressed={shot.id === view.id} onclick={() => (selectedId = view.id)}>
              <span class="preview" aria-hidden="true">
                {#if thumbnail}
                  {#key thumbnail}<img src={library.image(thumbnail)} alt="" loading="lazy" onerror={() => missingImages.add(thumbnail)} />{/key}
                {/if}
              </span>
              <span class="name xs">
                <strong>{view.label}</strong>
                {#if status}<span class="chip" class:warn={missing} class:ok={status === "Same"}>{status}</span>{/if}
              </span>
              <span class="xs muted">{shotDetails(view)}</span>
            </button>
          {/each}
        </div>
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
