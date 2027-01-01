<script lang="ts">
  import type { KnownProject } from "@designplane/core";
  import { Badge } from "@uifn/components-svelte/badge";
  import { Button } from "@uifn/components-svelte/button";
  import { Dialog } from "@uifn/components-svelte/composed";
  import { tick } from "svelte";
  import { contentSummary, timeAgo } from "../lib/projects";
  import type { ProjectsState } from "../state/projects.svelte";
  import Icon from "../ui/Icon.svelte";
  import IconButton from "../ui/IconButton.svelte";

  let { projects, navigate = (url: string, newTab: boolean) => { if (newTab) window.open(url, "_blank", "noopener"); else window.location.assign(url); } }: {
    projects: ProjectsState;
    /** Opens another project's canvas: in this tab, or in a new one when asked with Ctrl or Cmd. */
    navigate?: (url: string, newTab: boolean) => void;
  } = $props();

  const NEW_COMMAND = "npx designplane new my-project";
  const REFRESH_MS = 4000;

  /** The project whose "Stop?" or "Forget?" question shows. */
  let asking = $state<{ root: string; what: "stop" | "forget" } | null>(null);
  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let command = $state<HTMLElement>();

  // The list is read when the dialog opens and kept fresh while it shows: projects start and stop elsewhere.
  $effect(() => {
    if (!projects.open) return;
    asking = null;
    void projects.refresh();
    const timer = setInterval(() => void projects.refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  });

  async function open(project: KnownProject, event: MouseEvent) {
    const newTab = event.metaKey || event.ctrlKey;
    const address = await projects.address(project.root);
    if (address !== null) navigate(address, newTab);
  }

  /** Starts a project and, when "Start" had the focus, hands it to the "Open" button that takes its place. */
  async function start(project: KnownProject, event: MouseEvent) {
    const row = (event.currentTarget as HTMLElement).closest("li");
    const started = await projects.start(project.root);
    await tick();
    const focused = document.activeElement;
    if (started !== null && row !== null && (focused === document.body || row.contains(focused))) row.querySelector<HTMLElement>("[data-open]")?.focus();
  }

  function ask(project: KnownProject, what: "stop" | "forget") {
    asking = asking?.root === project.root && asking.what === what ? null : { root: project.root, what };
  }

  /** Stops a project and, when the question had the focus, hands it to the "Start" button of the row. */
  async function stop(project: KnownProject, event: MouseEvent) {
    const row = (event.currentTarget as HTMLElement).closest("li");
    asking = null;
    const stopped = await projects.stop(project.root);
    await tick();
    const focused = document.activeElement;
    if (stopped !== null && row !== null && (focused === document.body || row.contains(focused))) row.querySelector<HTMLElement>("[data-start]")?.focus();
  }

  async function forget(project: KnownProject) {
    asking = null;
    await projects.forget(project.root);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(NEW_COMMAND);
      copied = true;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => { copied = false; }, 2000);
    } catch {
      // No clipboard here: the command is selected, ready for the copy shortcut.
      if (command) window.getSelection()?.selectAllChildren(command);
    }
  }

  const address = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");
</script>

<Dialog
  title="All projects"
  description="Every Designplane project on this computer. Each one has its own canvas, at its own address."
  class="w-[min(100%,calc(var(--spacing)*180))] grid-cols-[minmax(0,1fr)]"
  bind:open={projects.open}
