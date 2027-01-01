<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import { Input } from "@uifn/components-svelte/input";
  import { tick } from "svelte";
  import type { Workspace } from "../state/workspace.svelte";
  import { screenPathOf } from "./layout";

  let { ws, screen, title, compact = false }: {
    ws: Workspace;
    /** The screen's folder name. */
    screen: string;
    title: string;
    compact?: boolean;
  } = $props();

  const path = $derived(screenPathOf(ws.project.layout, screen));
  let editing = $state(false);
  let value = $state("");
  let problem = $state<string | null>(null);
  let saving = $state(false);
  let editor = $state<HTMLSpanElement>();
  let opener = $state<HTMLButtonElement>();

  async function edit() {
    value = path ?? `/${screen}`;
    problem = null;
    editing = true;
    await tick();
    const field = editor?.querySelector("input");
    field?.focus();
    field?.select();
  }

  async function close() {
    editing = false;
    problem = null;
    await tick();
    opener?.focus({ preventScroll: true });
  }

  async function save() {
    if (saving) return;
    saving = true;
    problem = await ws.setScreenPath(screen, value);
    saving = false;
    if (problem === null) await close();
  }

  function keydown(event: KeyboardEvent) {
    // The canvas shortcuts and the tile's Escape are not meant while the path is typed.
    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      void save();
    } else if (event.key === "Escape") {
      event.preventDefault();
      void close();
    }
  }
</script>

{#if editing}
  <span bind:this={editor} class="edit" class:compact onfocusout={(event) => {
    if (problem === null && !saving && !event.currentTarget.contains(event.relatedTarget as Node | null)) editing = false;
  }}>
    <label>
      <span class="label">Path</span>
      <Input.Root
        size="sm"
        class="path-input"
        {value}
        type="text"
        spellcheck="false"
        autocomplete="off"
        placeholder="/pricing"
        aria-label="Path of the {title} screen in the app"
        aria-invalid={problem !== null}
        aria-describedby="screen-path-note-{screen}"
        disabled={saving}
        oninput={(event: Event) => {
          value = (event.currentTarget as HTMLInputElement).value;
          problem = null;
        }}
        onkeydown={keydown}
      />
    </label>
    <Button.Root type="button" size="sm" variant="outline" disabled={saving} onclick={() => void save()}>
      <Button.Label>Save</Button.Label>
    </Button.Root>
    <span id="screen-path-note-{screen}" class="note" class:danger={problem !== null} role={problem === null ? undefined : "alert"}>
      {problem ?? (saving ? "Saving" : "The page's address in your app. Empty removes it.")}
    </span>
  </span>
{:else}
  <button
    bind:this={opener}
    type="button"
    class="path"
    class:unset={path === null}
    title="The path this screen will have in the app. Links to it in a preview open this screen."
    aria-label={path === null ? `Set the path of the ${title} screen` : `Path of the ${title} screen: ${path}. Edit`}
    onclick={() => void edit()}
  >
    {#if path === null}Set the path to see it live{:else}<code>{path}</code>{/if}
  </button>
{/if}

<style>
  .path,
  .edit,
  label {
    display: inline-flex;
    align-items: center;
    gap: var(--uifn-space-1);
  }

  .path {
    height: var(--uifn-space-6);
    padding: 0 var(--uifn-space-2);
    border: 1px solid var(--uifn-color-border-default);
    border-radius: var(--uifn-radius-full);
    background: transparent;
    color: var(--uifn-color-text-primary);
    cursor: pointer;
    font: inherit;
    font-size: var(--uifn-typography-size-xs);
  }

  .path.unset {
    border-style: dashed;
    color: var(--uifn-color-text-muted);
  }

  .path:hover {
    background: var(--uifn-color-surface-depth-1);
  }

  .path:focus-visible {
    outline: 2px solid var(--uifn-color-accent-solid);
    outline-offset: 1px;
  }

  .label,
  .note {
    color: var(--uifn-color-text-muted);
    font-size: var(--uifn-typography-size-xs);
  }

  .edit {
    gap: var(--uifn-space-2);
  }

  :global(.group-inner):has(> .edit.compact) {
    z-index: 1;
  }

  .edit.compact {
    position: absolute;
    z-index: 1;
    inset: 0 0 auto;
    padding: var(--uifn-space-1);
    border-radius: var(--uifn-radius-sm);
    background: var(--uifn-color-surface-raised);
  }

  .edit.compact label {
    min-width: 0;
    flex: 1;
  }

  .edit.compact :global(.path-input) {
    width: 100%;
    min-width: 0;
  }

  .edit.compact .note {
    position: absolute;
    width: 100%;
    inset: 100% 0 auto;
    background: var(--uifn-color-surface-raised);
    white-space: normal;
  }

  code,
  label :global(.path-input) {
    font-family: var(--uifn-typography-family-mono);
    font-size: var(--uifn-typography-size-xs);
  }

  label :global(.path-input) {
    width: 14rem;
  }

  .note.danger {
    color: var(--uifn-color-danger-solid);
  }
</style>
