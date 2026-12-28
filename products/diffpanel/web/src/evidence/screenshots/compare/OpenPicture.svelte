<!-- Lies over a picture and opens it at full size. The frame around both is positioned. -->
<script lang="ts">
  let { alt, onopen, disabled = false }: {
    alt: string;
    onopen: () => void;
    /** While the picture loads: until then its file can still turn out to be missing. */
    disabled?: boolean;
  } = $props();
</script>

<button type="button" aria-label="Open {alt}, at full size" {disabled} onclick={onopen}></button>

<style>
  button { position: absolute; inset: 0; width: 100%; height: 100%; padding: 0; border: 0; border-radius: inherit; background: transparent; cursor: zoom-in; }
  button:disabled { cursor: default; }
  button:focus-visible { outline-offset: -2px; }
</style>
