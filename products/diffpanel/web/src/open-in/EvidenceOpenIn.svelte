<script lang="ts">
  import OpenIn from "./OpenIn.svelte";
  import { getHostTools } from "./model";

  let { path, line, repository }: { path: string; line: number; repository?: string } = $props();
  const tools = getHostTools();
  const session = $derived(tools?.getSession());
</script>

{#if tools && session}
  <OpenIn {path} {line} {repository} host={session.host}
    repositories={session.repositories} bridge={tools.getBridge()} onsettings={tools.openSettings} />
{/if}
