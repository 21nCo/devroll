<!-- One picture at full size over the page, in the same kind of sheet as the submit and export sheets. The arrow keys and
     the side buttons step through the other pictures of the block. -->
<script lang="ts" module>
  export interface FullSizePicture {
    ref: string;
    src: string;
    alt: string;
    label: string;
    /** The size the library recorded. Without it, the size the browser reports. */
    size?: { width: number; height: number };
  }
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "../../shell/Icon.svelte";
  import { portal } from "../../submit/portal";

  let { pictures, at, onstep, onclose, onfailure }: {
    pictures: readonly FullSizePicture[];
    at: number;
    onstep: (at: number) => void;
    onclose: () => void;
    /** The picture on show did not load. */
    onfailure: () => void;
  } = $props();

  const picture = $derived(pictures[at]!);
  let measured = $state<{ src: string; width: number; height: number }>();
  const size = $derived(picture.size ?? (measured?.src === picture.src ? measured : undefined));

  let sheet: HTMLElement | undefined = $state();
  let close: HTMLButtonElement | undefined = $state();
  onMount(() => close?.focus());
  $effect(() => {
    // The side buttons go when one picture is left. Focus stays in the sheet.
    void pictures.length;
    if (sheet && !sheet.contains(document.activeElement)) close?.focus();
  });

  const step = (by: number) => onstep((at + by + pictures.length) % pictures.length);

  /** Escape closes the sheet, the arrow keys step, and Tab stays inside it. */
  function onkeydown(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") onclose();
    else if (event.key === "ArrowRight" && pictures.length > 1) step(1);
    else if (event.key === "ArrowLeft" && pictures.length > 1) step(-1);
    else if (event.key === "Tab" && sheet) {
      const buttons = [...sheet.querySelectorAll("button")];
      const next = buttons.indexOf(document.activeElement as HTMLButtonElement) + (event.shiftKey ? -1 : 1);
      buttons[(next + buttons.length) % buttons.length]!.focus();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }
</script>

<!-- At the end of the page: the viewer is a size container, which would hold a fixed sheet. The page behind it is inert. -->
<div class="layer" use:portal>
<div class="scrim" role="presentation" onclick={onclose}></div>
<div class="sheet" role="dialog" aria-modal="true" aria-label="Screenshot: {picture.label}" tabindex="-1" bind:this={sheet} {onkeydown}>
  <div class="row sm">
    <span class="grow trunc" aria-live="polite">{picture.label}</span>
    {#if pictures.length > 1}<span class="xs faint">{at + 1} of {pictures.length}</span>{/if}
    {#if size}<span class="xs faint mono">{size.width}×{size.height}</span>{/if}
    <button type="button" class="btn ghost sm" onclick={onclose} aria-label="Close" bind:this={close}><Icon name="x" size={14} /></button>
  </div>
  <div class="stage">
    {#if pictures.length > 1}
      <button type="button" class="btn sm step" onclick={() => step(-1)} aria-label="Previous picture"><Icon name="caretLeft" /></button>
    {/if}
    {#key picture.src}
      <img src={picture.src} alt={picture.alt} onerror={onfailure}
        onload={({ currentTarget }) => {
          const { naturalWidth: width, naturalHeight: height } = currentTarget as HTMLImageElement;
          measured = { src: picture.src, width, height };
        }} />
    {/key}
    {#if pictures.length > 1}
      <button type="button" class="btn sm step next" onclick={() => step(1)} aria-label="Next picture"><Icon name="caretRight" /></button>
    {/if}
  </div>
</div>
</div>

<style>
  .scrim { position: fixed; inset: 0; z-index: 40; background: var(--dp-scrim); }
  .sheet { position: fixed; z-index: 41; inset: 3vh 3vw; display: grid; grid-template-rows: auto minmax(0, 1fr); gap: 8px; padding: 10px 12px 12px; border-radius: 12px; background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow); }
  .sheet:focus { outline: none; }
  .stage { position: relative; min-width: 0; min-height: 0; border-radius: var(--dp-radius); background: var(--dp-sunken); }
  img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: scale-down; }
  .step { position: absolute; z-index: 1; top: 50%; left: 10px; transform: translateY(-50%); }
  .step.next { right: 10px; left: auto; }
</style>
