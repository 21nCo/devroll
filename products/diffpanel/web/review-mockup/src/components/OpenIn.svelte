<script lang="ts">
  import type { DetectedEditor } from "../lib/schema";
  import { host, openLink } from "../lib/host.svelte";
  import { settings } from "../lib/settings.svelte";
  import Icon from "./Icon.svelte";
  let { repo, path, line, commit }: { repo: string; path: string; line: number; commit?: string } = $props();
  let menu = $state(false);
  let root: HTMLElement | undefined = $state();
  const name = $derived(repo.split("/").pop());
  const file = $derived(`${path.split("/").pop()}:${line}`);
  // Only what the host found. In the extension the button opens here and the menu offers the others.
  const here = $derived(host.here);
  const main = $derived(here ?? settings.defaultEditor);
  const listed = $derived(here ? host.editors.filter((e) => e.id !== here.id) : host.editors);
  // Diffpanel resolves the repo to its local checkout (Settings, Repository folders); the mockup shows the folder as "…".
  const abs = $derived(`/…/${name}/${path}`);

  function openWith(e: DetectedEditor) {
    menu = false;
    if (here && e.id === here.id) settings.say(`Opens ${path}:${line} in this ${e.name} window`, "The extension opens it directly; no link needed.");
    else settings.say(`Opens ${path}:${line} from your ${name} checkout in ${e.name}`, openLink(e, abs, line));
  }
  function copy() {
    menu = false;
    navigator.clipboard?.writeText(`${path}:${line}`).catch(() => {});
    settings.say(`Copied ${path}:${line}`);
  }
  function stop(ev: Event) {
    ev.stopPropagation();
    ev.preventDefault();
  }
  function outside(e: MouseEvent) {
    if (menu && root && !root.contains(e.target as Node)) menu = false;
  }
</script>

<svelte:window onclick={outside} onkeydown={(e) => e.key === "Escape" && (menu = false)} />

{#if !main}
  <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
  <span class="none" onclick={stop}>
    <span class="openin"><button class="main solo" onclick={(e) => { stop(e); copy(); }} title="Copy {path}:{line}"><Icon name="copy" size={12} /> Copy path and line</button></span>
    <span class="xs faint hint">No editors found. <button class="linkbtn" onclick={(e) => { stop(e); settings.open = true; }}>Settings</button></span>
  </span>
{:else}
  <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
  <span class="openin" bind:this={root} onclick={stop}>
    <button class="main" onclick={(e) => { stop(e); openWith(main); }} title={here ? `Open ${path}:${line} in this ${here.name} window` : `Open ${path}:${line} in ${main.name}`}>
      <Icon name="code" size={12} /> {here ? "Open here" : `Open in ${main.name}`}
    </button>
    <button class="caret" aria-label="More ways to open {file}" aria-haspopup="menu" aria-expanded={menu} onclick={(e) => { stop(e); menu = !menu; }}>
      <Icon name="caret" size={11} />
    </button>
    {#if menu}
      <div class="menu" role="menu">
        {#if listed.length}
          <div class="head xs muted">{here ? "Open in another editor" : "Open"} {#if !here}<span class="mono">{file}</span> in{/if}</div>
          {#each listed as e (e.id)}
            <button role="menuitem" onclick={() => openWith(e)}>
              <span class="grow">{e.name}</span>
              {#if !here && e.id === main.id}<span class="xs faint">Default</span>{/if}
            </button>
          {/each}
          <hr />
        {/if}
        <button role="menuitem" onclick={copy}><Icon name="copy" size={12} /><span class="grow">Copy path and line</span></button>
        <hr />
        <p class="xs muted note">
          {host.editors.length} editor{host.editors.length === 1 ? "" : "s"} found by {host.hostLabel()}. Opens your local {name} checkout{commit ? `; if it isn't at ${commit.slice(0, 7)}, the line may have moved` : ""}.
        </p>
        <button role="menuitem" class="xs" onclick={() => { menu = false; settings.open = true; }}><Icon name="gear" size={12} /> <span class="grow">Default editor and folders in Settings</span></button>
      </div>
    {/if}
  </span>
{/if}

<style>
  .openin { position: relative; display: inline-flex; align-items: stretch; height: 22px; border: 1px solid var(--dp-border); border-radius: 6px; background: var(--dp-card); }
  .openin > button { display: inline-flex; align-items: center; gap: 4px; border: 0; background: transparent; color: var(--dp-strong); font-size: 11.5px; cursor: pointer; padding: 0 7px; white-space: nowrap; }
  .openin > button:hover { background: var(--dp-hover); }
  .main { border-radius: 5px 0 0 5px; }
  .main.solo { border-radius: 5px; }
  .caret { border-left: 1px solid var(--dp-border) !important; padding: 0 5px !important; border-radius: 0 5px 5px 0; }
  .none { display: inline-flex; align-items: center; gap: 8px; cursor: default; }
  .hint { white-space: nowrap; }
  .linkbtn { border: 0; padding: 0; background: none; color: var(--dp-accent); font: inherit; cursor: pointer; }
  .linkbtn:hover { text-decoration: underline; }
  .menu { position: absolute; right: 0; top: 26px; z-index: 30; min-width: 260px; padding: 5px; display: grid; gap: 1px; border: 1px solid var(--dp-border); border-radius: 9px; background: var(--dp-card); box-shadow: var(--dp-shadow); cursor: default; }
  .menu button { display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-fg); font-size: var(--dp-text-sm); text-align: left; cursor: pointer; }
  .menu button.xs { font-size: var(--dp-text-xs); color: var(--dp-muted); }
  .menu button:hover { background: var(--dp-hover); color: var(--dp-strong); }
  .head { padding: 4px 8px 5px; }
  .note { padding: 2px 8px 4px; margin: 0; max-width: 260px; }
  hr { border: 0; border-top: 1px solid var(--dp-border); margin: 4px 2px; }
</style>
