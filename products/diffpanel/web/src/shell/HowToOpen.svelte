<script lang="ts">
  import { STORAGE_KEY } from "@devroll/local-daemon/page-key";
  import { onMount } from "svelte";

  // The page without the key. It holds nothing of the user's, and asks the daemon to open the private file.
  const title = /^\/r\//.test(location.pathname) ? "Open this review" : "Open Diffpanel";
  let refused = $state(false);

  async function ask() {
    const path = location.pathname;
    const answer = await fetch("/open-here", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) }).catch(() => null);
    refused = !answer?.ok;
  }

  onMount(() => {
    document.title = `${title} · Diffpanel`;
    // The tab the daemon opened has the key by now: this one goes on by itself.
    const onstorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY && event.newValue) location.reload();
    };
    addEventListener("storage", onstorage);
    return () => removeEventListener("storage", onstorage);
  });
</script>

<main>
  <h1>{title}</h1>
  <p>Only you can open Diffpanel, from your own account on this computer. After each start, links show this page until you open Diffpanel in this browser.</p>
  {#if refused}
    <p role="status">Run <code>npx diffpanel open</code> in a terminal.</p>
  {:else}
    <button type="button" class="btn primary" onclick={ask}>{title}</button>
    <p class="muted sm">It opens in your default browser. If nothing happens, run <code>npx diffpanel open</code> in a terminal.</p>
  {/if}
</main>

<style>
  main { display: grid; gap: 12px; justify-items: start; align-content: center; box-sizing: border-box; min-height: 100vh; max-width: 440px; margin: 0 auto; padding: 24px; }
  h1, p { margin: 0; }
</style>
