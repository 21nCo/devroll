<script lang="ts">
  import { ICONS, type IconName } from "./icons";
  let { name, size = 16, label }: { name: IconName; size?: number; label?: string } = $props();
</script>

<svg class="icon" width={size} height={size} viewBox="0 0 256 256" fill="currentColor" role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : "true"}>
  <path d={ICONS[name]} />
</svg>
