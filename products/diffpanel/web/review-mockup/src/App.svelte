<script lang="ts">
  import auditRequest from "./fixtures/audit-review.json";
  import roadmapRequest from "./fixtures/roadmap-review.json";
  import { Review, type Scenario } from "./lib/review.svelte";
  import type { ReviewRequest } from "./lib/schema";
  import ReviewScreen from "./components/ReviewScreen.svelte";
  import ContractPanel from "./components/ContractPanel.svelte";
  import ReviewSidebar from "./components/ReviewSidebar.svelte";
  import SettingsSheet from "./components/SettingsSheet.svelte";
  import { settings } from "./lib/settings.svelte";

  const reviews = {
    audit: new Review(auditRequest as unknown as ReviewRequest),
    roadmap: new Review(roadmapRequest as unknown as ReviewRequest),
  };
  type Page = "audit" | "roadmap" | "contract";
  const SCENARIOS: [Scenario, string][] = [["undecided", "Undecided"], ["partial", "Partly decided"], ["stale", "Stale"], ["submitted", "Submitted"]];

  function parse(): { page: Page; state: Scenario } {
    const m = location.hash.match(/^#\/(audit|roadmap|contract)(?:\?state=(undecided|partial|stale|submitted))?/);
    return { page: (m?.[1] as Page) ?? "audit", state: (m?.[2] as Scenario) ?? "undecided" };
  }
  let route = $state(parse());
  let lastReview = $state<"audit" | "roadmap">("audit");
  const active = $derived(route.page === "contract" ? reviews[lastReview] : reviews[route.page]);

  let mainEl: HTMLElement | undefined = $state();
  function apply() {
    const prev = route.page;
    route = parse();
    if (mainEl && prev !== route.page) mainEl.scrollTop = 0;
    if (route.page !== "contract") {
      lastReview = route.page;
      const r = reviews[route.page];
      if (!r.initialised || r.scenario !== route.state) r.setScenario(route.state);
    }
  }
  apply();
  function go(page: Page, state: Scenario = route.state) {
    location.hash = `#/${page}${page === "contract" ? "" : `?state=${state}`}`;
  }
</script>

<svelte:window onhashchange={apply} />

<div class="app">
  <ReviewSidebar {reviews} page={route.page} onopen={(p) => go(p)} />
  <main bind:this={mainEl}>
    {#if route.page !== "contract"}
      <div class="mock" title="Mockup control: jump to a review state. Not part of the product.">
        <span class="xs">Mockup state</span>
        <div class="seg">
          {#each SCENARIOS as [s, label]}
            <button class:on={active.scenario === s} onclick={() => go(route.page, s)}>{label}</button>
          {/each}
        </div>
      </div>
    {/if}
    {#if route.page === "contract"}
      <ContractPanel review={active} />
    {:else}
      {#key route.page}<ReviewScreen review={active} />{/key}
    {/if}
  </main>
</div>
{#if settings.open}<SettingsSheet />{/if}
{#if settings.toast}<div class="toast sm" role="status"><span>{settings.toast}</span><span class="xs faint">Mockup: nothing is opened</span></div>{/if}

<style>
  .app { display: flex; height: 100vh; }
  main { flex: 1; min-width: 0; overflow: auto; position: relative; }
  .mock { position: absolute; top: 10px; right: 16px; z-index: 5; display: inline-flex; align-items: center; gap: 8px; padding: 3px 4px 3px 10px; border: 1px dashed var(--dp-border-strong); border-radius: 9px; color: var(--dp-muted); background: var(--dp-bg); }
  .seg { display: inline-flex; gap: 2px; }
  .seg button { height: 22px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .seg button.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .toast { position: fixed; left: 50%; bottom: 64px; transform: translateX(-50%); z-index: 60; display: grid; gap: 2px; padding: 9px 14px; border-radius: 9px; background: var(--dp-strong); color: #fff; box-shadow: var(--dp-shadow); max-width: min(640px, 90vw); }
  .toast .faint { color: rgb(255 255 255 / .6); }
</style>
