<script lang="ts">
  import Button from "../../lib/Button.svelte";

  const links = [
    { label: "Product", href: "#product" },
    { label: "Pricing", href: "#pricing" },
    { label: "Docs", href: "#docs" },
    { label: "Changelog", href: "#changelog" },
  ];
</script>

<header class="border-b border-line bg-ink px-5 py-4 text-fg md:px-10">
  <div class="mx-auto flex w-full max-w-6xl items-center justify-between gap-6">
    <a href="#top" class="flex items-center gap-2 text-lg font-medium tracking-tight">
      <span class="size-2.5 rounded-full bg-accent"></span>
      Relay
    </a>
    <nav aria-label="Main" class="hidden items-center gap-8 text-sm text-muted md:flex">
      {#each links as link (link.href)}
        <a href={link.href} class="transition hover:text-fg">{link.label}</a>
      {/each}
    </nav>
    <div class="flex items-center gap-4">
      <a href="#sign-in" class="hidden text-sm text-muted transition hover:text-fg sm:block">Sign in</a>
      <Button href="#start">Start free</Button>
    </div>
  </div>
</header>
