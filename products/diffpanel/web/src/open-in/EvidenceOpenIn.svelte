<script lang="ts">
  import OpenIn from "./OpenIn.svelte";
  import { getHostTools, type FileEvidence } from "./model";

  let { evidence, repository }: { evidence: FileEvidence; repository?: string } = $props();
  const tools = getHostTools();
  const session = $derived(tools?.getSession());
</script>

{#if tools && session}
  <OpenIn {evidence} repository={evidence.repo ?? repository} host={session.host}
    repositories={session.repositories} bridge={tools.getBridge()} onsettings={tools.openSettings} />
{/if}
