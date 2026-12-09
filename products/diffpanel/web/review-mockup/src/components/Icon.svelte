<script lang="ts">
  import { ICONS, type IconName } from "../lib/icons";
  let { name, size = 16, label }: { name: IconName; size?: number; label?: string } = $props();
</script>

<svg width={size} height={size} viewBox="0 0 256 256" fill="currentColor" role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : "true"} style="flex:none">
  <path d={ICONS[name]} />
</svg>
