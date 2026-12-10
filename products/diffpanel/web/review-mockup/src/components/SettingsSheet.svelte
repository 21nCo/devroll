<script lang="ts">
  import { foundHow, host } from "../lib/host.svelte";
  import { settings } from "../lib/settings.svelte";
  import Icon from "./Icon.svelte";
  // The repositories the open reviews cite. Diffpanel finds each local checkout from its library and git remotes.
  const REPOS = ["21nCo/superfunctions", "21nCo/skillplane", "21nCo/subset"];
  const def = $derived(settings.defaultEditor);
  const when = $derived(new Date(host.scannedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }));
  function rescan() {
    host.rescan((n) => settings.say(n ? `Found ${n} editor${n === 1 ? "" : "s"} on this machine` : "Found no editors on this machine"));
  }
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && (settings.open = false)} />

<div class="scrim" role="presentation" onclick={() => (settings.open = false)}></div>
<div class="sheet" role="dialog" aria-modal="true" aria-label="Settings">
  <div class="row"><h2 class="grow">Settings</h2><button class="btn ghost sm" onclick={() => (settings.open = false)} aria-label="Close"><Icon name="x" size={14} /></button></div>

  <section>
    <div class="row">
      <h3 class="grow">Open files in</h3>
      <button class="btn ghost sm" onclick={rescan} disabled={host.scanning}><Icon name="refresh" size={13} /> {host.scanning ? "Scanning…" : "Rescan"}</button>
    </div>
    <p class="xs muted">
      Detected on this machine by {host.hostLabel()} · last scan {when}.
      {#if host.here}Inside the extension, “Open here” uses this {host.here.name} window; the default is for Diffpanel in the browser.{:else if host.editors.length}The “Open in” button on code evidence uses the default; its menu lists the others.{/if}
    </p>
    {#if host.editors.length}
      <div class="opts" role="radiogroup" aria-label="Default editor">
        {#each host.editors as e (e.id)}
          <label class="opt" class:on={def?.id === e.id}>
            <input type="radio" name="editor" checked={def?.id === e.id} onchange={() => settings.setEditor(e.id)} />
            <span class="grow">{e.name}{#if host.here?.id === e.id}{" "}<span class="xs faint">(this window)</span>{/if}</span>
            <span class="xs faint mono">{foundHow(e)}</span>
          </label>
        {/each}
      </div>
    {:else}
      <p class="empty sm">
        <Icon name="info" size={14} />
        <span>Diffpanel found no editors. It looks for each editor's command (<span class="mono">code</span>, <span class="mono">cursor</span>, <span class="mono">windsurf</span>, <span class="mono">zed</span>, <span class="mono">subl</span>, <span class="mono">idea</span>) on PATH and for its app in Applications. Install one or add its command to PATH, then Rescan. Until then, code evidence offers Copy path and line.</span>
      </p>
    {/if}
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
  .sheet { position: fixed; z-index: 51; top: 12vh; left: 50%; transform: translateX(-50%); width: min(560px, 92vw); display: grid; gap: 16px; padding: 18px 20px 20px; border-radius: 12px; background: var(--dp-card); box-shadow: var(--dp-shadow); }
  h2 { font-size: 17px; }
  h3 { font-size: var(--dp-text-sm); font-weight: 500; color: var(--dp-strong); margin-bottom: 2px; }
  section { display: grid; gap: 6px; }
  .opts { display: grid; gap: 6px; margin-top: 4px; }
  .opt { display: flex; align-items: center; gap: 8px; height: 34px; padding: 0 10px; border: 1px solid var(--dp-border); border-radius: 8px; font-size: var(--dp-text-sm); cursor: pointer; }
  .opt.on { border-color: var(--dp-accent); background: var(--dp-accent-soft); color: var(--dp-strong); }
  .opt input { accent-color: var(--dp-accent); margin: 0; }
  .empty { display: flex; gap: 8px; align-items: flex-start; margin: 4px 0 0; padding: 10px 12px; border: 1px dashed var(--dp-border-strong); border-radius: 8px; color: var(--dp-muted); }
  .repos { list-style: none; margin: 4px 0 0; padding: 0; display: grid; gap: 4px; }
  .repos li { display: flex; align-items: center; gap: 8px; padding: 4px 4px 4px 10px; border: 1px solid var(--dp-border); border-radius: 8px; color: var(--dp-muted); }
  .repos .mono { color: var(--dp-strong); }
</style>
