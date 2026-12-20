<script lang="ts">
  import { onMount } from "svelte";
  import type { DetectedEditor, EditorId } from "diffpanel";
  import Icon from "../shell/Icon.svelte";
  import type { HostSession } from "./session.svelte";

  let { session, hostName = "Diffpanel CLI", onclose }: {
    session: HostSession;
    hostName?: string;
    onclose: () => void;
  } = $props();

  const titleId = $props.id();
  let dialog: HTMLDialogElement;
  const host = $derived(session.host);
  const picked = $derived(host?.editors.find((editor) => editor.id === session.preferredEditor)?.id);
  const automatic = $derived(host?.editors.find((editor) => editor.id === host.currentEditor)?.name);
  const scanTime = $derived(host && new Date(host.scannedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }));
  onMount(() => {
    dialog.showModal();
    // Focus can fall back to the page body while the native dialog is still open.
    const containEscape = (event: KeyboardEvent) => {
      if (dialog.open && event.key === "Escape") event.stopPropagation();
    };
    document.addEventListener("keydown", containEscape, true);
    return () => document.removeEventListener("keydown", containEscape, true);
  });

  function foundHow(editor: DetectedEditor) {
    return editor.found.via === "path" ? `${editor.command} on PATH · ${editor.found.path}` : `App · ${editor.found.path}`;
  }

  function changeEditor(event: Event, id: EditorId) {
    // Keep the committed selection visible while the save is pending, including when it fails.
    const input = event.currentTarget as HTMLInputElement;
    input.checked = false;
    const saved = [...(input.form?.elements ?? [])].find(
      (control): control is HTMLInputElement => control instanceof HTMLInputElement && control.name === titleId && control.value === picked,
    );
    if (saved) saved.checked = true;
    void session.setEditor(id);
  }
</script>

<dialog bind:this={dialog} aria-labelledby={titleId} onclose={onclose}>
  <div class="sheet">
    <header class="row">
      <h2 class="grow" id={titleId}>Settings</h2>
      <button type="button" class="btn ghost sm" aria-label="Close Settings" onclick={() => dialog.close()}><Icon name="x" size={14} /></button>
    </header>

    <section aria-label="Open files in">
      <div class="row">
        <h3 class="grow">Open files in</h3>
        <button type="button" class="btn ghost sm" aria-disabled={session.editorControlsBusy || undefined} onclick={() => session.rescan()}>
          <Icon name="refresh" size={13} /> Rescan
        </button>
      </div>
      {#if session.editorError}<p role="alert" class="xs error">{session.editorError}</p>{/if}
      {#if host}
        <p class="xs muted">Detected on this machine by {hostName} · last scan {scanTime}</p>
        {#if host.editors.length}
          {#if !picked && automatic}
            <p class="xs muted">Automatic default · {automatic}</p>
          {/if}
          <form aria-label="Default editor" class="editor-list">
            {#each host.editors as editor (editor.id)}
              <label class:selected={picked === editor.id}>
                <input type="radio" name={titleId} value={editor.id} checked={picked === editor.id}
                  aria-label={editor.name} aria-describedby={`${titleId}-${editor.id}-found`} aria-disabled={session.editorControlsBusy || undefined} onchange={(event) => changeEditor(event, editor.id)} />
                <span>{editor.name}</span>
                <span id={`${titleId}-${editor.id}-found`} class="xs muted mono">{foundHow(editor)}</span>
              </label>
            {/each}
          </form>
        {:else}
          <p class="sm muted empty">No editors found. Diffpanel looks for editor commands (code, cursor, windsurf, zed, subl and idea) on PATH and for apps in Applications on macOS. Install an editor or add its command to PATH, then rescan.</p>
        {/if}
      {:else if session.editorBusy}
        <p class="xs muted" role="status">Loading detected editors…</p>
      {/if}
    </section>
  </div>
</dialog>

<style>
  dialog {
    width: min(560px, calc(100vw - 32px)); max-height: min(80vh, calc(100dvh - 32px)); padding: 18px 20px;
    border: 1px solid var(--dp-border); border-radius: 12px; background: var(--dp-card); color: var(--dp-fg); box-shadow: var(--dp-shadow);
  }
  dialog::backdrop { background: rgb(15 20 30 / .28); }
  h2 { font-size: 17px; }
  h3 { font-size: var(--dp-text-sm); }
  .sheet, section, .editor-list { display: grid; gap: 8px; }
  .sheet { gap: 16px; }
  label.selected { border-color: var(--dp-accent); background: var(--dp-accent-soft); }
  .editor-list label { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 2px 8px; cursor: pointer; }
  .editor-list label .mono { grid-column: 2; }
  .editor-list input { accent-color: var(--dp-accent); }
  .empty, .editor-list label { padding: 7px 10px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); overflow-wrap: anywhere; }
  [aria-disabled="true"] { opacity: .5; cursor: default; }
  .error { color: var(--dp-danger-text); }
</style>
