<script lang="ts">
  import auditRequest from "./fixtures/audit-review.json";
  import roadmapRequest from "./fixtures/roadmap-review.json";
  import { Review, type Scenario } from "./lib/review.svelte";
  import type { ReviewRequest } from "./lib/schema";
  import ReviewScreen from "./components/ReviewScreen.svelte";
  import ContractPanel from "./components/ContractPanel.svelte";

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
  let lastReview = $state<"audit" | "roadmap">(route.page === "roadmap" ? "roadmap" : "audit");
  const active = $derived(route.page === "contract" ? reviews[lastReview] : reviews[route.page]);

  function apply() {
    route = parse();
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
  <nav class="topbar">
    <a class="brand" href="#/audit?state=undecided" aria-label="Diffpanel">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M3.5 5.5L10.4 3V21L3.5 18.5V5.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
        <path d="M20.5 5.5L13.6 3V21L20.5 18.5V5.5Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" />
        <path d="M5.5 12H8.5M7 10.5V13.5M15.5 12H18.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      </svg>
      <span>Diffpanel</span>
      <span class="local xs">local</span>
    </a>
    <div class="tabs">
      <button class:on={route.page === "audit"} onclick={() => go("audit")}>Audit fixes <span class="n">15</span></button>
      <button class:on={route.page === "roadmap"} onclick={() => go("roadmap")}>Roadmap <span class="n">81 issues</span></button>
      <button class:on={route.page === "contract"} onclick={() => go("contract")}>Agent contract</button>
    </div>
    <span class="grow"></span>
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
  </nav>
  <main>
    {#if route.page === "contract"}
      <div class="scroll"><ContractPanel review={active} /></div>
    {:else}
      {#key route.page}<ReviewScreen review={active} />{/key}
    {/if}
  </main>
</div>

<style>
  .app { display: flex; flex-direction: column; height: 100vh; }
  .topbar { display: flex; align-items: center; gap: 18px; height: 46px; padding: 0 14px; border-bottom: 1px solid var(--dp-border); background: var(--dp-surface); flex: none; }
  .brand { display: inline-flex; align-items: center; gap: 7px; color: var(--dp-strong); font-weight: 500; }
  .brand:hover { text-decoration: none; }
  .local { padding: 1px 6px; border-radius: 999px; background: var(--dp-sunken); color: var(--dp-muted); font-weight: 400; }
  .tabs { display: flex; gap: 2px; }
  .tabs button { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px; border: 0; border-radius: 7px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-sm); cursor: pointer; }
  .tabs button:hover { color: var(--dp-strong); background: var(--dp-hover); }
  .tabs button.on { color: var(--dp-strong); background: var(--dp-card); box-shadow: var(--dp-shadow-sm); }
  .n { font-size: 11px; color: var(--dp-faint); }
  .mock { display: inline-flex; align-items: center; gap: 8px; padding: 3px 4px 3px 10px; border: 1px dashed var(--dp-border-strong); border-radius: 9px; color: var(--dp-muted); }
  .seg { display: inline-flex; gap: 2px; }
  .seg button { height: 24px; padding: 0 9px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .seg button.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  main { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  .scroll { overflow: auto; flex: 1; }
</style>
