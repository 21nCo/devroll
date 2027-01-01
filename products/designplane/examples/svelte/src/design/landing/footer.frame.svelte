<script lang="ts">
  const columns = [
    {
      title: "Product",
      links: [
        { label: "Features", href: "#product" },
        { label: "Pricing", href: "#pricing" },
        { label: "Changelog", href: "#changelog" },
      ],
    },
    {
      title: "Developers",
      links: [
        { label: "Docs", href: "#docs" },
        { label: "CLI reference", href: "#cli" },
        { label: "Status", href: "#status" },
      ],
    },
    {
      title: "Company",
      links: [
        { label: "About", href: "#about" },
        { label: "Contact", href: "#contact" },
        { label: "Privacy", href: "#privacy" },
      ],
    },
  ];
</script>

<footer class="border-t border-line bg-ink px-5 py-10 text-fg md:px-10">
  <div class="mx-auto flex w-full max-w-6xl flex-col gap-10">
    <div class="flex flex-col gap-8 md:flex-row md:justify-between">
      <a href="#top" class="flex items-center gap-2 self-start text-lg font-medium tracking-tight">
        <span class="size-2.5 rounded-full bg-accent"></span>
        Relay
      </a>
      <nav aria-label="Footer" class="grid grid-cols-2 gap-x-6 gap-y-8 text-sm sm:grid-cols-3 md:gap-x-16">
        {#each columns as column (column.title)}
          <div class="flex flex-col gap-2">
            <h2 class="font-medium">{column.title}</h2>
            <ul class="flex flex-col text-muted">
              {#each column.links as link (link.href)}
                <li><a href={link.href} class="inline-block py-1 transition hover:text-fg">{link.label}</a></li>
              {/each}
            </ul>
          </div>
        {/each}
      </nav>
    </div>
    <p class="text-xs text-muted">© 2026 Relay. All rights reserved.</p>
  </div>
</footer>