>
  <div class="flex min-h-24 min-w-0 flex-col gap-3" aria-busy={projects.status === "loading"}>
    {#if projects.status === "loading"}
      <p class="m-0 flex items-center gap-2 text-sm text-muted" role="status"><Icon name="spinner" spin /> Reading the projects</p>
    {:else if projects.status === "error"}
      <div class="flex flex-col items-start gap-2" role="alert">
        <p class="m-0 text-sm text-danger">{projects.error}</p>
        <Button.Root size="sm" variant="secondary" onclick={() => void projects.refresh()}>
          <Button.Icon><Icon name="reload" /></Button.Icon>
          <Button.Label>Try again</Button.Label>
        </Button.Root>
      </div>
    {:else}
      <ul class="m-0 flex list-none flex-col gap-2 p-0">
        {#each projects.list as project (project.root)}
          {@const starting = projects.starting.has(project.root)}
          {@const stopping = projects.stopping.has(project.root)}
          {@const question = asking?.root === project.root ? asking.what : null}
          {@const failure = projects.failures.get(project.root)}
          {@const summary = contentSummary(project)}
          <li class="rounded-lg border border-line bg-raised px-4 py-3" aria-busy={starting || stopping}>
            <div class="flex items-center gap-3">
              <div class="flex min-w-0 flex-1 flex-col gap-1">
                <div class="flex min-w-0 items-center gap-2">
                  <h3 class="m-0 truncate text-sm font-semibold text-fg">{project.name}</h3>
                  {#if project.current}<Badge.Root variant="outline">This project</Badge.Root>{/if}
                </div>
                <!-- A long path loses its start, not the project's own folder: the text runs right to left for the cut only. -->
                <p class="dp-path m-0 truncate font-mono text-xs text-muted" title={project.root}><bdi>{project.displayPath}</bdi></p>
                <p class="m-0 flex flex-wrap items-center gap-x-2 text-xs text-muted">
                  <span class="inline-flex items-center gap-2">
                    {#if starting}
                      <Icon name="spinner" size={12} spin />
                      <span role="status">Starting the canvas</span>
                    {:else if stopping}
                      <Icon name="spinner" size={12} spin />
                      <span role="status">Stopping the canvas</span>
                    {:else if project.running}
                      <span class="size-2 rounded-full bg-success"></span>
                      <span>Running</span>
                      {#if project.canvasUrl}<span class="font-mono">{address(project.canvasUrl)}</span>{/if}
                    {:else}
                      <span class="size-2 rounded-full border border-line-strong"></span>
                      <span>Stopped</span>
                    {/if}
                  </span>
                  {#if summary}<span aria-hidden="true">·</span><span class="tabular-nums">{summary}</span>{/if}
                  {#if timeAgo(project.lastOpenedAt)}<span aria-hidden="true">·</span><span class="tabular-nums">Opened {timeAgo(project.lastOpenedAt)}</span>{/if}
                </p>
              </div>

              {#if !project.current}
                <div class="flex shrink-0 items-center gap-1">
                  {#if project.running}
                    <Button.Root size="sm" variant="primary" data-open disabled={stopping} title="Opens here. Ctrl or Cmd and click for a new tab." onclick={(event: MouseEvent) => open(project, event)}>
                      <Button.Label>Open</Button.Label>
                    </Button.Root>
                    {#if project.stoppable || stopping}
                      <Button.Root size="sm" variant="secondary" disabled={stopping} aria-expanded={question === "stop"} onclick={() => ask(project, "stop")}>
                        <Button.Icon><Icon name={stopping ? "spinner" : "stop"} spin={stopping} /></Button.Icon>
                        <Button.Label>{stopping ? "Stopping" : "Stop"}</Button.Label>
                      </Button.Root>
                    {/if}
                  {:else}
                    <Button.Root size="sm" variant="secondary" data-start disabled={starting} onclick={(event: MouseEvent) => void start(project, event)}>
                      <Button.Icon><Icon name={starting ? "spinner" : "play"} spin={starting} /></Button.Icon>
                      <Button.Label>{starting ? "Starting" : "Start"}</Button.Label>
                    </Button.Root>
                  {/if}
                  <!-- The button stays while the question shows: a tooltip trigger must not be removed while it has focus. -->
                  <IconButton
                    label="Forget {project.name}"
                    icon="trash"
                    pressed={question === "forget"}
                    disabled={starting || stopping}
                    onclick={() => ask(project, "forget")}
                  />
                </div>
              {/if}
            </div>
            {#if question === "stop" && project.stoppable}
              <div class="mt-3 flex flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t border-line pt-3" role="group" aria-label="Stop {project.name}?">
                <p class="m-0 min-w-0 flex-1 basis-64 text-xs text-muted">
                  Stop {project.name}? Its canvas and the dev server that was started with it close, and open tabs of it stop working. Its files stay, and it can be started again from here.
                </p>
                <Button.Root size="sm" variant="ghost" onclick={() => { asking = null; }}><Button.Label>Cancel</Button.Label></Button.Root>
                <Button.Root size="sm" variant="danger" onclick={(event: MouseEvent) => void stop(project, event)}><Button.Label>Stop</Button.Label></Button.Root>
              </div>
            {:else if question === "forget"}
              <div class="mt-3 flex flex-wrap items-center justify-end gap-x-3 gap-y-2 border-t border-line pt-3" role="group" aria-label="Forget {project.name}?">
                <p class="m-0 min-w-0 flex-1 basis-64 text-xs text-muted">
                  Take {project.name} off this list? The folder and its files stay{project.running ? ", and its canvas keeps running" : ""}. It is listed again the next time it starts.
                </p>
                <Button.Root size="sm" variant="ghost" onclick={() => { asking = null; }}><Button.Label>Cancel</Button.Label></Button.Root>
                <Button.Root size="sm" variant="danger" onclick={() => void forget(project)}><Button.Label>Forget</Button.Label></Button.Root>
              </div>
            {/if}
            {#if failure}
              <p class="m-0 mt-2 text-xs text-danger" role="alert">{failure}</p>
            {/if}
          </li>
        {/each}
      </ul>
      {#if projects.others.length === 0}
        <div class="flex flex-col items-center gap-1 rounded-lg border border-dashed border-line-strong px-4 py-6 text-center">
          <span class="text-muted"><Icon name="folders" size={20} /></span>
          <p class="m-0 text-sm font-medium text-fg">No other projects yet</p>
          <p class="m-0 max-w-96 text-xs text-muted">A project shows up here once it is created, or once Designplane has started in its folder.</p>
        </div>
      {/if}
      {#if projects.error}
        <p class="m-0 text-xs text-danger" role="alert">The list could not be refreshed: {projects.error}</p>
      {/if}
    {/if}
  </div>

  {#snippet footer()}
    <section class="flex min-w-0 flex-col gap-2 border-t border-line pt-4" aria-labelledby="dp-new-project">
      <h3 class="m-0 text-sm font-semibold text-fg" id="dp-new-project">New project</h3>
      <p class="m-0 text-xs text-muted">
        Run this in a terminal with a name of your own. It creates <span class="font-mono">~/Designplane/my-project</span> with a sample frame and prints the commands that start it.
      </p>
      <div class="flex items-center gap-2 rounded-md bg-sunken py-1 ps-3 pe-1">
        <code class="min-w-0 flex-1 truncate text-xs text-fg" bind:this={command}>{NEW_COMMAND}</code>
        <Button.Root size="sm" variant="ghost" onclick={() => void copy()}>
          <Button.Icon><Icon name={copied ? "check" : "copy"} /></Button.Icon>
          <Button.Label><span aria-live="polite">{copied ? "Copied" : "Copy"}</span></Button.Label>
        </Button.Root>
      </div>
    </section>
  {/snippet}
</Dialog>

<style>
  .dp-path {
    direction: rtl;
    text-align: left;
  }
</style>
