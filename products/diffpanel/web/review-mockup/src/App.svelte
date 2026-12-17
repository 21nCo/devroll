<script lang="ts">
  import auditRequest from "./fixtures/audit-review.json";
  import roadmapRequest from "./fixtures/roadmap-review.json";
  import mondayRequest from "./fixtures/monday-review.json";
  import viteRequest from "./fixtures/vite-week.json";
  import { tick, untrack } from "svelte";
  import { anchorId } from "./lib/report";
  import type { Link } from "./lib/schema";
  import SchemaPage from "./components/SchemaPage.svelte";
  import { Review, type Scenario } from "./lib/review.svelte";
  import type { ReviewRequest } from "./lib/schema";
  import ReviewScreen from "./components/ReviewScreen.svelte";
  import ContractPanel from "./components/ContractPanel.svelte";
  import ReviewSidebar from "./components/ReviewSidebar.svelte";
  import SettingsSheet from "./components/SettingsSheet.svelte";
  import { settings } from "./lib/settings.svelte";
  import { host, type HostScenario } from "./lib/host.svelte";
  import { registerMockupControls, syncMockupControls } from "./lib/dev-controls";

  const reviews = {
    monday: new Review(mondayRequest as unknown as ReviewRequest),
    vite: new Review(viteRequest as unknown as ReviewRequest),
    audit: new Review(auditRequest as unknown as ReviewRequest),
    roadmap: new Review(roadmapRequest as unknown as ReviewRequest),
  };
  type Key = keyof typeof reviews;
  type Page = Key | "contract" | "schema";
  const isReview = (p: Page): p is Key => p !== "contract" && p !== "schema";
  // Deep links: #/<review>/r/<item>/a/<anchor>?state=…&host=…
  function parse(): { page: Page; state: Scenario; host: HostScenario; r?: string; a?: string } {
    const m = location.hash.match(/^#\/(monday|vite|audit|roadmap|contract|schema)(?:\/r\/([\w-]+)(?:\/a\/([\w-]+))?)?/);
    const st = location.hash.match(/[?&]state=(undecided|partial|stale|submitted)\b/);
    const h = location.hash.match(/[?&]host=(cli|extension|none)\b/);
    return { page: (m?.[1] as Page) ?? "monday", state: (st?.[1] as Scenario) ?? "undecided", host: (h?.[1] as HostScenario) ?? "cli", r: m?.[2], a: m?.[3] };
  }
  const query = (state: Scenario, h: HostScenario) => [`state=${state}`, h === "cli" ? "" : `host=${h}`].filter(Boolean).join("&");
  const linkHref = (page: Key) => (l: Link) => (l.url && !l.to ? l.url : `#/${page}/r/${l.to}${l.at ? `/a/${l.at}` : ""}?${query(route.state, route.host)}`);
  /** Open the linked item in place and scroll to the anchor, opening any collapsed section around it. */
  async function reveal(r: string, a?: string) {
    if (!isReview(route.page)) return;
    const rv = reviews[route.page];
    if (!rv.items.some((i) => i.id === r)) return;
    rv.selected = r;
    await tick();
    const pane = document.querySelector(".detailpane, .solobody") as HTMLElement | null;
    const el = document.getElementById(a ? anchorId(r, a) : anchorId(r)) ?? document.getElementById(anchorId(r, `decision-${a}`));
    for (let p: HTMLElement | null = el; p; p = p.parentElement) if (p instanceof HTMLDetailsElement) p.open = true;
    if (el && a) {
      el.scrollIntoView({ block: "start", behavior: "smooth" });
      el.classList.remove("dp-hit");
      void el.offsetWidth;
      el.classList.add("dp-hit");
    } else if (pane) pane.scrollTop = 0;
  }
  function navigate(l: Link) {
    if (!isReview(route.page) || !l.to) return;
    const target = linkHref(route.page)(l);
    if (location.hash === target) void reveal(l.to, l.at);
    else location.hash = target;
  }
  let route = $state(parse());
  let lastReview = $state<Key>("monday");
  const active = $derived(isReview(route.page) ? reviews[route.page] : reviews[lastReview]);

  let mainEl: HTMLElement | undefined = $state();
  function apply() {
    const prev = route.page;
    route = parse();
    host.scenario = route.host;
    if (mainEl && prev !== route.page) mainEl.scrollTop = 0;
    if (isReview(route.page)) {
      lastReview = route.page;
      const r = reviews[route.page];
      if (!r.initialised || r.scenario !== route.state) r.setScenario(route.state);
      if (route.r) void reveal(route.r, route.a);
    }
    if (import.meta.env.DEV) syncMockupControls(route.state, route.host);
  }
  apply();
  function go(page: Page, state: Scenario = route.state, h: HostScenario = route.host) {
    const q = isReview(page) ? query(state, h) : "";
    location.hash = `#/${page}${q ? `?${q}` : ""}`;
  }

  // The mockup state and host controls live in Iterbar's Dev sheet (see lib/dev-controls.ts), on review pages and in
  // `vite dev` only. Handlers read the live URL, not `route`: two runs back to back (a script, a preset) both finish
  // before the first one's hashchange updates `route`.
  const onReview = $derived(isReview(route.page));
  $effect(() => {
    if (!import.meta.env.DEV || !onReview) return;
    return untrack(() =>
      registerMockupControls(
        {
          setState: (s) => {
            const now = parse();
            if (isReview(now.page) && now.state !== s) go(now.page, s, now.host);
          },
          setHost: (h) => {
            const now = parse();
            if (isReview(now.page) && now.host !== h) go(now.page, now.state, h);
          },
        },
        route.state,
        route.host,
      ),
    );
  });
</script>

<svelte:window onhashchange={apply} />

<div class="app">
  <ReviewSidebar {reviews} page={route.page} onopen={(p) => go(p)} />
  <main bind:this={mainEl}>
    {#if route.page === "contract"}
      <ContractPanel review={active} />
    {:else if route.page === "schema"}
      <SchemaPage />
    {:else if isReview(route.page)}
      {#key route.page}<ReviewScreen review={active} href={linkHref(route.page)} {navigate} />{/key}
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
  .toast { position: fixed; left: 50%; bottom: 64px; transform: translateX(-50%); z-index: 60; display: grid; gap: 2px; padding: 9px 14px; border-radius: 9px; background: var(--dp-strong); color: #fff; box-shadow: var(--dp-shadow); max-width: min(640px, 90vw); }
  .toast .faint { color: rgb(255 255 255 / .6); }
  .toast .detail { color: rgb(255 255 255 / .85); word-break: break-all; }
</style>
