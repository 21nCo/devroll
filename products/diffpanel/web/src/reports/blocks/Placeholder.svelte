<script lang="ts">
  import { getRenderContext, placeholderLabel, type PlaceholderBlock } from "../model";

  let { block, from }: { block: PlaceholderBlock; from: string } = $props();
  const context = getRenderContext();
</script>

<div class="placeholder xs muted" data-placeholder={block.type}>
  <span class="name">{placeholderLabel(block, context.items)}</span>
  <span class="faint">Not shown in this version yet.</span>
</div>

<style>
  .placeholder { display: flex; flex-wrap: wrap; gap: 4px 8px; padding: 10px 12px; border: 1px dashed var(--dp-border-strong); border-radius: 10px; background: var(--dp-surface); overflow-wrap: anywhere; }
  .name { color: var(--dp-fg); }
</style>
