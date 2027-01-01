<script lang="ts">
  // The d-frame mark from 21nCo/21n, shared by the top bar, empty canvas and favicon.
  let { size = 20 }: { size?: number } = $props();
</script>

<img class="shrink-0" src="/assets/designplane.svg" width={size} height={size} alt="" />
