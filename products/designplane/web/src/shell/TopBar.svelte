<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import { Menu, type ComposedItem } from "@uifn/components-svelte/composed";
  import { Badge } from "@uifn/components-svelte/badge";
  import Widths from "./Widths.svelte";
  import type { AppearanceState } from "../state/appearance.svelte";
  import type { ProjectsState } from "../state/projects.svelte";
  import type { Workspace } from "../state/workspace.svelte";
  import { parseAppearance } from "../theme/appearance";
  import { startCommand } from "../lib/start-command";
  import Icon from "../ui/Icon.svelte";
  import IconButton from "../ui/IconButton.svelte";
  import type { IconName } from "../ui/icons";
  import Logo from "../ui/Logo.svelte";
  import ProjectSwitcher from "./ProjectSwitcher.svelte";
  import WorkingChip from "./WorkingChip.svelte";

  // The project and its settings; what is done on the canvas is in the dock at its bottom.
  let { ws, appearance, projects }: { ws: Workspace; appearance: AppearanceState; projects: ProjectsState } = $props();

  interface ThemeItem extends ComposedItem { glyph: IconName }
  const themeItems: ThemeItem[] = [
    { value: "system", label: "Match the system", glyph: "monitor" },
    { value: "light", label: "Light", glyph: "sun" },
    { value: "dark", label: "Dark", glyph: "moon" },
  ];
  const themeIcon: IconName = $derived(appearance.choice === "system" ? "monitor" : appearance.choice === "dark" ? "moon" : "sun");
  const fixedSizes = $derived(ws.pages.some(({ brand }) => brand) && !ws.pages.some(({ brand, frames }) => !brand && frames.length > 0));
</script>

<header class="z-chrome flex h-11 shrink-0 items-center gap-3 border-b border-line bg-surface px-3 max-[460px]:gap-1">
  <div class="flex min-w-0 items-center gap-2 max-[460px]:max-w-1/4">
    <Logo />
    <span class="text-sm font-semibold text-fg max-lg:sr-only">Designplane</span>
    <h1 class="m-0 flex min-w-0 text-sm [&>*]:min-w-0 [&_button]:max-w-full [&_svg]:shrink-0"><ProjectSwitcher name={ws.project.info?.name ?? "Project"} {projects} /></h1>
    {#if ws.socket === "reconnecting"}
      <Badge.Root variant="outline" role="status">Daemon not answering, retrying</Badge.Root>
    {:else if ws.socket === "refused"}
      <Badge.Root variant="outline" role="status">This window is old</Badge.Root>
    {:else if ws.project.info && !ws.project.info.devServerOrigin}
      <Badge.Root variant="outline" role="status">Waiting for the dev server</Badge.Root>
    {/if}
  </div>
  <div class="ms-auto flex min-w-0 items-center gap-1 max-[460px]:gap-0.5 max-[460px]:[&>*:not([role=group])]:shrink-0 max-[460px]:[&>[role=group]]:max-w-[12vw]">
    {#if ws.updateReady}<Button.Root size="sm" variant="secondary" title="This tab runs an older version of the canvas" onclick={() => ws.reloadForUpdate()}><Button.Label>Update ready, reload</Button.Label></Button.Root>{/if}
    <WorkingChip {ws} />
    {#if !fixedSizes && ws.viewer === null && ws.focusId === null && ws.fullVisit === null && ws.comparedFrame === null}
      <Widths {ws} />
      <span class="mx-1 h-4 w-px bg-line" aria-hidden="true"></span>
    {/if}
    {#if ws.agentChat}<Button.Root size="sm" variant="ghost" aria-label="Agents" onclick={() => { ws.agentsOpen = true; }}><Button.Icon><Icon name="robot" /></Button.Icon><Button.Label class="max-lg:hidden">Agents</Button.Label></Button.Root>{/if}
    <Menu items={themeItems} size="sm" variant="ghost" aria-label="Colour scheme" onSelect={(value: string) => appearance.choose(parseAppearance(value))}>
      {#snippet trigger()}<Icon name={themeIcon} /><Icon name="caret" size={12} />{/snippet}
      {#snippet item(entry: ThemeItem)}
        <Icon name={entry.glyph} /><span class="flex-1">{entry.label}</span>
        <span class="inline-flex w-4 justify-center">{#if entry.value === appearance.choice}<Icon name="check" size={14} />{/if}</span>
      {/snippet}
    </Menu>
    <IconButton label="Keyboard shortcuts" icon="keyboard" onclick={() => { ws.shortcutsOpen = true; }} />
    {#if ws.comparedFrame === null}
      <IconButton label={ws.panelOpen ? "Hide the panel" : "Show the panel"} icon="panel" pressed={ws.panelOpen} onclick={() => ws.togglePanel()} />
    {/if}
  </div>
</header>
{#if ws.socket === "refused"}
  <p class="z-chrome m-0 shrink-0 border-b border-line bg-surface px-3 py-2 text-sm text-fg" role="status">
    Designplane was stopped, and this window cannot connect again. Open a new one with <code class="select-all break-all font-mono">{startCommand() ?? "npx designplane dev --open"}</code>
  </p>
{/if}
