<script lang="ts">
  import { getContext } from "svelte";
  import type { ScreenshotsEvidence } from "../../evidence/screenshots/compare/pair";
  import { shotDetails } from "../../evidence/screenshots/library";
  import ScreenshotSide from "../../evidence/screenshots/ScreenshotSide.svelte";
  import StoredImage from "../../evidence/screenshots/StoredImage.svelte";
  import { plural } from "../../submit/model";
  import { exportLibrary, PAGE_IMAGES, pairKey, type PageImages } from "./model";

  // The place of a screenshots block in an HTML export. The page's own script (viewer.ts) puts the viewer here; a
  // reader that runs no scripts, such as a mail preview, keeps these images. Rendered once, on the server.
  const { block }: { block: ScreenshotsEvidence } = $props();
  const { screenshots, carriers } = getContext<PageImages>(PAGE_IMAGES);
  const library = exportLibrary(screenshots);

  type Shot = ScreenshotsEvidence["shots"][number];

  function place({ before, after, viewport }: Shot, side: "Before" | "After") {
    const ref = side === "Before" ? before : after;
    const href = ref === null ? undefined : screenshots.images[ref];
    if (ref === null || href === undefined) return { side, ref };
    const from = carriers.get(ref);
    const id = `screenshot-${carriers.size + 1}`;
    if (!from) carriers.set(ref, id);
    const { width, height, orientation } = screenshots.stored?.[ref] ?? { ...viewport, orientation: undefined };
    // A compared pair is drawn as the files store it, as in the viewer, so its pixels line up.
    const compared = before !== null && after !== null && screenshots.diffs[pairKey(before, after)] !== undefined;
    return { side, ref, image: { ...(from ? { from } : { id, ref, href }), stored: { width, height, orientation: compared ? undefined : orientation } } };
  }

  // Worked out here, in the order of the page, and not in the markup: it notes which place carries each image.
  // svelte-ignore state_referenced_locally
  const views = block.shots.map((shot) => ({ shot, places: [place(shot, "Before"), place(shot, "After")] }));
</script>

<div class="screenshots" data-screenshots={JSON.stringify(block)}>
  <p class="xs muted">Screenshots: {block.title} · {plural(block.shots.length, "view")}. Open this file in a web browser to compare them.</p>
  {#if block.caption}<p class="sm muted">{block.caption}</p>{/if}
  {#each views as { shot, places } (shot.id)}
    <p class="xs muted"><strong>{shot.label}</strong> · {shotDetails(shot)}</p>
    <div class="sides">
      {#each places as { side, ref, image } (side)}
        {#snippet shown()}{#if image}<StoredImage {...image} label="{shot.label}, {side.toLowerCase()}" />{/if}{/snippet}
        <ScreenshotSide {library} {side} label={shot.label} {ref} missing={!!ref && !image} image={shown} />
      {/each}
    </div>
  {/each}
</div>

<style>
  .screenshots { display: grid; gap: var(--uifn-space-2, 8px); min-width: 0; }
  .sides { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--uifn-space-2, 8px); }
  p { margin: 0; overflow-wrap: anywhere; }
</style>
