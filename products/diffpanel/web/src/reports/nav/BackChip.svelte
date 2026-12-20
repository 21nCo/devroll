<script lang="ts">
  import Icon from "../../shell/Icon.svelte";
  let { title, onback }: { title: string; onback: () => void } = $props();
</script>

<button type="button" class="chip back" onclick={onback}>
  <Icon name="arrowRight" size={11} /> Back to {title}
</button>

<style>
  .back { background: var(--dp-accent-soft); color: var(--dp-accent); white-space: normal; text-align: left; overflow-wrap: anywhere; }
  .back :global(svg) { flex: none; transform: rotate(180deg); }
</style>
