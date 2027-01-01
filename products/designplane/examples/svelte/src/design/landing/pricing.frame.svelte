<script lang="ts">
  import { Variants } from "@iterbar/svelte";
  import Button from "../../lib/Button.svelte";
  import Section from "../../lib/Section.svelte";

  const plans = [
    { name: "Solo", price: "$0", period: "forever", deploys: "100 deploys a month", seats: "1 seat", logs: "1 day of logs" },
    { name: "Team", price: "$24", period: "per seat, monthly", deploys: "Unlimited deploys", seats: "Up to 20 seats", logs: "30 days of logs" },
    { name: "Scale", price: "$79", period: "per seat, monthly", deploys: "Unlimited deploys", seats: "Unlimited seats", logs: "1 year of logs" },
  ];
</script>

<!-- One slot, two layouts of the same plans. The canvas shows each variant as a tile of its own. -->
{#snippet cards()}
  <ul class="grid gap-4 md:grid-cols-3">
    {#each plans as plan (plan.name)}
      <li class="flex flex-col gap-5 rounded-card border border-line bg-surface p-6">
        <div class="flex flex-col gap-1">
          <h3 class="text-sm font-medium text-muted">{plan.name}</h3>
          <p class="text-4xl font-medium tracking-tight">{plan.price}</p>
          <p class="text-sm text-subtle">{plan.period}</p>
        </div>
        <ul class="flex flex-col gap-2 text-sm text-muted">
          <li>{plan.deploys}</li>
          <li>{plan.seats}</li>
          <li>{plan.logs}</li>
        </ul>
        <div class="mt-auto flex flex-col">
          <Button href="#start" variant={plan.name === "Team" ? "primary" : "secondary"}>Choose {plan.name}</Button>
        </div>
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet table()}
  <div class="overflow-x-auto rounded-card border border-line">
    <table class="w-full min-w-xl text-left text-sm">
      <thead class="bg-surface text-muted">
        <tr>
          <th scope="col" class="px-5 py-4 font-medium">Plan</th>
          <th scope="col" class="px-5 py-4 font-medium">Price</th>
          <th scope="col" class="px-5 py-4 font-medium">Deploys</th>
          <th scope="col" class="px-5 py-4 font-medium">Seats</th>
          <th scope="col" class="px-5 py-4 font-medium">Logs</th>
        </tr>
      </thead>
      <tbody>
        {#each plans as plan (plan.name)}
          <tr class="border-t border-line">
            <th scope="row" class="px-5 py-4 font-medium text-fg">{plan.name}</th>
            <td class="px-5 py-4 text-fg">{plan.price} <span class="text-subtle">{plan.period}</span></td>
            <td class="px-5 py-4 text-muted">{plan.deploys}</td>
            <td class="px-5 py-4 text-muted">{plan.seats}</td>
            <td class="px-5 py-4 text-muted">{plan.logs}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{/snippet}

<Section id="pricing" divided>
  <div class="flex flex-col gap-10">
    <div class="flex max-w-2xl flex-col gap-3">
      <h2 class="text-3xl font-medium tracking-tight md:text-4xl">Pay for seats, not for deploys.</h2>
      <p class="text-base text-muted md:text-lg">Every plan has preview environments and rollbacks.</p>
    </div>
    <div>
      <Variants
        slot="pricing"
        default="cards"
        variants={{ cards: { snippet: cards }, table: { snippet: table } }}
        descriptions={{ cards: "Three plan cards, Team highlighted", table: "One comparison table" }}
      />
    </div>
  </div>
</Section>
