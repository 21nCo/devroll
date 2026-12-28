<!-- Lies over a picture and opens it at full size. The frame around both is positioned. -->
<script lang="ts">
  let { alt, onopen }: { alt: string; onopen: () => void } = $props();
</script>

<button type="button" aria-label="Open {alt}, at full size" onclick={onopen}></button>

<style>
  button { position: absolute; inset: 0; width: 100%; height: 100%; padding: 0; border: 0; border-radius: inherit; background: transparent; cursor: zoom-in; }
  button:focus-visible { outline-offset: -2px; }
</style>
