<script lang="ts">
  import { EDITORS, settings } from "../lib/settings.svelte";
  import Icon from "./Icon.svelte";
  // The repositories the open reviews cite. Diffpanel finds each local checkout from its library and git remotes.
  const REPOS = ["21nCo/superfunctions", "21nCo/skillplane", "21nCo/subset"];
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && (settings.open = false)} />

<div class="scrim" role="presentation" onclick={() => (settings.open = false)}></div>
<div class="sheet" role="dialog" aria-modal="true" aria-label="Settings">
  <div class="row"><h2 class="grow">Settings</h2><button class="btn ghost sm" onclick={() => (settings.open = false)} aria-label="Close"><Icon name="x" size={14} /></button></div>

  <section>
    <h3>Open files in</h3>
    <p class="xs muted">The “Open in” button on code evidence uses this editor. The menu next to it always lists the others.</p>
    <div class="opts" role="radiogroup" aria-label="Default editor">
      {#each EDITORS as e}
        <label class="opt" class:on={settings.editor === e.id}>
          <input type="radio" name="editor" checked={settings.editor === e.id} onchange={() => settings.setEditor(e.id)} />
          <span>{e.label}</span>
        </label>
      {/each}
      <label class="opt" class:on={settings.editor === "ask"}>
        <input type="radio" name="editor" checked={settings.editor === "ask"} onchange={() => settings.setEditor("ask")} />
        <span>Ask each time</span>
      </label>
    </div>
  </section>

  <section>
    <h3>Repository folders</h3>
    <p class="xs muted">Where each repository is checked out on this machine, so a file opens at the right place. Diffpanel fills these from git remotes; set one when it can't.</p>
    <ul class="repos">
      {#each REPOS as r}
        <li><Icon name="folder" size={14} /><span class="mono xs grow">{r}</span><span class="xs faint">Found from git remotes</span><button class="btn ghost sm">Change</button></li>
      {/each}
    </ul>
  </section>
</div>

<style>
  .scrim { position: fixed; inset: 0; background: rgb(15 20 30 / .28); z-index: 50; }
  .sheet { position: fixed; z-index: 51; top: 12vh; left: 50%; transform: translateX(-50%); width: min(540px, 92vw); display: grid; gap: 16px; padding: 18px 20px 20px; border-radius: 12px; background: var(--dp-card); box-shadow: var(--dp-shadow); }
  h2 { font-size: 17px; }
  h3 { font-size: var(--dp-text-sm); font-weight: 500; color: var(--dp-strong); margin-bottom: 2px; }
  section { display: grid; gap: 6px; }
  .opts { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 6px; margin-top: 4px; }
  .opt { display: flex; align-items: center; gap: 7px; height: 32px; padding: 0 10px; border: 1px solid var(--dp-border); border-radius: 8px; font-size: var(--dp-text-sm); cursor: pointer; }
  .opt.on { border-color: var(--dp-accent); background: var(--dp-accent-soft); color: var(--dp-strong); }
  .opt input { accent-color: var(--dp-accent); margin: 0; }
  .repos { list-style: none; margin: 4px 0 0; padding: 0; display: grid; gap: 4px; }
  .repos li { display: flex; align-items: center; gap: 8px; padding: 4px 4px 4px 10px; border: 1px solid var(--dp-border); border-radius: 8px; color: var(--dp-muted); }
  .repos .mono { color: var(--dp-strong); }
</style>
