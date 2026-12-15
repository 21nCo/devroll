<script lang="ts">
  import auditRequest from "./fixtures/audit-review.json";
  import roadmapRequest from "./fixtures/roadmap-review.json";
  import mondayRequest from "./fixtures/monday-review.json";
  import { Review, type Scenario } from "./lib/review.svelte";
  import type { ReviewRequest } from "./lib/schema";
  import ReviewScreen from "./components/ReviewScreen.svelte";
  import ContractPanel from "./components/ContractPanel.svelte";
  import ReviewSidebar from "./components/ReviewSidebar.svelte";
  import SettingsSheet from "./components/SettingsSheet.svelte";
  import { settings } from "./lib/settings.svelte";
  import { host, type HostScenario } from "./lib/host.svelte";

  const reviews = {
    monday: new Review(mondayRequest as unknown as ReviewRequest),
    audit: new Review(auditRequest as unknown as ReviewRequest),
    roadmap: new Review(roadmapRequest as unknown as ReviewRequest),
  };
  type Key = keyof typeof reviews;
  type Page = Key | "contract";
  const SCENARIOS: [Scenario, string][] = [["undecided", "Undecided"], ["partial", "Partly decided"], ["stale", "Stale"], ["submitted", "Submitted"]];

  const HOSTS: [HostScenario, string, string][] = [
    ["cli", "CLI", "Diffpanel's CLI (diffpanel serve) found VS Code, Cursor and Zed"],
    ["extension", "Extension", "The page runs inside the VS Code extension"],
    ["none", "None found", "The host found no editors"],
  ];

  function parse(): { page: Page; state: Scenario; host: HostScenario } {
    const m = location.hash.match(/^#\/(monday|audit|roadmap|contract)(?:\?state=(undecided|partial|stale|submitted))?/);
    const h = location.hash.match(/[?&]host=(cli|extension|none)\b/);
    return { page: (m?.[1] as Page) ?? "audit", state: (m?.[2] as Scenario) ?? "undecided", host: (h?.[1] as HostScenario) ?? "cli" };
  }
  let route = $state(parse());
  let lastReview = $state<Key>("audit");
  const active = $derived(route.page === "contract" ? reviews[lastReview] : reviews[route.page]);

  let mainEl: HTMLElement | undefined = $state();
  function apply() {
    const prev = route.page;
    route = parse();
    host.scenario = route.host;
    if (mainEl && prev !== route.page) mainEl.scrollTop = 0;
    if (route.page !== "contract") {
      lastReview = route.page;
      const r = reviews[route.page];
      if (!r.initialised || r.scenario !== route.state) r.setScenario(route.state);
    }
  }
  apply();
  function go(page: Page, state: Scenario = route.state, h: HostScenario = route.host) {
    const q = [page === "contract" ? "" : `state=${state}`, h === "cli" ? "" : `host=${h}`].filter(Boolean).join("&");
    location.hash = `#/${page}${q ? `?${q}` : ""}`;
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
        <span class="xs sep">Host</span>
        <div class="seg">
          {#each HOSTS as [h, label, hint]}
            <button class:on={host.scenario === h} title={hint} onclick={() => go(route.page, route.state, h)}>{label}</button>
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
{#if settings.toast}
  <div class="toast sm" role="status">
    <span>{settings.toast.text}</span>
    {#if settings.toast.detail}<span class="xs mono detail">{settings.toast.detail}</span>{/if}
    <span class="xs faint">Mockup: nothing is opened</span>
  </div>
{/if}

<style>
  .app { display: flex; height: 100vh; }
  main { flex: 1; min-width: 0; overflow: auto; position: relative; }
  .mock { position: absolute; top: 10px; right: 16px; z-index: 5; display: inline-flex; align-items: center; gap: 8px; padding: 3px 4px 3px 10px; border: 1px dashed var(--dp-border-strong); border-radius: 9px; color: var(--dp-muted); background: var(--dp-bg); }
  .seg { display: inline-flex; gap: 2px; }
  .seg button { height: 22px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .seg button.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .toast { position: fixed; left: 50%; bottom: 64px; transform: translateX(-50%); z-index: 60; display: grid; gap: 2px; padding: 9px 14px; border-radius: 9px; background: var(--dp-strong); color: #fff; box-shadow: var(--dp-shadow); max-width: min(640px, 90vw); }
  .toast .faint { color: rgb(255 255 255 / .6); }
  .toast .detail { color: rgb(255 255 255 / .85); word-break: break-all; }
  .sep { padding-left: 8px; border-left: 1px solid var(--dp-border); }
</style>
