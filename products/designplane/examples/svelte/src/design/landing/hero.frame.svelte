<script lang="ts">
  import Button from "../../lib/Button.svelte";
  import Section from "../../lib/Section.svelte";

  const commands = [
    "relay login",
    "relay link --project storefront",
    "relay deploy --env staging",
    "relay logs --follow",
    "relay promote staging production",
  ];
</script>

<Section>
  <div class="grid items-center gap-10 lg:grid-cols-2 lg:gap-16">
    <div class="flex flex-col gap-6">
      <p class="font-mono text-sm text-accent">Relay 2.0 is out</p>
      <h1 class="text-4xl font-medium tracking-tight md:text-5xl xl:text-6xl">Ship from your terminal, not a dashboard.</h1>
      <p class="max-w-xl text-base text-muted md:text-lg">
        Relay turns a deploy into five commands. Link a project, push to staging, watch the logs and promote the
        build you tested, all without leaving the shell.
      </p>
      <div class="flex flex-col gap-3 sm:flex-row">
        <Button href="#start">Start free</Button>
        <Button href="#docs" variant="secondary">Read the docs</Button>
      </div>
    </div>

    <div class="overflow-hidden rounded-card border border-line bg-surface">
      <div class="flex items-center gap-2 border-b border-line px-4 py-3">
        <span class="size-2.5 rounded-full bg-line"></span>
        <span class="size-2.5 rounded-full bg-line"></span>
        <span class="size-2.5 rounded-full bg-line"></span>
        <span class="ml-2 font-mono text-xs text-subtle">storefront</span>
      </div>
      <ol class="flex flex-col gap-2 overflow-x-auto px-4 py-5 font-mono text-xs md:text-sm">
        {#each commands as command (command)}
          <li class="flex gap-3 whitespace-nowrap">
            <span class="text-accent" aria-hidden="true">$</span>
            <span class="text-fg">{command}</span>
          </li>
        {/each}
      </ol>
    </div>
  </div>
</Section>
