<script lang="ts">
  let { keys }: { keys: readonly string[] } = $props();
</script>

<span class="inline-flex items-center gap-1">
  {#each keys as key (key)}
    <kbd class="dp-kbd">{key}</kbd>
  {/each}
</span>
