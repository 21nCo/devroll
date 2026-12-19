<script lang="ts">
  let { unread }: { unread: boolean } = $props();
</script>

{#if unread}<span class="dot" role="img" aria-label="Unread" title="Unread"></span>{/if}

<style>
  .dot { display: inline-block; width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--dp-accent); }
</style>
