<script lang="ts">
  import type { Snippet } from "svelte";
  import { render, setRender } from "../../lib/report";
  let { actions, children }: { actions: "light" | "read-only"; children: Snippet } = $props();
  // Fixed for the life of this scope: an Iterbar variant switch mounts a new one.
  // svelte-ignore state_referenced_locally
  setRender({ ...render(), actions });
</script>

{@render children()}
