<script lang="ts">
  import { EDITORS, settings, type Editor } from "../lib/settings.svelte";
  import Icon from "./Icon.svelte";
  let { repo, path, line, commit }: { repo: string; path: string; line: number; commit?: string } = $props();
  let menu = $state(false);
  let root: HTMLElement | undefined = $state();
  const def = $derived(settings.defaultEditor);
  const name = $derived(repo.split("/").pop());

  function openWith(e: Editor) {
    menu = false;
    // Diffpanel resolves the repo to the local checkout it knows (Settings, Repositories); the mockup only shows the call.
    settings.say(`Opens ${path}:${line} from your ${name} checkout in ${e.label}`);
  }
  function primary(ev: MouseEvent) {
    ev.stopPropagation();
    ev.preventDefault();
    if (def) openWith(def);
    else menu = !menu;
  }
  function copy() {
    menu = false;
    navigator.clipboard?.writeText(`${path}:${line}`).catch(() => {});
    settings.say(`Copied ${path}:${line}`);
  }
  function outside(e: MouseEvent) {
    if (menu && root && !root.contains(e.target as Node)) menu = false;
  }
</script>

<svelte:window onclick={outside} onkeydown={(e) => e.key === "Escape" && (menu = false)} />

<!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
<span class="openin" bind:this={root} onclick={(e) => { e.stopPropagation(); e.preventDefault(); }}>
  <button class="main" onclick={primary} title={def ? `Open ${path}:${line} in ${def.label}` : "Choose an editor"}>
    <Icon name="code" size={12} /> {def ? `Open in ${def.label}` : "Open in…"}
  </button>
  <button class="caret" aria-label="Open in another editor" aria-haspopup="menu" aria-expanded={menu} onclick={(e) => { e.stopPropagation(); e.preventDefault(); menu = !menu; }}>
    <Icon name="caret" size={11} />
  </button>
  {#if menu}
    <div class="menu" role="menu">
      <div class="head xs muted">Open <span class="mono">{path.split("/").pop()}:{line}</span> in</div>
      {#each EDITORS as e}
        <button role="menuitem" onclick={() => openWith(e)}>
          <span class="grow">{e.label}</span>
          {#if e.id === settings.editor}<span class="xs faint">Default</span>{/if}
        </button>
      {/each}
      <hr />
      <button role="menuitem" onclick={copy}><span class="grow">Copy path and line</span></button>
      <hr />
      <p class="xs muted note">Uses your local {name} checkout.{commit ? ` If it isn't at ${commit.slice(0, 7)}, the line may have moved.` : ""}</p>
      <button role="menuitem" class="xs" onclick={() => { menu = false; settings.open = true; }}><Icon name="custom" size={12} /> <span class="grow">Default editor and folders in Settings</span></button>
    </div>
  {/if}
</span>

<style>
  .openin { position: relative; display: inline-flex; align-items: stretch; height: 22px; border: 1px solid var(--dp-border); border-radius: 6px; background: var(--dp-card); }
  .openin > button { display: inline-flex; align-items: center; gap: 4px; border: 0; background: transparent; color: var(--dp-strong); font-size: 11.5px; cursor: pointer; padding: 0 7px; }
  .openin > button:hover { background: var(--dp-hover); }
  .main { border-radius: 5px 0 0 5px; }
  .caret { border-left: 1px solid var(--dp-border) !important; padding: 0 5px !important; border-radius: 0 5px 5px 0; }
  .menu { position: absolute; right: 0; top: 26px; z-index: 30; min-width: 250px; padding: 5px; display: grid; gap: 1px; border: 1px solid var(--dp-border); border-radius: 9px; background: var(--dp-card); box-shadow: var(--dp-shadow); cursor: default; }
  .menu button { display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-fg); font-size: var(--dp-text-sm); text-align: left; cursor: pointer; }
  .menu button.xs { font-size: var(--dp-text-xs); color: var(--dp-muted); }
  .menu button:hover { background: var(--dp-hover); color: var(--dp-strong); }
  .head { padding: 4px 8px 5px; }
  .note { padding: 2px 8px 4px; margin: 0; max-width: 250px; }
  hr { border: 0; border-top: 1px solid var(--dp-border); margin: 4px 2px; }
</style>
