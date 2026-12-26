<script lang="ts">
  import { onMount, tick } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { plural } from "../../submit/model";
  import Compare from "./compare/Compare.svelte";
  import { isChanged, type CompareMode, type ScreenshotPair, type ScreenshotsEvidence } from "./compare/pair";
  import { imageHref, loadPair, rememberMode, rememberedMode, shotDetails, type Shot } from "./library";
  import ScreenshotSide from "./ScreenshotSide.svelte";

  let { block }: { block: ScreenshotsEvidence } = $props();

  // The screenshot viewer uses the local daemon. The standalone HTML export has its own rendering path.
  let interactive = $state(false);
  onMount(() => { interactive = true; });

  let at = $state(0);
  let pickedMode = $state<CompareMode>();
  let marked = $state(false);
  let strip: HTMLElement | undefined = $state();
  const shot = $derived(block.shots[at] ?? block.shots[0]);
  let result = $state.raw<{ shot: Shot; pair: ScreenshotPair | null }>();
  const pair = $derived(result?.shot === shot ? result?.pair : undefined);
  const compared = new SvelteMap<string, "Changed" | "Same">();
  const missingImages = new SvelteSet<string>();

  $effect(() => {
    if (!shot?.before || !shot.after) return;
    const current = shot;
    const threshold = block.threshold;
    const controller = new AbortController();
    void loadPair(current, controller.signal).then((nextPair) => {
      if (controller.signal.aborted) return;
      result = { shot: current, pair: nextPair };
      if (nextPair) compared.set(current.id, isChanged(nextPair.diff, threshold) ? "Changed" : "Same");
    }).catch(() => {
      if (!controller.signal.aborted) result = { shot: current, pair: null };
    });
    return () => controller.abort();
  });

  function pickMode(next: CompareMode | undefined) {
    if (!next) return;
    pickedMode = next;
    rememberMode(next);
  }

  async function step(event: KeyboardEvent) {
    if (block.shots.length < 2 || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey
      || (event.key !== "[" && event.key !== "]")) return;
    event.preventDefault();
    at = (at + (event.key === "]" ? 1 : -1) + block.shots.length) % block.shots.length;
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
      {#if pair}
        <Compare {pair} threshold={block.threshold} bind:mode={() => pickedMode ?? block.mode ?? rememberedMode(), pickMode} bind:marked />
      {:else if shot.before && shot.after && pair === undefined}
        <p class="loading xs muted" role="status">Loading comparison…</p>
      {:else}
        {#if shot.before && shot.after && !missingImages.has(shot.before) && !missingImages.has(shot.after)}
          <p class="xs muted">Comparison unavailable</p>
        {/if}
        {#key shot}
          <div class="sides">
            <ScreenshotSide side="Before" label={shot.label} ref={shot.before} onfailure={() => shot.before && missingImages.add(shot.before)} />
            <ScreenshotSide side="After" label={shot.label} ref={shot.after} onfailure={() => shot.after && missingImages.add(shot.after)} />
          </div>
        {/key}
      {/if}

      {#if block.shots.length > 1}
        <div class="strip" role="group" aria-label="Viewports and themes" bind:this={strip}>
          {#each block.shots as view, index (view.id)}
            {@const missing = (view.before && missingImages.has(view.before)) || (view.after && missingImages.has(view.after))}
            {@const thumbnail = [view.after, view.before].find((ref) => ref && !missingImages.has(ref))}
            {@const status = missing ? "Missing" : !view.before ? "New" : !view.after ? "Removed" : compared.get(view.id)}
            <button type="button" class="thumb" aria-pressed={shot.id === view.id} onclick={() => (at = index)}>
              <span class="preview" aria-hidden="true">
                {#if thumbnail}
                  {#key thumbnail}<img src={imageHref(thumbnail)} alt="" loading="lazy" onerror={() => missingImages.add(thumbnail)} />{/key}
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
