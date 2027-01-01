<script lang="ts">
  import { untrack } from "svelte";
  import Canvas from "./canvas/Canvas.svelte";
  import CompareStage from "./canvas/CompareStage.svelte";
  import FocusBar from "./canvas/FocusBar.svelte";
  import { type ShortcutAction, isTypingTarget, pressedElement, shortcutFor, viewerTurn } from "./lib/keyboard";
  import { reloadWhenFramingIsBlocked } from "./lib/policy";
  import type { ApiOptions } from "./lib/api";
  import { createProjectsApi } from "./lib/projects";
  import Viewer from "./places/Viewer.svelte";
  import Outline from "./outline/Outline.svelte";
  import RightPanel from "./panel/RightPanel.svelte";
  import AddRouteDialog from "./shell/AddRouteDialog.svelte";
  import AgentsDialog from "./shell/AgentsDialog.svelte";
  import ChoiceDialog from "./shell/ChoiceDialog.svelte";
  import ProjectsDialog from "./shell/ProjectsDialog.svelte";
  import ShortcutsDialog from "./shell/ShortcutsDialog.svelte";
  import TopBar from "./shell/TopBar.svelte";
  import type { AppearanceState } from "./state/appearance.svelte";
  import { ProjectsState } from "./state/projects.svelte";
  import type { Workspace } from "./state/workspace.svelte";

  let { ws, appearance, daemon }: { ws: Workspace; appearance: AppearanceState; daemon: ApiOptions } = $props();

  let surface = $state<HTMLElement>();
  const projects = new ProjectsState(createProjectsApi(untrack(() => daemon)));

  $effect(() => untrack(() => ws.start()));
  $effect(() => ws.observeTurnPictures());
  $effect(() => ws.leaveDeletedThread());
  $effect(() => reloadWhenFramingIsBlocked(() => (ws.socket === "open" && ws.project.info?.devServerOrigin) || null, {
    hasUnsent: () => ws.hasUnsent,
    offer: () => { ws.updateReady = true; },
  }));

  const dialogOpen = $derived(ws.agentsOpen || ws.shortcutsOpen || ws.addRouteOpen || ws.pendingChoice !== null || projects.open);

  const VIEWER_ACTIONS: ReadonlySet<ShortcutAction> = new Set(["full-width", "full-view", "help", "toggle-panel", "new-chat", "marks", "comment", "select"]);

  function keydown(event: KeyboardEvent) {
    if (event.defaultPrevented || dialogOpen) return;
    const turn = ws.viewer === null ? null : viewerTurn(event);
    if (turn !== null) {
      event.preventDefault();
      ws.turnViewer(turn);
      return;
    }
    const action = shortcutFor(event);
    if (action === null) return;
    const target = pressedElement(event);
    if (target?.closest("[role='menu'], [role='listbox'], [role='dialog']")) return;
    if (action === "escape") {
      // Escape in a field only leaves the field, except in the comment's own, which it cancels.
      if (isTypingTarget(event) && !target?.closest("[data-comment-box]")) {
        event.preventDefault();
        surface?.focus({ preventScroll: true });
      } else if (ws.escape()) {
        event.preventDefault();
        surface?.focus({ preventScroll: true });
      }
      return;
    }
    if (isTypingTarget(event) || ws.comparedFrame !== null) return;
    if (!ws.agentChat && (action === "select" || action === "new-chat")) return;
    // The viewer has no camera.
    if (ws.viewer !== null && !VIEWER_ACTIONS.has(action)) return;
    if (action === "marks" && ws.project.places.plugins.length === 0) return;
    event.preventDefault();
    switch (action) {
      case "marks": ws.setPlaceMarks(!ws.placeMarks); break;
      case "full-width": ws.openFullWidth(); break;
      case "full-view": ws.setFullView(!ws.fullView); break;
      case "comment": ws.setPicking(ws.picking === "comment" ? null : "comment"); break;
      case "select": ws.setPicking(ws.picking === "select" ? null : "select"); break;
      case "fit-all": ws.fitAll(); break;
      case "actual-size": ws.actualSize(); break;
      case "zoom-to-tile": ws.zoomToTile(); break;
      case "zoom-in": ws.zoomStep(1); break;
      case "zoom-out": ws.zoomStep(-1); break;
      case "help": ws.shortcutsOpen = true; break;
      case "toggle-panel": ws.togglePanel(); break;
      case "new-chat": ws.startThread("chat"); break;
    }
  }

  let replies = new Map<string, string | undefined>();
  $effect(() => {
    const threads = ws.threads.threads;
    const next = new Map(threads.map(({ id, messages }) => [id, [...messages].reverse().find(({ author }) => author.kind === "agent")?.id]));
    const reply = threads.find(({ id }) => replies.has(id) && next.get(id) !== undefined && replies.get(id) !== next.get(id));
    replies = next;
    if (reply && ws.fullView && !ws.fullPanelOpen && ws.commentDraft === null) {
      untrack(() => {
        if (ws.pendingContext === null) ws.openThread(reply.id);
        else ws.fullPanelOpen = true;
      });
    }
  });

  // A page that was clicked into holds the keyboard, so the window loses focus. When focus comes back, the
  // tile is released and the canvas takes the keys again.
  function windowFocus() {
    if (ws.fullVisit === null && ws.activeTileId !== null && document.activeElement?.tagName !== "IFRAME") ws.releaseTile();
    void ws.checkForUpdate();
  }
</script>

<svelte:window onkeydown={keydown} onfocus={windowFocus} />

<div class="flex h-full flex-col bg-canvas text-fg">
  {#if !ws.fullView}<TopBar {ws} {appearance} {projects} />{/if}
  <div class="relative flex min-h-0 flex-1" inert={ws.comparedFrame !== null}>
    {#if ws.viewer !== null}
      <Viewer {ws} at={ws.viewer} bind:surface />
    {:else}
      {#if !ws.fullView}<Outline {ws} />{/if}
      <div class="flex min-w-0 flex-1 flex-col">
        {#if ws.fullVisit !== null}<FocusBar {ws} />{/if}
        <Canvas {ws} bind:surface />
      </div>
    {/if}
    {#if !ws.fullView || ws.fullPanelOpen}
      <div class:sheet={ws.fullView} class:panel-slot={!ws.fullView}>
        <RightPanel {ws} mode={appearance.mode} />
      </div>
    {/if}
  </div>
  {#if ws.comparedFrame}<CompareStage {ws} plan={ws.comparedFrame} />{/if}
</div>

<ShortcutsDialog {ws} />
<AgentsDialog {ws} mode={appearance.mode} />
<AddRouteDialog {ws} />
<ChoiceDialog {ws} />
<ProjectsDialog {projects} />


<style>
  .panel-slot {
    display: contents;
  }

  .sheet {
    position: absolute;
    z-index: 20;
    /* The sheet ends above the floating dock, including its bottom margin. */
    inset: var(--uifn-space-3) var(--uifn-space-3) calc(var(--uifn-space-12) + var(--uifn-space-4)) auto;
    display: flex;
    max-width: calc(100% - var(--uifn-space-6));
    overflow: hidden;
    border: 1px solid var(--uifn-color-border-default);
    border-radius: var(--uifn-radius-lg);
    box-shadow: var(--uifn-elevation-shadow-lg);
  }

  .sheet :global(aside) {
    max-width: 100%;
  }
</style>
