<script lang="ts">
  import type { Workspace } from "../state/workspace.svelte";
  import IconButton from "../ui/IconButton.svelte";

  let { ws }: { ws: Workspace } = $props();
</script>

<IconButton label={ws.placeMarks ? "Hide the crop and safe areas (G)" : "Show the crop and safe areas (G)"} icon="marks" pressed={ws.placeMarks} onclick={() => ws.setPlaceMarks(!ws.placeMarks)} />
