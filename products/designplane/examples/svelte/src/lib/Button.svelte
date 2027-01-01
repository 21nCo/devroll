<script lang="ts">
  import type { Snippet } from "svelte";

  interface Props {
    href: string;
    /** `primary` is the filled accent button; `secondary` is outlined. */
    variant?: "primary" | "secondary";
    children: Snippet;
  }

  let { href, variant = "primary", children }: Props = $props();

  const tone = $derived(
    variant === "primary"
      ? "bg-accent text-ink hover:opacity-90"
      : "border border-line text-fg hover:bg-surface",
  );
</script>

<a
  {href}
  class="inline-flex items-center justify-center rounded-control px-5 py-3 text-sm font-medium transition {tone}"
>
  {@render children()}
</a>
