<script lang="ts">
  import type { ScreenshotsEvidence } from "../../evidence/screenshots/compare/pair";
  import { plural } from "../../submit/model";

  // The place of a screenshots block in an HTML export. The page's own script (viewer.ts) puts the viewer here; a
  // reader that runs no scripts, such as a mail preview, keeps this text.
  let { block }: { block: ScreenshotsEvidence } = $props();
</script>

<div class="screenshots" data-screenshots={JSON.stringify(block)}>
  <p class="xs muted">Screenshots: {block.title} · {plural(block.shots.length, "view")}. Open this file in a web browser to compare them.</p>
</div>

<style>
  .screenshots { min-width: 0; }
  p { margin: 0; overflow-wrap: anywhere; }
</style>
