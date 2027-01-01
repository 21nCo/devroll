<script lang="ts">
  import { ICONS, type IconName } from "./icons";

  let { name, size = 16, label, spin = false }: { name: IconName; size?: number; label?: string; spin?: boolean } = $props();
</script>

<svg
  class={["shrink-0", spin && "dp-spin"]}
  width={size}
  height={size}
  viewBox="0 0 256 256"
  fill="currentColor"
  role={label ? "img" : undefined}
  aria-label={label}
  aria-hidden={label ? undefined : "true"}
>
  <path d={ICONS[name]} />
</svg>
