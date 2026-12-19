<script lang="ts">
  import { onMount } from "svelte";
  import type { StoredReview } from "../lib/api";
  import Icon from "../shell/Icon.svelte";

  let { review, onclose }: { review: StoredReview; onclose: () => void } = $props();

  let tab = $state<"decisions" | "request">("decisions");
  const text = $derived(JSON.stringify(tab === "decisions" ? review.decisions : review.request, null, 2));

  let close: HTMLButtonElement | undefined = $state();
  let drawer: HTMLElement | undefined = $state();
  onMount(() => {
    const opener = document.activeElement;
    close?.focus();
    // Focus returns to what opened the drawer, or to the JSON button when that is gone, but only when focus went
    // away with the drawer: the owner may have moved on, for example into a comment box.
    return () => {
      if (document.activeElement && document.activeElement !== document.body && !drawer?.contains(document.activeElement)) return;
      const target = opener instanceof HTMLElement && opener !== document.body && opener.isConnected ? opener : document.querySelector<HTMLElement>("[data-json-toggle]");
      target?.focus();
    };
  });
</script>

<!-- Escape closes the drawer unless an open dialog took the key first. -->
<svelte:window onkeydown={(event) => { if (event.key === "Escape" && !event.defaultPrevented) onclose(); }} />

<aside class="drawer" aria-label="JSON" bind:this={drawer}>
  <div class="head">
    <div class="tabs" role="group" aria-label="JSON views">
      <button type="button" aria-pressed={tab === "decisions"} onclick={() => (tab = "decisions")}>Decisions</button>
      <button type="button" aria-pressed={tab === "request"} onclick={() => (tab = "request")}>Request</button>
    </div>
    <button type="button" class="btn ghost sm" bind:this={close} onclick={onclose} aria-label="Close JSON"><Icon name="x" size={14} /></button>
  </div>
  <p class="xs muted note">
    {#if tab === "decisions"}What the agent gets when it reads the decisions. It updates as you decide.{:else}The agent's request for revision {review.request.revision}, as it was published.{/if}
  </p>
  <!-- The panel scrolls, so it takes focus for keyboard scrolling. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="panel" role="region" aria-label={tab === "decisions" ? "Decisions JSON" : "Request JSON"} tabindex="0">
    <pre data-testid="json">{text}</pre>
  </div>
</aside>

<style>
  .drawer {
    position: fixed; z-index: 35; top: 0; right: 0; bottom: 0; width: min(440px, 100vw); display: flex; flex-direction: column;
    border-left: 1px solid var(--dp-border); background: var(--dp-surface); box-shadow: var(--dp-shadow);
  }
  .head { display: flex; align-items: center; gap: 6px; padding: 8px; border-bottom: 1px solid var(--dp-border); }
  .tabs { display: flex; gap: 2px; flex: 1; }
  .tabs button { height: 26px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .tabs button[aria-pressed="true"] { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .note { padding: 8px 12px 0; }
  .panel { flex: 1; min-height: 0; overflow: auto; }
  pre { margin: 0; padding: 10px 12px 20px; font-size: 11.5px; line-height: 1.5; color: var(--dp-strong); white-space: pre; }
</style>
