<script lang="ts">
  import type { Snippet } from "svelte";

  interface Props {
    id?: string;
    /** Draws a line above the section, to separate it from the one before. */
    divided?: boolean;
    children: Snippet;
  }

  let { id, divided = false, children }: Props = $props();
</script>

<section {id} class="bg-ink px-5 py-14 text-fg md:px-10 md:py-20 {divided ? 'border-t border-line' : ''}">
  <div class="mx-auto w-full max-w-6xl">
    {@render children()}
  </div>
</section>
