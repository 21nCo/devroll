<!-- Two pictures next to each other, or under each other where this place, not the window, is narrow. -->
<script lang="ts">
  import type { Snippet } from "svelte";

  let { children }: { children: Snippet } = $props();
</script>

<div class="place">
  <div class="sides">{@render children()}</div>
</div>

<style>
  .place { container-type: inline-size; min-width: 0; }
  .sides { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  @container (max-width: 560px) { .sides { grid-template-columns: minmax(0, 1fr); } }
</style>
