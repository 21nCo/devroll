<script lang="ts">
  import type { KnownProject } from "@designplane/core";
  import { Menu, type ComposedItem } from "@uifn/components-svelte/composed";
  import { untrack } from "svelte";
  import type { ProjectsState } from "../state/projects.svelte";
  import Icon from "../ui/Icon.svelte";

  let { name, projects, navigate = (url: string) => window.location.assign(url) }: {
    /** The current project's name, shown before the list of projects has been read. */
    name: string;
    projects: ProjectsState;
    /** Opens another project's canvas; the default leaves this page for it. */
    navigate?: (url: string) => void;
  } = $props();

  /** How many other projects the menu names before it leaves the rest to "All projects". */
  const LISTED = 8;
  const ALL = "\0all";

  interface Entry extends ComposedItem { project: KnownProject | null }
  const items: Entry[] = $derived([
    { value: projects.current?.root ?? "\0current", label: projects.current?.name ?? name, group: "This project", project: projects.current },
    ...projects.others.slice(0, LISTED).map((project) => ({ value: project.root, label: project.name, group: "Other projects", project })),
    { value: ALL, label: "All projects…", project: null },
  ]);

  let menuOpen = $state(false);

  $effect(() => untrack(() => void projects.refresh()));

  async function select(_value: string, entry: Entry) {
    const project = entry.project;
    // Closed here as well: a choice made with the keyboard must not leave the menu over the dialog.
    menuOpen = false;
    if (entry.value === ALL) projects.open = true;
    else if (project === null || project.current) return;
    else if (project.canvasUrl !== null) {
      const address = await projects.address(project.root);
      if (address !== null) navigate(address);
      // The list shows why it did not open.
      else projects.open = true;
    }
    // A stopped project is started from the list, where its progress and any failure show.
    else projects.open = true;
  }
</script>

<Menu {items} size="sm" variant="ghost" bind:open={menuOpen} onSelect={select} onOpenChange={(open: boolean) => { if (open) void projects.refresh(); }}>
  {#snippet trigger()}
    <span class="max-w-56 truncate text-fg">{name}</span>
    <span class="sr-only">, switch project</span>
    <Icon name="caret" size={12} />
  {/snippet}
  {#snippet item(entry: Entry)}
    {#if entry.value === ALL}
      <span class="inline-flex w-4 justify-center text-muted"><Icon name="folders" size={14} /></span>
      <span>{entry.label}</span>
    {:else if entry.project === null || entry.project.current}
      <span class="inline-flex w-4 justify-center"><Icon name="check" size={14} /></span>
      <span class="max-w-64 truncate">{entry.label}</span>
    {:else}
      <span class="inline-flex w-4 justify-center">
        <span class={["size-2 rounded-full", entry.project.running ? "bg-success" : "border border-line-strong"]}></span>
      </span>
      <span class="max-w-64 truncate">{entry.label}</span>
      <span class="ms-auto ps-4 text-xs text-muted">{entry.project.running ? "Running" : "Stopped"}</span>
    {/if}
  {/snippet}
</Menu>
