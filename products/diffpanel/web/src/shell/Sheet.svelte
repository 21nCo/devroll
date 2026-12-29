<!-- The modal sheet of the app: a scrim, a dialog over it, focus inside while it is open, and Escape or the scrim to close it.
     What opened a sheet takes the focus back. A sheet gives its own size, place and gap to its class. -->
<script lang="ts">
  import { onMount, type Snippet } from "svelte";
  import { portal } from "../submit/portal";

  let { class: name, label, labelledby, initial, onclose, onkeydown, element = $bindable(), children }: {
    class: string;
    label?: string;
    /** The id of the heading that names the sheet, in place of `label`. */
    labelledby?: string;
    /** Selects what gets the focus first. Without it, the sheet itself, so a long one is read from its top. */
    initial?: string;
    onclose: () => void;
    /** Runs before the sheet's own keys, for the keys of the content. */
    onkeydown?: (event: KeyboardEvent) => void;
    element?: HTMLElement;
    children: Snippet;
  } = $props();

  onMount(() => ((initial && element?.querySelector<HTMLElement>(initial)) || element)?.focus());

  /** Escape closes the sheet; Tab stays inside it while it is open. */
  function keys(event: KeyboardEvent) {
    onkeydown?.(event);
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onclose();
      return;
    }
    if (event.key !== "Tab" || !element) return;
    const focusable = [...element.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], [tabindex="0"]')];
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && (document.activeElement === first || document.activeElement === element)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
</script>

<!-- Moved to the end of the page: a pinned bar or a size container it is declared in would hold a fixed sheet. The page behind it is inert. -->
<div class="layer" use:portal>
<div class="scrim" role="presentation" onclick={onclose}></div>
<div class="sheet {name}" role="dialog" aria-modal="true" aria-label={label} aria-labelledby={labelledby} tabindex="-1" bind:this={element} onkeydown={keys}>
  {@render children()}
</div>
</div>

<style>
  .scrim { position: fixed; inset: 0; z-index: 40; background: var(--dp-scrim); }
  .sheet { position: fixed; z-index: 41; display: grid; border-radius: 12px; background: var(--dp-card); box-shadow: var(--dp-shadow); }
  .sheet:focus { outline: none; }
</style>
