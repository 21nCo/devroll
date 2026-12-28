<!-- Names a side of a comparison. After has the accent colour, wherever it stands. -->
<script lang="ts">
  let { side }: { side: "Before" | "After" } = $props();
</script>

<span class="tag xs" class:after={side === "After"}>{side}</span>

<style>
  .tag { display: inline-flex; align-items: center; justify-self: start; height: 18px; padding: 0 6px; border-radius: 5px; background: var(--dp-card); color: var(--dp-muted); font-weight: 500; white-space: nowrap; box-shadow: var(--dp-shadow-sm); }
  .after { color: var(--dp-accent); }
</style>
