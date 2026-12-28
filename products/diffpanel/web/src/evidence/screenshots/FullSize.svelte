<!-- One picture at full size over the page, in the app's sheet. It opens fitted into the window. A picture larger than that
     has a button for its actual size, which scrolls. The arrow keys and the side buttons step through the other pictures. -->
<script lang="ts" module>
  import type { StoredImage } from "./library";

  export interface FullSizePicture {
    ref: string;
    src: string;
    alt: string;
    label: string;
    /** The size of the image at `src`, where the library knows it. Without it, the size the browser reports. */
    size?: { width: number; height: number };
    /** A compared side stays as stored. An unchecked pair waits for its comparison before drawing. */
    asStored: boolean;
    pending: boolean;
    /** An exported image that needs its turn applied to stored pixels. */
    turned?: StoredImage;
  }
</script>

<script lang="ts">
  import Icon from "../../shell/Icon.svelte";
  import Sheet from "../../shell/Sheet.svelte";
  import StoredPicture from "./StoredImage.svelte";

  let { pictures, at, onstep, onclose, onfailure }: {
    pictures: readonly FullSizePicture[];
    at: number;
    onstep: (at: number) => void;
    onclose: () => void;
    /** The picture on show did not load. */
    onfailure: (ref: string) => void;
  } = $props();

  const picture = $derived(pictures[at]!);
  let measured = $state<{ src: string; width: number; height: number }>();
  const turned = $derived(picture.turned);
  const size = $derived(picture.pending ? undefined : turned && (turned.orientation ?? 1) >= 5
    ? { width: turned.height, height: turned.width }
    : turned ?? picture.size ?? (measured?.src === picture.src ? measured : undefined));

  let sheet: HTMLElement | undefined = $state();
  let close: HTMLButtonElement | undefined = $state();
  let stage: HTMLElement | undefined = $state();
  let room = $state<{ width: number; height: number }>();
  $effect(() => {
    const element = stage;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => (room = { width: element.clientWidth, height: element.clientHeight }));
    observer.observe(element);
    return () => observer.disconnect();
  });
  const larger = $derived(!!size && (!room || size.width > room.width || size.height > room.height));
  /** Kept while stepping, so two pictures can be compared at their actual size. */
  let actual = $state(false);
  const scrolls = $derived(actual && larger);

  $effect(() => {
    // The side buttons go when one picture is left, and the size button when the picture fits. Focus stays in the sheet.
    void pictures.length;
    void larger;
    void scrolls;
    if (sheet && !sheet.contains(document.activeElement)) close?.focus();
  });

  /** An image that was stepped away from still finishes loading. It says nothing about the picture on show now. */
  const onShow = ({ currentTarget }: Event) => (currentTarget as Element).isConnected;

  const step = (by: number) => onstep((at + by + pictures.length) % pictures.length);

  /** The arrow keys step, except in a picture that they scroll. The page behind hears neither them nor Escape. */
  function onkeydown(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") event.stopPropagation();
    const by = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!by) return;
    event.stopPropagation();
    if (pictures.length < 2 || (scrolls && event.target === stage)) return;
    event.preventDefault();
    step(by);
  }
</script>

<Sheet class="full-size-sheet" label="Screenshot: {picture.label}" initial="[data-close]" {onclose} {onkeydown} bind:element={sheet}>
  <div class="row sm head">
    <span class="grow trunc" aria-live="polite">{picture.label}</span>
    {#if pictures.length > 1}<span class="xs faint count">{at + 1} of {pictures.length}</span>{/if}
    {#if size}<span class="xs faint mono">{size.width}×{size.height}</span>{/if}
    {#if larger}<button type="button" class="btn ghost sm" aria-pressed={actual} onclick={() => (actual = !actual)}>Actual size</button>{/if}
    <button type="button" class="btn ghost sm" onclick={onclose} aria-label="Close" data-close bind:this={close}><Icon name="x" size={14} /></button>
  </div>
  <div class="place">
    {#if pictures.length > 1}
      <button type="button" class="btn sm step" onclick={() => step(-1)} aria-label="Previous picture"><Icon name="caretLeft" /></button>
    {/if}
    <!-- A place that scrolls is a tab stop, so the keyboard reaches all of the picture. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="stage" class:scrolls role={scrolls ? "region" : undefined} aria-label={scrolls ? "Picture at its actual size" : undefined}
      tabindex={scrolls ? 0 : undefined} aria-busy={picture.pending ? true : undefined}
      style:--picture-width={turned && `${size!.width}px`} style:--picture-height={turned && `${size!.height}px`} bind:this={stage}>
      {#key picture.src}
        {#if turned}
          <StoredPicture stored={turned} href={picture.src} label={picture.alt}
            onerror={(event) => { if (onShow(event)) onfailure(picture.ref); }} />
        {:else if !picture.pending}
          {#key picture.asStored}
            <img src={picture.src} alt={picture.alt} class:as-stored={picture.asStored}
              style:width={scrolls ? `${size!.width}px` : undefined} onerror={(event) => { if (onShow(event)) onfailure(picture.ref); }}
              onload={(event) => {
                if (picture.asStored || !onShow(event)) return;
                const { naturalWidth: width, naturalHeight: height } = event.currentTarget as HTMLImageElement;
                measured = { src: picture.src, width, height };
              }} />
          {/key}
        {/if}
      {/key}
    </div>
    {#if pictures.length > 1}
      <button type="button" class="btn sm step next" onclick={() => step(1)} aria-label="Next picture"><Icon name="caretRight" /></button>
    {/if}
  </div>
</Sheet>

<style>
  :global(.sheet.full-size-sheet) { inset: 3vh 3vw; grid-template-rows: auto minmax(0, 1fr); gap: 8px; padding: 10px 12px 12px; }
  .head { color: var(--dp-strong); }
  .head > :not(.grow) { flex: none; }
  .btn[aria-pressed="true"] { background: var(--dp-hover); color: var(--dp-strong); }
  .place { position: relative; min-width: 0; min-height: 0; }
  .stage { position: absolute; inset: 0; display: flex; border-radius: var(--dp-radius); background: var(--dp-sunken); overflow: hidden; }
  .stage.scrolls { overflow: auto; }
  .stage:focus-visible { outline-offset: -2px; }
  img { width: 100%; height: 100%; object-fit: scale-down; }
  img.as-stored { image-orientation: none; }
  .stage > :global(svg) { flex: none; width: var(--picture-width); height: var(--picture-height); max-width: 100%; max-height: 100%; margin: auto; }
  .stage.scrolls > :global(svg) { max-width: none; max-height: none; }
  /* Auto margins centre a side that fits and leave all of a longer one in reach. */
  .scrolls img { flex: none; height: auto; margin: auto; }
  .step { position: absolute; z-index: 1; top: 50%; left: 10px; transform: translateY(-50%); }
  .step.next { right: 10px; left: auto; }
</style>
