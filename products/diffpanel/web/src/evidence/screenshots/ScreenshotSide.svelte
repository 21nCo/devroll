<script lang="ts">
  import type { Snippet } from "svelte";
  import OpenPicture from "./compare/OpenPicture.svelte";
  import SideTag from "./compare/SideTag.svelte";
  import type { ScreenshotLibrary } from "./library";
  import StoredImage from "./StoredImage.svelte";

  let { library, side, label, ref, missing, onload, onfailure, onopen, image }: {
    library: ScreenshotLibrary;
    side: "Before" | "After";
    label: string;
    ref: string | null;
    missing: boolean;
    onload?: () => void;
    onfailure?: () => void;
    /** Opens the image at full size. */
    onopen?: () => void;
    /** Takes the place of the image, in a page without scripts. */
    image?: Snippet;
  } = $props();
  const turned = $derived(ref ? library.turned?.(ref) : undefined);
  const problem = $derived(ref ? library.problem?.(ref) : undefined);
  let loaded = $state(false);

  function imageLoaded() {
    loaded = true;
    onload?.();
  }
</script>

<figure>
  {#if image}
    <figcaption class="xs muted">{side}</figcaption>
  {:else}
    <figcaption><SideTag {side} /></figcaption>
  {/if}
  <div class="frame" class:missing>
    {#if ref && !missing && image}
      {@render image()}
    {:else if ref && !missing && turned}
      <StoredImage stored={turned} href={library.image(ref)} label="{label}, {side.toLowerCase()}" hidden={!loaded}
        onload={imageLoaded} onerror={onfailure} />
    {:else if ref && !missing}
      <img src={library.image(ref)} alt="{label}, {side.toLowerCase()}" class:loaded onload={imageLoaded}
        onerror={onfailure} />
    {:else if ref && problem}
      <strong class="sm">The {side.toLowerCase()} image could not be {problem === "unreadable" ? "read" : "converted"}</strong>
      <code class="xs">{ref}</code>
      <span class="xs muted">{problem === "unreadable"
        ? `The library holds it, but its file may not be opened. Allow reading it, then ${library.retry}.`
        : "The library holds it, but its image data is damaged."}</span>
    {:else if ref}
      <strong class="sm">The {side.toLowerCase()} image is missing from the library</strong>
      <code class="xs">{ref}</code>
      <span class="xs muted">Add the image with <code>diffpanel assets add &lt;file&gt;</code>, then {library.retry}.</span>
    {:else}
      <strong class="sm">{side === "Before" ? "New screen" : "Screen removed"}</strong>
      <span class="xs muted">{side === "Before" ? "This screen didn't exist before the change." : "This screen is gone after the change."}</span>
    {/if}
    {#if ref && !missing && !image && onopen}
      <OpenPicture alt="{label}, {side.toLowerCase()}" {onopen} disabled={!loaded} />
    {/if}
  </div>
</figure>

<style>
  figure { display: grid; grid-template-rows: auto 1fr; gap: 4px; min-width: 0; margin: 0; }
  .frame { position: relative; display: grid; align-content: center; justify-items: center; gap: 6px; min-height: 110px; padding: 12px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-sunken); text-align: center; overflow: hidden; overflow-wrap: anywhere; }
  .frame:has(:global(img, svg)) { padding: 0; }
  .frame.missing { background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  /* Drawn without the turn an EXIF orientation asks for, as in the comparison and at full size. */
  img { display: block; width: 100%; max-height: 420px; object-fit: contain; image-orientation: none; visibility: hidden; }
  img.loaded { visibility: visible; }
</style>
