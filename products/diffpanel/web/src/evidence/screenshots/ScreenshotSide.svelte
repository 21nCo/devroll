<script lang="ts">
  import { imageHref } from "./library";

  let { side, label, ref, onfailure }: {
    side: "Before" | "After";
    label: string;
    ref: string | null;
    onfailure: () => void;
  } = $props();
  let loaded = $state(false);
  let missing = $state(false);
</script>

<figure>
  <figcaption class="xs muted">{side}</figcaption>
  <div class="frame" class:missing>
    {#if ref && !missing}
      <img src={imageHref(ref)} alt="{label}, {side.toLowerCase()}" class:loaded onload={() => (loaded = true)}
        onerror={() => { missing = true; onfailure(); }} />
    {:else if ref}
      <strong class="sm">The {side.toLowerCase()} image is missing from the library</strong>
      <code class="xs">{ref}</code>
      <span class="xs muted">Add the image with <code>diffpanel assets add &lt;file&gt;</code>, then reload the review.</span>
    {:else}
      <strong class="sm">{side === "Before" ? "New screen" : "Screen removed"}</strong>
      <span class="xs muted">{side === "Before" ? "This screen didn't exist before the change." : "This screen is gone after the change."}</span>
    {/if}
  </div>
</figure>

<style>
  figure { display: grid; grid-template-rows: auto 1fr; gap: 4px; min-width: 0; margin: 0; }
  .frame { display: grid; align-content: center; justify-items: center; gap: 6px; min-height: 110px; padding: 12px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-sunken); text-align: center; overflow: hidden; overflow-wrap: anywhere; }
  .frame:has(img) { padding: 0; }
  .frame.missing { background: var(--dp-warn-soft); color: var(--dp-warn-text); }
  img { display: block; width: 100%; max-height: 420px; object-fit: contain; visibility: hidden; }
  img.loaded { visibility: visible; }
</style>
