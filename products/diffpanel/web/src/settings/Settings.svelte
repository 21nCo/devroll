<script lang="ts">
  import { onMount, tick } from "svelte";
  import type { DetectedEditor, EditorId } from "diffpanel";
  import { autoArchiveLine } from "../archive/model";
  import Icon from "../shell/Icon.svelte";
  import type { IconName } from "../shell/icons";
  import { APPEARANCES, type Appearance } from "../theme/appearance";
  import type { RepositoryFolder } from "./api";
  import { AUTO_ARCHIVE_CHOICES, RECOMMENDED_AUTO_ARCHIVE_DAYS, type AutoArchiveDays } from "./auto-archive.svelte";
  import type { HostSession } from "./session.svelte";

  let { session, repositoryNames = [], hostName = "Diffpanel CLI", onclose }: {
    session: HostSession;
    repositoryNames?: readonly string[];
    hostName?: string;
    onclose: () => void;
  } = $props();

  const titleId = $props.id();
  const appearances: Record<Appearance, { label: string; icon: IconName }> = {
    system: { label: "System", icon: "monitor" },
    light: { label: "Light", icon: "sun" },
    dark: { label: "Dark", icon: "moon" },
  };
  let dialog: HTMLDialogElement;
  let editing = $state<string | null>(null);
  let folder = $state("");
  let saveError = $state<string | null>(null);
  const saveErrorId = `${titleId}-save-error`;
  let folderInput: HTMLInputElement | undefined = $state();
  const host = $derived(session.host);
  const picked = $derived(host?.editors.find((editor) => editor.id === session.preferredEditor)?.id);
  const automatic = $derived(host?.editors.find((editor) => editor.id === host.currentEditor)?.name);
  const scanTime = $derived(host && new Date(host.scannedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }));
  // Repositories the open review cites are listed before the host has found a checkout for them.
  const repositories = $derived.by(() => {
    const entries = new Map(session.repositories?.map((entry) => [entry.repository.toLowerCase(), entry]));
    for (const repository of repositoryNames) {
      const key = repository.toLowerCase();
      if (!entries.has(key)) entries.set(key, { repository, folder: null, source: null });
    }
    return [...entries.values()].sort((a, b) => a.repository.localeCompare(b.repository));
  });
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

  function autoArchiveLabel(days: AutoArchiveDays) {
    if (days === null) return "Never";
    return days === RECOMMENDED_AUTO_ARCHIVE_DAYS ? `${days} days (recommended)` : `${days} days`;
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

  // Repositories match without regard to case, so a list that spells the name differently keeps the edit open.
  const repoKey = (repository: string) => repository.toLowerCase();

  async function edit(entry: RepositoryFolder) {
    if (session.folderSaving) return;
    saveError = null;
    editing = repoKey(entry.repository);
    folder = entry.folder ?? "";
    await tick();
    folderInput?.focus();
  }

  async function finishEdit(row: HTMLElement | null) {
    saveError = null;
    editing = null;
    await tick();
    row?.querySelector<HTMLButtonElement>(".edit-folder")?.focus();
  }

  function cancel(event: MouseEvent) {
    if (!session.folderSaving) void finishEdit((event.currentTarget as HTMLElement).closest("li"));
  }

  async function save(event: SubmitEvent, repository: string) {
    event.preventDefault();
    const row = (event.currentTarget as HTMLElement).closest("li");
    if (!folder.trim() || session.folderSaving) return;
    saveError = null;
    try {
      if (await session.setFolder(repository, folder)) await finishEdit(row);
    } catch (error) {
      saveError = error instanceof Error ? error.message : String(error);
    }
  }
</script>

<dialog bind:this={dialog} aria-labelledby={titleId} onclose={onclose}>
  <div class="sheet">
    <header class="row">
      <h2 class="grow" id={titleId}>Settings</h2>
      <button type="button" class="btn ghost sm" aria-label="Close Settings" onclick={() => dialog.close()}><Icon name="x" size={14} /></button>
    </header>

    {#if session.appearance.canSet}
      <section aria-label="Appearance">
        <h3>Appearance</h3>
        <p class="xs muted">System follows this computer's light or dark setting and changes with it.</p>
        {#if session.appearance.error}<p role="alert" class="xs error">{session.appearance.error}</p>{/if}
        <div class="seg" role="radiogroup" aria-label="Appearance">
          {#each APPEARANCES as id (id)}
            <label>
              <input type="radio" name={`${titleId}-appearance`} value={id} checked={session.appearance.value === id}
                onchange={() => session.appearance.set(id)} />
              <Icon name={appearances[id].icon} size={14} />
              {appearances[id].label}
            </label>
          {/each}
        </div>
      </section>
    {/if}

    {#if session.autoArchive.canSet}
      <section aria-label="Archive">
        <h3>Archive</h3>
        <p class="xs muted">Archived reviews and reports leave the working lists but stay readable and searchable. Agents can still read their decisions.</p>
        {#if session.autoArchive.error}<p role="alert" class="xs error">{session.autoArchive.error}</p>{/if}
        <div class="seg wrap" role="radiogroup" aria-label="Archive done items after">
          {#each AUTO_ARCHIVE_CHOICES as days (days)}
            <label>
              <input type="radio" name={`${titleId}-auto-archive`} value={days ?? "never"} checked={session.autoArchive.days === days}
                onchange={() => session.autoArchive.set(days)} />
              {autoArchiveLabel(days)}
            </label>
          {/each}
        </div>
        <p class="xs muted">{autoArchiveLine(session.autoArchive.days)}</p>
      </section>
    {/if}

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

    <section aria-label="Repository folders">
      <h3>Repository folders</h3>
      <p class="xs muted">Diffpanel finds checkouts from Git remotes. Set a folder when a checkout is missing or change it to use a different checkout.</p>
      {#if session.folderError}
        <p role="alert" class="xs error">Could not {session.repositories ? "refresh" : "load"} repository folders. {session.folderError}</p>
        <button type="button" class="btn sm" onclick={() => session.refreshFolders()}>Retry folders</button>
      {:else if !session.repositories && session.folderLoading}
        <p class="xs muted" role="status">Loading repository folders…</p>
      {/if}
      {#if session.repositories || repositories.length}
        <ul>
          {#each repositories as entry (repoKey(entry.repository))}
            <li>
              <div class="row">
                <div class="repo grow">
                  <span class="mono">{entry.repository}</span>
                  <span class="xs muted">{entry.folder ?? "Not found"}</span>
                </div>
                {#if session.canSetFolder && editing !== repoKey(entry.repository)}
                  <button type="button" class="btn ghost sm edit-folder" aria-label={`${entry.folder ? "Change" : "Set"} folder for ${entry.repository}`} aria-disabled={session.folderSaving || undefined} onclick={() => edit(entry)}>
                    {entry.folder ? "Change" : "Set"}
                  </button>
                {/if}
              </div>
              {#if editing === repoKey(entry.repository)}
                <form class="folder-form" onsubmit={(event) => save(event, entry.repository)}>
                  <label class="repo xs">Folder for {entry.repository}
                    <input type="text" class="mono" bind:this={folderInput} bind:value={folder} required readonly={session.folderSaving}
                      aria-invalid={saveError ? "true" : undefined} aria-describedby={saveError ? saveErrorId : undefined} placeholder="/path/to/checkout" />
                  </label>
                  {#if saveError}<p role="alert" id={saveErrorId} class="xs error">Could not save the folder. {saveError}</p>{/if}
                  <div class="row">
                    <button type="submit" class="btn sm primary" aria-disabled={session.folderSaving || !folder.trim() || undefined}>Save folder</button>
                    <button type="button" class="btn sm ghost" aria-disabled={session.folderSaving || undefined} onclick={cancel}>Cancel</button>
                  </div>
                </form>
              {/if}
            </li>
          {:else}
            <li class="xs muted">No repositories found.</li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
</dialog>

<style>
  dialog {
    width: min(560px, calc(100vw - 32px)); max-height: min(80vh, calc(100dvh - 32px)); padding: 18px 20px;
    border: 1px solid var(--dp-border); border-radius: 12px; background: var(--dp-card); color: var(--dp-fg); box-shadow: var(--dp-shadow);
  }
  dialog::backdrop { background: var(--dp-scrim); }
  h2 { font-size: 17px; }
  h3 { font-size: var(--dp-text-sm); }
  .sheet, section, .editor-list, ul, .folder-form { display: grid; gap: 8px; }
  .sheet { gap: 16px; }
  label.selected { border-color: var(--dp-accent); background: var(--dp-accent-soft); }
  .editor-list label { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 2px 8px; cursor: pointer; }
  .editor-list label .mono { grid-column: 2; }
  .editor-list input { accent-color: var(--dp-accent); }
  .seg { display: inline-flex; justify-self: start; gap: 2px; padding: 2px; border-radius: 8px; background: var(--dp-sunken); }
  .seg.wrap { flex-wrap: wrap; }
  .seg label {
    position: relative; display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border-radius: 6px;
    color: var(--dp-muted); font-size: var(--dp-text-xs); white-space: nowrap; cursor: pointer;
  }
  .seg label:hover { color: var(--dp-strong); }
  .seg label:has(:checked) { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .seg label:has(:focus-visible) { outline: 2px solid var(--dp-accent); }
  .seg input { position: absolute; inset: 0; margin: 0; opacity: 0; cursor: pointer; }
  .empty, .editor-list label, li { padding: 7px 10px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); overflow-wrap: anywhere; }
  ul { list-style: none; padding: 0; margin: 0; }
  .repo { display: grid; gap: 2px; overflow-wrap: anywhere; }
  .folder-form { margin-top: 8px; }
  .folder-form input { width: 100%; padding: 5px; border: 1px solid var(--dp-border-strong); border-radius: 6px; }
  [aria-disabled="true"] { opacity: .5; cursor: default; }
  .error { color: var(--dp-danger-text); }
</style>
