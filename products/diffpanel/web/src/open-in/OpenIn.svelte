<script lang="ts">
  import Icon from "../shell/Icon.svelte";
  import { checkoutPath, fileLine, fileLink, type EditorBridge, type FileEvidence } from "./model";
  import type { HostInfo } from "diffpanel";
  import type { RepositoryFolder } from "../settings/api";

  let { evidence, repository = evidence.repo, host, repositories, bridge, onsettings }: {
    evidence: FileEvidence;
    repository?: string;
    host: HostInfo | null;
    repositories: RepositoryFolder[] | null;
    bridge?: EditorBridge;
    onsettings: () => void;
  } = $props();

  const menuId = $props.id();
  let menu: HTMLElement | undefined = $state();
  let feedback = $state<{ file: string; text: string } | null>(null);
  const line = $derived(fileLine(evidence));
  const file = $derived(`${evidence.path}:${line}`);
  const path = $derived(checkoutPath(repositories ?? [], repository, evidence.path));
  const location = $derived(path ? { path, line } : null);
  const editors = $derived(host?.editors ?? []);
  const links = $derived(location ? editors.flatMap((editor) => {
    const href = fileLink(editor.id, location);
    return href ? [{ ...editor, href }] : [];
  }) : []);
  const defaultLink = $derived(links.find((editor) => editor.id === host?.currentEditor) ?? links[0]);
  const listed = $derived(links.filter((editor) => editor.id !== bridge?.currentEditor));
  const canOpenHere = $derived(bridge && location);

  async function copy() {
    const target = file;
    menu?.hidePopover?.();
    try {
      await navigator.clipboard.writeText(target);
      feedback = { file: target, text: "Copied path and line." };
    } catch {
      feedback = { file: target, text: "Could not copy the path and line." };
    }
  }

  async function act(open: () => void | Promise<void>) {
    const target = file;
    feedback = null;
    try {
      await open();
    } catch {
      feedback = { file: target, text: "Could not open the file in the editor." };
    }
  }

  function openHere() {
    const target = location;
    const extension = bridge;
    if (extension && target) void act(() => extension.openHere(target));
  }

  function external(event: MouseEvent, href: string) {
    menu?.hidePopover?.();
    if (bridge) {
      event.preventDefault();
      const extension = bridge;
      void act(() => extension.openExternal(href));
    }
  }
</script>

<div class="open-in">
  {#if canOpenHere || defaultLink}
    <span class="split">
      {#if canOpenHere}
        <button type="button" class="btn sm" onclick={openHere}>Open here</button>
      {:else if defaultLink}
        <a class="btn sm" href={defaultLink.href} onclick={(event) => external(event, defaultLink.href)}>Open in {defaultLink.name}</a>
      {/if}
      <button type="button" class="btn sm caret" popovertarget={menuId} aria-label="More ways to open {file}">
        <Icon name="caret" size={11} />
      </button>
    </span>
    <div class="options" id={menuId} popover="auto" bind:this={menu}>
      {#each listed as editor (editor.id)}
        <a href={editor.href} class="btn ghost sm option" onclick={(event) => external(event, editor.href)}>
          <span class="grow">{editor.name}</span>
          {#if !bridge && editor.id === defaultLink?.id}<span class="muted">Default</span>{/if}
        </a>
      {/each}
      <button type="button" class="btn ghost sm option" onclick={copy}>Copy path and line</button>
    </div>
  {:else}
    <button type="button" class="btn sm" onclick={copy}>Copy path and line</button>
    {#if host && !editors.length && !bridge}
      <span class="hint muted">No editors found. <button type="button" class="link" onclick={onsettings}>Settings</button></span>
    {:else if repositories && !path && repository}
      <span class="hint muted">Local path unavailable. <button type="button" class="link" onclick={onsettings}>Settings</button></span>
    {/if}
  {/if}
  {#if feedback?.file === file}
    <span class="hint muted" role="status">{feedback.text}</span>
  {/if}
</div>

<style>
  .open-in { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; max-width: 100%; }
  .split { display: inline-flex; }
  .split > :first-child { border-start-end-radius: 0; border-end-end-radius: 0; }
  .split .caret { border-start-start-radius: 0; border-end-start-radius: 0; border-inline-start: 0; }
  .btn:hover { text-decoration: none; }
  .hint { overflow-wrap: anywhere; }
  .link { border: none; padding: 0; background: none; color: var(--dp-accent); cursor: pointer; }
  .link:hover { text-decoration: underline; }
  .options {
    padding: 4px; width: min(240px, calc(100vw - 16px)); max-height: 45vh; overflow: auto;
    border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); box-shadow: var(--dp-shadow);
  }
  @supports (position-area: block-end span-inline-start) {
    .options { inset: auto; margin: 4px 0; position-area: block-end span-inline-start; position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline; }
  }
  .option { width: 100%; justify-content: flex-start; text-align: start; }
</style>
