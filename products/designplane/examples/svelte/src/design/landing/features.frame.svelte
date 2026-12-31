<script lang="ts">
  import { Variants } from "@iterbar/svelte";
  import Section from "../../lib/Section.svelte";

  const features = [
    { name: "Deploys from the terminal", text: "Push any branch to any environment with one command.", command: "relay deploy" },
    { name: "Preview environments", text: "Give every branch its own URL, removed when you merge.", command: "relay preview" },
    { name: "Rollbacks", text: "Return to the last good build without building it again.", command: "relay rollback" },
    { name: "Logs", text: "Follow build and runtime logs in the shell you deployed from.", command: "relay logs --follow" },
    { name: "Secrets", text: "Set encrypted values per environment and keep them out of git.", command: "relay secrets set" },
    { name: "Teams", text: "Invite people to a project and choose who can promote to production.", command: "relay team invite" },
  ];
</script>

{#snippet grid()}
  <ul class="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
    {#each features as feature (feature.name)}
      <li class="flex flex-col gap-5 rounded-card border border-line bg-surface p-6">
        <div class="flex flex-col gap-2">
          <h3 class="text-lg font-medium tracking-tight">{feature.name}</h3>
          <p class="text-sm text-muted">{feature.text}</p>
        </div>
        <p class="mt-auto font-mono text-xs"><span class="text-accent" aria-hidden="true">$</span> {feature.command}</p>
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet list()}
  <ul class="grid gap-4 md:grid-cols-2">
    {#each features as feature (feature.name)}
      <li class="flex flex-col gap-6 rounded-card border border-line bg-surface p-6 lg:p-8">
        <div class="flex flex-col gap-3">
          <h3 class="text-2xl font-medium tracking-tight lg:text-3xl">{feature.name}</h3>
          <p class="max-w-md text-base text-muted lg:text-lg">{feature.text}</p>
        </div>
        <p class="mt-auto font-mono text-sm"><span class="text-accent" aria-hidden="true">$</span> {feature.command}</p>
      </li>
    {/each}
  </ul>
{/snippet}

<Section id="product" divided>
  <div class="flex flex-col gap-10">
    <div class="flex max-w-2xl flex-col gap-3">
      <h2 class="text-3xl font-medium tracking-tight md:text-4xl">Everything after the commit.</h2>
      <p class="text-base text-muted md:text-lg">Ship, check and undo a release from the same shell.</p>
    </div>
    <div>
      <Variants
        slot="features"
        default="grid"
        variants={{ grid: { snippet: grid }, list: { snippet: list } }}
        descriptions={{ grid: "Three-column card grid", list: "Two-column list with larger text" }}
      />
    </div>
  </div>
</Section>
