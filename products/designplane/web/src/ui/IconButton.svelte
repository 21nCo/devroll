<script lang="ts">
  import Icon from "./Icon.svelte";
  import type { IconName } from "./icons";
  import Tip from "./Tip.svelte";

  let { label, icon, onclick, pressed, disabled = false, spin = false }: {
    /** The accessible name, also shown as the tooltip. */
    label: string;
    icon: IconName;
    onclick?: (event: MouseEvent) => void;
    /** Set for a toggle; left out for a plain action. */
    pressed?: boolean;
    disabled?: boolean;
    spin?: boolean;
  } = $props();
</script>

<Tip tip={label} class="dp-icon-button" aria-label={label} aria-pressed={pressed} {disabled} {onclick}>
  <Icon name={icon} {spin} />
</Tip>
