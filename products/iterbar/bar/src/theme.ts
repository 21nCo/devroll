import { PICKER_CSS } from "@devroll/capture";

/**
 * The bar's only stylesheet, adopted by its shadow root. Nothing here reaches the page, and the page reaches in only
 * through inherited properties and rules on the host element, so:
 *
 * - `:host` resets every property with `!important`. Between a page rule and a `:host` rule that are both
 *   `!important`, the shadow tree's wins, so no page rule can hide, move or restyle the host.
 * - `display: contents` gives the host no box of its own; the bar is a fixed-position child shown in the top layer
 *   (`popover="manual"`), so ancestors that would become its containing block or paint over it have no effect. The
 *   user-agent popover rules (inset, margin, size, border, padding, overflow, colours) are all overridden on `.bar`.
 * - Custom properties are declared on `.bar`, inside the shadow tree, so same-named page variables never apply.
 * - The look is the 21n one: the tidigit iris colour scheme's tokens (@21n/theme: bgs, fgs, brs, aps, ags, ars), the
 *   Twenty One Native typeface (bundled, see fonts.ts) and Phosphor Light icons (inline, see icons.ts). The bar never
 *   loads a remote resource.
 */
export const BAR_CSS = String.raw`
:host {
  all: initial !important;
  /* "all" leaves these two alone, so a page's "direction: rtl" would still be inherited. */
  direction: ltr !important;
  unicode-bidi: isolate !important;
  display: contents !important;
}

[hidden] { display: none !important; }

.zoom-probe {
  position: fixed;
  top: 0;
  left: 0;
  width: 100px;
  height: 0;
  visibility: hidden;
  pointer-events: none;
}

.bar, .composer, .pin-layer {
  /* 21n tokens, tidigit iris light (cs_tidigit_light_iris in @21n/theme's colorschemes.json). */
  --ib-bg: hsl(0 0% 99%);         /* bgs1 */
  --ib-surface: hsl(0 0% 97%);    /* bgs2 */
  --ib-hover: hsl(0 0% 94%);      /* bgs3 */
  --ib-fg: hsl(0 0% 20%);         /* fgs1 */
  --ib-fg2: hsl(0 0% 33%);        /* fgs2 */
  --ib-muted: hsl(0 0% 42%);      /* fgs3, darkened so small muted text passes 4.5:1 on every surface */
  --ib-border: hsl(45 17% 91%);   /* brs3 */
  --ib-accent: hsl(239 55% 58%);  /* aps1 */
  --ib-accent-fg: hsl(0 0% 99%);  /* the scheme's text on accent: bgs1 */
  --ib-accent-soft: hsl(245 59% 89%); /* aps2 */
  --ib-link: hsl(239 55% 58%);    /* aps1 */
  --ib-focus: hsl(239 55% 58%);   /* aps1 */
  --ib-success: hsl(151 66% 42%); /* ags1 */
  --ib-success-text: hsl(151 66% 26%); /* ags1 darkened so small success text passes 4.5:1 */
  --ib-danger: hsl(0 89% 71%);    /* ars1 */
  --ib-danger-text: hsl(0 60% 48%);
  /* Rhombus's "needs you" amber (--rh-warn), a shade darker so white text on it passes 4.5:1. */
  --ib-warn: rgb(150 92 20);
  --ib-warn-fg: hsl(0 0% 99%);
  /* Text on the green and red status fills (ags1, ars1): dark in both themes, for 4.5:1 contrast. */
  --ib-on-status: hsl(228 26% 11%);
  --ib-tip-bg: hsl(0 0% 20%);     /* fgs1 */
  --ib-tip-fg: hsl(0 0% 99%);     /* bgs1 */
  --ib-shadow: 0 10px 32px rgba(15, 20, 30, 0.14), 0 1px 3px rgba(15, 20, 30, 0.10);
  --ib-margin: 12px;
  --ib-bottom: 20px;
  /* The size scale: Tailwind's default steps, as in the 21n apps. Text and icons take their size from here. */
  --ib-text-2xs: 10px; /* count badges only */
  --ib-text-xs: 12px;  /* labels, rows, secondary text and code */
  --ib-text-sm: 14px;  /* body text and panel titles */
  --ib-icon-xs: 12px;  /* the pin glyph */
  --ib-icon-sm: 14px;  /* icons inside rows */
  --ib-icon: 16px;     /* toolbar and standard icons */
  --ib-icon-lg: 20px;  /* the logo mark */
  --ib-hit: 28px;      /* the smallest hit area */
  color-scheme: light;
  font: var(--ib-text-sm)/1.4 "Iterbar Twenty One Native", "Twenty One Native", ui-sans-serif, system-ui, sans-serif;
  font-weight: 400;
  letter-spacing: normal;
  text-align: left;
  text-transform: none;
  color: var(--ib-fg);
  cursor: auto;
  visibility: visible;
  opacity: 1;
}

@media (prefers-color-scheme: dark) {
  :is(.bar, .composer, .pin-layer):not([data-theme="light"]) {
    /* tidigit iris dark (cs_tidigit_dark_iris). */
    --ib-bg: hsl(228 26% 11%);
    --ib-surface: hsl(229 19% 15%);
    --ib-hover: hsl(229 19% 18%);
    --ib-fg: hsl(0 0% 95%);
    --ib-fg2: hsl(0 0% 79%);
    --ib-muted: hsl(0 0% 65%);
    --ib-border: hsl(229 19% 25%);
    --ib-accent: hsl(239 55% 58%);
    --ib-accent-fg: hsl(0 0% 99%);
    --ib-accent-soft: hsl(245 57% 25%);
    /* aps1 lightened so link text passes 4.5:1 on the dark surfaces. */
    --ib-link: hsl(239 70% 74%);
    --ib-focus: hsl(239 70% 72%);
    --ib-success: hsl(151 66% 42%);
    --ib-success-text: hsl(151 66% 48%);
    --ib-danger: hsl(0 89% 71%);
    --ib-danger-text: hsl(0 89% 71%);
    --ib-warn: rgb(226 170 90);
    --ib-warn-fg: hsl(228 26% 11%);
    --ib-tip-bg: hsl(0 0% 95%);
    --ib-tip-fg: hsl(228 26% 11%);
    --ib-shadow: 0 10px 32px rgba(0, 0, 0, 0.55), 0 1px 3px rgba(0, 0, 0, 0.4);
    color-scheme: dark;
  }
}
/* Dark whatever the system says, when the settings choose it. */
:is(.bar, .composer, .pin-layer)[data-theme="dark"] {
  /* tidigit iris dark (cs_tidigit_dark_iris). */
  --ib-bg: hsl(228 26% 11%);
  --ib-surface: hsl(229 19% 15%);
  --ib-hover: hsl(229 19% 18%);
  --ib-fg: hsl(0 0% 95%);
  --ib-fg2: hsl(0 0% 79%);
  --ib-muted: hsl(0 0% 65%);
  --ib-border: hsl(229 19% 25%);
  --ib-accent: hsl(239 55% 58%);
  --ib-accent-fg: hsl(0 0% 99%);
  --ib-accent-soft: hsl(245 57% 25%);
  /* aps1 lightened so link text passes 4.5:1 on the dark surfaces. */
  --ib-link: hsl(239 70% 74%);
  --ib-focus: hsl(239 70% 72%);
  --ib-success: hsl(151 66% 42%);
  --ib-success-text: hsl(151 66% 48%);
  --ib-danger: hsl(0 89% 71%);
  --ib-danger-text: hsl(0 89% 71%);
  --ib-warn: rgb(226 170 90);
  --ib-warn-fg: hsl(228 26% 11%);
  --ib-tip-bg: hsl(0 0% 95%);
  --ib-tip-fg: hsl(228 26% 11%);
  --ib-shadow: 0 10px 32px rgba(0, 0, 0, 0.55), 0 1px 3px rgba(0, 0, 0, 0.4);
  color-scheme: dark;
}

*, *::before, *::after { box-sizing: border-box; }

/*
 * The dock: a column at the bottom of the viewport, the panel stacked above the toolbar. It is a manual popover in the
 * top layer; the user-agent popover rules (inset, margin, size, border, padding, overflow, colours) are overridden.
 * Only the toolbar and the panel take pointer events, so the dock covers no more of the page than they do.
 */
.dock {
  --ib-dock-bottom: var(--ib-bottom);
  position: fixed;
  inset: auto;
  bottom: var(--ib-dock-bottom);
  /* Set by the bar (see #layout): the logo sits at the stored position and the expanded toolbar grows away from it. */
  left: var(--ib-left, calc(50% - 19px));
  z-index: 2147483647;
  display: flex;
  /* The dock is the toolbar's box; the panel (first for the keyboard after the toolbar) is placed above it on its own. */
  flex-direction: column;
  width: max-content;
  max-width: calc(100% - 2 * var(--ib-margin));
  height: auto;
  max-height: calc(100% - var(--ib-dock-top, var(--ib-margin)) - var(--ib-dock-bottom));
  margin: 0;
  padding: 0;
  border: 0;
  overflow: visible;
  background: transparent;
  pointer-events: none;
}
/* Past two thirds of the way along, the toolbar runs right to left, so it expands away from the edge with the logo at
   its right end. */
.dock[data-align="end"] .toolbar { flex-direction: row-reverse; }
.dock[data-dragging], .dock[data-dragging] * { cursor: grabbing !important; user-select: none; }

.toolbar, .panel { pointer-events: auto; background: var(--ib-bg); border: 1px solid var(--ib-border); box-shadow: var(--ib-shadow); }

/* Short of room, controls wrap onto rows above the first one (wrap-reverse), which keeps the sleeping buttons where
   they are. */
.toolbar {
  position: relative;
  display: flex;
  flex-wrap: wrap-reverse;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 20px;
  max-width: 100%;
}
/* Collapsed: only the logo. Expanded (or while a panel, the composer or comment mode needs it): everything. Hovering
   never expands it; clicking the logo does. */
.dock:not([data-awake]) .toolbar > :not(.logo, .update-chip, .update-notice) { display: none; }

/* The Iterbar logo: the collapsed toolbar, the expanded toolbar's first control, and the handle that moves it. */
.logo {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--ib-accent) !important;
  color: var(--ib-accent-fg);
  cursor: pointer;
  touch-action: none;
  transition: filter 120ms ease, transform 120ms ease;
}
.logo:hover { filter: brightness(1.08); }
.logo:active { transform: scale(0.96); }
.dock[data-dragging] .logo { transform: none; }
.logo-mark { display: block; width: var(--ib-icon-lg); height: var(--ib-icon-lg); }
/* Collapsed, a connection problem still shows as a dot on the logo's corner. */
.dock:not([data-awake]):is([data-status="unauthorized"], [data-status="invalid"], [data-status="retrying"]) .logo::after {
  content: "";
  position: absolute;
  top: -1px;
  right: -1px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  border: 2px solid var(--ib-bg);
  background: var(--ib-danger);
}
.dock[data-awake] .logo { margin-right: 2px; }
/* Too narrow for the whole toolbar: icons only (names stay for assistive technology and in tooltips), and the
   counts sit on the icons. */
.dock[data-narrow] .tool-label { display: none; }
.dock[data-narrow] .tool:not(.tool-icon) { padding: 4px 7px; }
.dock[data-awake][data-align="end"] .logo { margin-right: 0; margin-left: 2px; }

/* A held reload, at the toolbar's far end; collapsed, next to the logo. */
.update-chip { display: inline-flex; align-items: center; gap: 5px; height: 30px; margin: 0 2px; padding: 0 12px 0 9px; border-radius: 999px; font-weight: 500; white-space: nowrap; }

/* An agent's "Update coming" notice, in the same place. A long note wraps instead of being cut off; the controls then
   stay in line along the bottom (the cross axis starts there, see .toolbar), so the logo does not move. */
.dock:has(.update-notice) {
  /* On short previews, give up margin before clipping a line of the notice or taking room from an open panel. */
  --ib-notice-line: 1.4em;
  --ib-notice-remaining: calc(100vh - var(--ib-other-toolbar-height, 0px));
  --ib-dock-top: clamp(0px, calc(var(--ib-notice-remaining) - var(--ib-notice-line)), var(--ib-margin));
  --ib-notice-panel-space: clamp(0px, calc(var(--ib-notice-remaining) - var(--ib-margin) - var(--ib-bottom)), var(--ib-notice-panel-reserve, 0px));
  --ib-notice-room: calc(var(--ib-notice-remaining) - var(--ib-dock-top) - var(--ib-notice-panel-space));
  --ib-dock-bottom: clamp(0px, calc(var(--ib-notice-room) - var(--ib-notice-line)), var(--ib-bottom));
  --ib-notice-height: max(0px, calc(var(--ib-notice-room) - var(--ib-dock-bottom)));
}
.update-notice {
  min-width: 0;
  max-width: 440px;
  min-height: min(30px, var(--ib-notice-height));
  max-height: var(--ib-notice-height);
  margin: 0 2px;
  padding-inline: 12px;
  padding-block: clamp(0px, calc((var(--ib-notice-height) - var(--ib-notice-line)) / 2), 5px);
  border-radius: 15px;
  background: var(--ib-accent-soft);
  color: var(--ib-fg);
  overflow-wrap: anywhere;
  overflow-y: auto;
}
.toolbar:has(> .update-notice) { align-items: flex-start; }
.toolbar:has(> .update-notice) > .divider { margin-block: 6px; }
/* Expanded, the notice is a row of its own above the controls, as wide as they are. It asks for no width itself (a
   percentage counts as nothing towards the toolbar's own width, and the negative margin takes back the padding, the
   other margin and the gap), so with a notice the toolbar is as wide, and keeps its labels, as without one. */
.dock[data-awake] .update-notice { order: 1; width: 0; min-width: calc(100% - 4px); max-width: none; margin-inline: 2px -28px; }
.dock[data-awake][data-align="end"] .update-notice { margin-inline: -28px 2px; }

/* Between the icon-only tools and the labelled ones. */
.divider { flex: none; width: 1px; height: 18px; margin: 0 4px; background: var(--ib-border); }
/* Widened to the Variants popover: the room goes between the two groups of controls. */
.dock[data-matched] .divider { margin-left: auto; }

button, select {
  font: inherit;
  color: inherit;
  margin: 0;
  background: var(--ib-surface);
  border: 1px solid var(--ib-border);
  border-radius: 6px;
  padding: 3px 8px;
  min-height: var(--ib-hit);
  cursor: pointer;
}
/* Accent buttons (primary, pressed) keep their colours on hover, so their text stays readable. */
button:hover:not(:disabled):not(.primary):not([aria-pressed="true"]) { background: var(--ib-hover); }
button.primary:hover:not(:disabled), button[aria-pressed="true"]:hover:not(:disabled) { filter: brightness(1.08); }
button[aria-pressed="true"] {
  background: var(--ib-accent);
  border-color: var(--ib-accent);
  color: var(--ib-accent-fg);
}
button[aria-pressed="true"] .muted { color: inherit; }
button.primary { background: var(--ib-accent); border-color: var(--ib-accent); color: var(--ib-accent-fg); }
button:disabled { cursor: default; opacity: 0.55; }

.tool, .icon {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 30px;
  padding: 4px 10px;
  border-radius: 999px;
  border-color: transparent;
  background: transparent;
  white-space: nowrap;
}
.icon { padding: 4px 7px; }
.tool { color: var(--ib-fg2); }
/* Icon-only tools (Comment, Settings, Help): one square hit area each, the logo's size. */
.tool.tool-icon { justify-content: center; width: 30px; height: 30px; padding: 0; }
/* Labelled tools (Inbox, Variants, Dev): the same height, a little tighter between the icon and the label. */
.tool:not(.tool-icon) { height: 30px; gap: 5px; padding: 0 10px 0 9px; }
.tool:not(.tool-icon):has(.count:not([hidden])) { padding-right: 6px; }
.tool:hover:not(:disabled):not([aria-pressed="true"]) { color: var(--ib-fg); }
.tool[aria-expanded="true"] { background: var(--ib-accent-soft); color: var(--ib-fg); }
.tool[aria-pressed="true"] { background: var(--ib-accent); color: var(--ib-accent-fg); }
.glyph { flex: none; display: block; width: var(--ib-icon); height: var(--ib-icon); }
.count {
  min-width: 18px;
  padding: 1px 5px;
  border-radius: 999px;
  font-size: var(--ib-text-2xs);
  font-weight: 500;
  line-height: 16px;
  text-align: center;
  /* Counts are neutral, never the accent: foreground text on a muted fill. */
  background: color-mix(in srgb, var(--ib-fg) 11%, transparent);
  color: var(--ib-fg);
}
/* Drafts not sent yet: the dashed outline of a draft pin. */
.count.draft-count { background: transparent; border: 1px dashed var(--ib-fg2); line-height: 14px; }

/* The connection, at the top of the setup sheet: a dot, its label, what it means and any detail. */
.connection { display: grid; gap: 4px; margin: 0 0 14px; padding: 10px 12px; border: 1px solid var(--ib-border); border-radius: 8px; background: var(--ib-surface); }
.connection-head { display: flex; align-items: center; gap: 8px; font-weight: 500; }
.connection-explain, .connection .detail { margin: 0; font-size: var(--ib-text-xs); }
/* The help button at the toolbar's end; a connection problem shows as a dot on it. */
.help { position: relative; }
.dock:is([data-status="unauthorized"], [data-status="invalid"], [data-status="retrying"]) .help::after {
  content: "";
  position: absolute;
  top: 4px;
  right: 4px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ib-danger);
}
.status-dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--ib-muted); }
.status-dot[data-status="connected"] { background: var(--ib-success); }
.status-dot[data-status="retrying"], .status-dot[data-status="connecting"] { background: var(--ib-warn); }
.status-dot[data-status="unauthorized"], .status-dot[data-status="invalid"] { background: var(--ib-danger); }


/* Tooltips for the toolbar's controls: a short label, the shortcut where there is one, and for the connection a line
   that explains it. Shown on hover (after a short delay) and on keyboard focus. */
.tooltip {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  z-index: 1;
  display: grid;
  gap: 2px;
  width: max-content;
  max-width: 260px;
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--ib-tip-bg);
  color: var(--ib-tip-fg);
  font-size: var(--ib-text-xs);
  line-height: 1.35;
  pointer-events: none;
  white-space: normal;
}
.tooltip-label { display: flex; align-items: center; gap: 8px; font-weight: 500; }
.tooltip-detail { opacity: 0.85; }
.pin-layer .tooltip-detail { overflow-wrap: anywhere; }
.tooltip kbd {
  font: inherit;
  font-size: var(--ib-text-xs);
  padding: 0 5px;
  border-radius: 4px;
  border: 1px solid color-mix(in srgb, var(--ib-tip-fg) 35%, transparent);
  opacity: 0.9;
}

/* The panel: inbox, draft tray, variants or "Use with your agent", opening upward from the toolbar. The bar lines it
   up with the toolbar and keeps it in view (see #layout). */
.panel {
  --ib-panel-width: min(400px, calc(100vw - 2 * var(--ib-margin)));
  --ib-panel-max: calc(100vh - var(--ib-dock-bottom) - var(--ib-toolbar-height, 40px) - 8px - var(--ib-margin));
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  display: flex;
  flex-direction: column;
  width: var(--ib-panel-width);
  max-height: min(70vh, 560px, var(--ib-panel-max));
  border-radius: 12px;
  overflow: hidden;
}
/* Inbox, drafts, dev controls, settings and setup: a full-height sheet on the side of the screen the toolbar is on
   (data-side, see #layout). It stops above the toolbar when the toolbar is under it (--ib-sheet-bottom). */
.panel[data-mode="sheet"] {
  --ib-panel-width: min(440px, calc(100vw - 2 * var(--ib-margin)));
  position: fixed;
  top: var(--ib-margin);
  right: var(--ib-margin);
  bottom: var(--ib-sheet-bottom, var(--ib-margin));
  left: auto;
  height: auto;
  max-height: none;
}
.dock[data-side="left"] .panel[data-mode="sheet"] { left: var(--ib-margin); right: auto; }
.panel[data-mode="sheet"] .panel-body { flex: 1; min-height: 0; }
/* The inbox keeps its filters and selection row in place; only its list scrolls. */
.panel[data-panel="inbox"] .panel-body { display: flex; flex-direction: column; overflow: hidden; padding-bottom: 0; }
/* With a notice in a preview too short for all of it, the whole body scrolls, so the threads stay within reach. */
.dock:has(.update-notice) .panel[data-panel="inbox"] .panel-body { overflow-y: auto; }
.dock:has(.update-notice) .threads-scroller { min-height: 64px; }
/* Variants: a popover above the toolbar with one height whatever it lists; the list scrolls inside it. */
.panel[data-mode="popover"] { height: min(420px, 62vh, var(--ib-panel-max)); max-height: none; }
.panel[data-mode="popover"] .panel-body { flex: 1; min-height: 0; }
.panel-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 8px 8px 14px;
  border-bottom: 1px solid var(--ib-border);
}
.panel-title { margin: 0 auto 0 0; font-size: var(--ib-text-sm); font-weight: 500; }
/* Inbox | Drafts: a segmented control in place of the title. */
.segmented { display: inline-flex; gap: 2px; margin-right: auto; padding: 2px; border-radius: 8px; background: var(--ib-surface); border: 1px solid var(--ib-border); }
.segmented[hidden] { display: none; }
.segment { display: inline-flex; align-items: center; gap: 6px; border: 0; border-radius: 6px; background: transparent; padding: 3px 10px; font-weight: 500; color: var(--ib-fg2); }
.segment:is([aria-selected="true"], [aria-checked="true"]) { background: var(--ib-bg); color: var(--ib-fg); box-shadow: 0 0 0 1px var(--ib-border), 0 1px 2px rgba(15, 20, 30, 0.12); }
button.segment:is([aria-selected="true"], [aria-checked="true"]):hover:not(:disabled) { background: var(--ib-bg); }
.tab-count { min-width: 18px; padding: 0 5px; border-radius: 999px; font-size: var(--ib-text-2xs); line-height: 16px; text-align: center;
  background: color-mix(in srgb, var(--ib-fg) 11%, transparent); color: var(--ib-fg); font-variant-numeric: tabular-nums; }
.panel-body {
  overflow: auto;
  /* Room for a scrollbar is kept whether or not one shows, so opening a thread never shifts the content sideways. */
  scrollbar-gutter: stable;
  padding: 10px 8px 12px 14px;
}

.section { margin: 0; }
.section-title { margin: 0 0 8px; font-size: var(--ib-text-xs); font-weight: 500; letter-spacing: 0.04em; text-transform: uppercase; color: var(--ib-muted); }
p { margin: 0 0 6px; }
.muted { color: var(--ib-muted); }
.detail { color: var(--ib-warn); margin: 0 0 10px; overflow-wrap: anywhere; }
.spacer { flex: 1; }

:focus { outline: none; }
:focus-visible {
  outline: 2px solid var(--ib-focus);
  outline-offset: 2px;
  box-shadow: 0 0 0 4px var(--ib-bg);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}

.field { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
.field select { flex: 1; min-width: 0; }

/* Variants: the slot (named, or chosen from a list), then one row per variant. */
.slot-name { display: flex; align-items: baseline; gap: 6px; margin: 0 0 12px; font-size: var(--ib-text-xs); }
.slot-name strong { font-weight: 500; font-size: var(--ib-text-sm); color: var(--ib-fg); }
.slot-picker { position: relative; margin: 0 0 12px; }
.slot-picker select {
  appearance: none;
  width: 100%;
  min-height: 32px;
  padding: 5px 30px 5px 10px;
  border-radius: 8px;
  background: var(--ib-surface);
  font-weight: 500;
}
.slot-picker .glyph { position: absolute; right: 10px; top: 50%; transform: translateY(-50%); width: var(--ib-icon-sm); height: var(--ib-icon-sm); color: var(--ib-muted); pointer-events: none; }
.variants { display: grid; gap: 6px; }
.variants .variant {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 38px;
  padding: 8px 12px;
  border-radius: 8px;
  text-align: left;
  background: var(--ib-surface);
  color: var(--ib-fg);
}
.variants .variant[aria-pressed="true"] { background: var(--ib-accent-soft); border-color: var(--ib-accent); color: var(--ib-fg); }
.variants .variant[aria-pressed="true"]:hover:not(:disabled) { filter: none; }
.choose { display: grid; gap: 6px; margin-top: 8px; }
.choose-start { width: 100%; }
.choose-confirm { display: grid; gap: 6px; }
.choose-question { margin: 0; }
.choose-uncertain { display: grid; gap: 8px; }
.choose-uncertain-item { display: grid; gap: 6px; justify-items: start; }
/* An empty live region stays in the accessibility tree, so what is written into it later is announced; it only
   takes no space (an absolute grid item gets no track or gap). */
.choose-status:empty, .choose-uncertain:empty {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
}
.variant-text { display: grid; gap: 2px; min-width: 0; text-align: left; }
.variant-head { display: flex; align-items: center; gap: 6px; }
.variant-name { font-weight: 500; overflow-wrap: anywhere; }
.variant-description { font-size: var(--ib-text-xs); font-weight: 400; line-height: 1.4; color: var(--ib-muted); overflow-wrap: anywhere; }
.variant-tag { font-size: var(--ib-text-xs); line-height: 16px; padding: 0 7px; border-radius: 999px; background: var(--ib-hover); color: var(--ib-muted); }
.variant-check { margin-left: auto; color: var(--ib-accent); visibility: hidden; }
.variant-check .glyph { width: var(--ib-icon); height: var(--ib-icon); }
.variant[aria-pressed="true"] .variant-check { visibility: visible; }
.warnings { margin: 12px 0 0; padding-left: 16px; color: var(--ib-warn); font-size: var(--ib-text-xs); }

/* A page without variants lists the pages that have some. */
.pages { margin-top: 12px; }
.pages-title { margin: 0 0 8px; font-size: var(--ib-text-xs); font-weight: 500; letter-spacing: 0.04em; text-transform: uppercase; color: var(--ib-muted); }
.variant-pages { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.variant-page {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border: 1px solid var(--ib-border);
  border-radius: 8px;
  background: var(--ib-surface);
  color: var(--ib-fg);
  text-decoration: none;
}
.variant-page:hover { background: var(--ib-hover); }
.variant-page-path { min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
.variant-page-count { margin-left: auto; flex: none; font-size: var(--ib-text-xs); color: var(--ib-muted); }
.pages-note { margin: 8px 0 0; font-size: var(--ib-text-xs); }

/* Comment pins: a full-viewport top-layer layer that takes pointer events only on its pins. */
.pin-layer[data-off] { display: none !important; }
.pin-layer {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  overflow: hidden;
  background: transparent;
  pointer-events: none;
}
.pin {
  position: absolute;
  top: 0;
  left: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 2px solid var(--ib-bg);
  border-radius: 999px 999px 999px 4px;
  background: var(--ib-accent);
  color: var(--ib-accent-fg);
  box-shadow: 0 2px 8px rgba(15, 20, 30, 0.25);
  min-height: 0;
  pointer-events: auto;
  cursor: pointer;
}
/* The pin draws at 22px; its hit area reaches 28px. */
.pin::before { content: ""; position: absolute; inset: -5px; border-radius: 999px; }
/* A draft's pin: neutral and dashed, so drafts and sent threads tell apart at a glance. */
.pin.draft-pin { background: var(--ib-bg); color: var(--ib-fg2); border: 2px dashed var(--ib-fg2); }
button.pin.draft-pin:hover:not(:disabled):not(.primary):not([aria-pressed="true"]) { background: var(--ib-hover); color: var(--ib-fg); filter: none; }
/* The general button hover colour never applies to a pin: it keeps its accent fill and brightens. */
button.pin:not(.draft-pin):hover:not(:disabled):not(.primary):not([aria-pressed="true"]) { background: var(--ib-accent); filter: brightness(1.1); }
button.pin[data-progress="sent"] { background: var(--ib-bg); color: var(--ib-fg2); border-color: var(--ib-fg2); }
button.pin[data-progress="sent"]:hover:not(:disabled):not(.primary):not([aria-pressed="true"]) { background: var(--ib-hover); filter: none; }
.pin .glyph { width: var(--ib-icon-xs); height: var(--ib-icon-xs); }
.pin-count {
  position: absolute;
  top: -7px;
  right: -8px;
  min-width: 15px;
  padding: 0 3px;
  border-radius: 999px;
  background: var(--ib-fg);
  color: var(--ib-bg);
  font-size: var(--ib-text-2xs);
  line-height: 15px;
  text-align: center;
}
.thread[data-revealed] details { border-color: var(--ib-accent); box-shadow: 0 0 0 3px var(--ib-accent-soft); }

.filters { display: flex; flex-wrap: wrap; gap: 4px; margin: 0 0 8px; }
.chip { border-radius: 999px; padding: 2px 10px; font-size: var(--ib-text-xs); }
.chip-count { margin-left: 5px; color: var(--ib-muted); font-variant-numeric: tabular-nums; }
.chip[aria-pressed="true"] .chip-count { color: inherit; opacity: 0.8; }

/* The inbox: filters and the selection row stay put; the threads scroll below them. */
.inbox { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.bulk { display: flex; align-items: center; gap: 6px; min-height: 30px; margin: 0 0 6px; }
.bulk-text { font-size: var(--ib-text-xs); color: var(--ib-muted); font-variant-numeric: tabular-nums; }
.inbox[data-selecting] .bulk-text { color: var(--ib-fg); font-weight: 500; }
.bulk-actions { display: flex; align-items: center; gap: 2px; margin-left: auto; }
.inbox[data-busy] .bulk-actions, .inbox[data-busy] .thread-actions { opacity: 0.6; }
.threads-scroller {
  flex: 1;
  min-height: 0;
  overflow: auto;
  scrollbar-gutter: stable;
  /* 5px of room on the left keeps the checkbox labels' hit areas inside the scroller, which clips. */
  margin: 0 -8px 0 -5px;
  padding: 0 8px 12px 5px;
  overscroll-behavior: contain;
}
.threads-scroller .empty { margin: 16px 0 0; text-align: center; }
.older { margin: 8px 0 0; font-size: var(--ib-text-xs); text-align: center; }
button.more { display: block; width: 100%; margin-top: 8px; padding: 5px 8px; font-size: var(--ib-text-xs); color: var(--ib-fg2); }
.inbox-error { margin: 0 0 6px; color: var(--ib-danger-text); font-size: var(--ib-text-xs); overflow-wrap: anywhere; }
.undo {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 6px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--ib-tip-bg);
  color: var(--ib-tip-fg);
  font-size: var(--ib-text-xs);
}
.undo button.link { color: var(--ib-tip-fg); margin-left: auto; }

/* A checkbox in a gutter before each thread: shown on hover, on focus and while anything is selected. */
.thread-gutter { flex: none; display: flex; justify-content: center; width: 18px; }
/* The gutter is the checkbox's label: 18px in the layout, a 28px hit area around the 14px box. */
label.thread-gutter { width: var(--ib-hit); min-height: var(--ib-hit); margin: -5px; padding: 5px; cursor: pointer; }
.thread-check { width: 14px; height: 14px; margin: 0; accent-color: var(--ib-accent); cursor: pointer; }
.thread .thread-check { opacity: 0; transition: opacity 100ms ease; }
.thread:hover .thread-check, .thread .thread-check:focus-visible, .thread .thread-check:checked,
.inbox[data-selecting] .thread .thread-check { opacity: 1; }
.thread { display: flex; align-items: flex-start; gap: 5px; }
.thread .thread-gutter { padding-top: 16px; }
.thread details { flex: 1; min-width: 0; }
.threads[data-dragging] { user-select: none; }
.thread[data-selected] details { border-color: var(--ib-accent); background: color-mix(in srgb, var(--ib-accent-soft) 55%, var(--ib-surface)); }

.icon.action { min-height: var(--ib-hit); padding: 2px 8px; gap: 5px; font-size: var(--ib-text-xs); color: var(--ib-fg2); }
.icon.action .glyph { width: var(--ib-icon-sm); height: var(--ib-icon-sm); }
.icon.action:hover:not(:disabled) { color: var(--ib-fg); }
.icon.action.danger { color: var(--ib-danger-text); }
.bulk-actions .icon { min-height: var(--ib-hit); padding: 4px 7px; }
.thread-actions { display: flex; flex-wrap: wrap; gap: 2px; margin: 2px -4px 0; padding-top: 6px; border-top: 1px solid var(--ib-border); }

.threads, .drafts { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.thread details { border: 1px solid var(--ib-border); border-radius: 8px; background: var(--ib-surface); }
.thread summary {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  cursor: pointer;
  list-style: none;
  border-radius: 8px;
}
.thread summary::-webkit-details-marker { display: none; }
.thread-head { display: flex; align-items: center; gap: 6px; }
/* Long comments wrap rather than being cut at the panel's edge; closed threads show the first three lines. */
.thread-text {
  min-width: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
}
.thread details[open] .thread-text { display: block; -webkit-line-clamp: none; overflow: visible; }
.thread-count { margin-left: auto; color: var(--ib-muted); font-size: var(--ib-text-xs); white-space: nowrap; }
.thread-body { padding: 0 10px 8px; display: grid; gap: 8px; }
.thread-reply { display: grid; gap: 6px; }
.thread-reply .composer-text { min-height: 3em; }
.thread[data-replying] .thread-reply { opacity: 0.6; }
.thread-content { display: grid; gap: 6px; }
.thread-meta, .thread-delivery { margin: 0; font-size: var(--ib-text-xs); overflow-wrap: anywhere; }
.replies { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.reply { margin: 0; padding: 6px 8px; border-radius: 6px; background: var(--ib-bg); border: 1px solid var(--ib-border); min-width: 0; }
.reply[data-author="agent"] { border-left: 3px solid var(--ib-accent); }
.reply-author { display: block; font-size: var(--ib-text-xs); font-weight: 500; color: var(--ib-muted); }
.reply-text { margin: 2px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.badge {
  flex: none;
  font-size: var(--ib-text-xs);
  font-weight: 500;
  padding: 0 7px;
  border-radius: 999px;
  background: var(--ib-border);
  color: var(--ib-fg);
}
.badge[data-status="working"] { background: var(--ib-warn); color: var(--ib-warn-fg); }
.badge[data-status="needs-info"] { background: var(--ib-danger); color: var(--ib-on-status); }
/* The built-in agent finished a turn: the thread waits on the user, and nothing is wrong. */
.badge[data-status="needs-info"][data-agent-replied] { background: var(--ib-accent); color: var(--ib-accent-fg); }
.badge[data-status="done"], .badge[data-status="resolved"] { background: var(--ib-success); color: var(--ib-on-status); }
.badge[data-status="archived"] { background: var(--ib-hover); color: var(--ib-muted); }

.draft {
  display: flex;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--ib-border);
  border-radius: 8px;
  background: var(--ib-surface);
}
.draft[data-state="failed"] { border-color: var(--ib-danger); }
.draft[data-revealed] { border-color: var(--ib-fg2); border-style: dashed; box-shadow: 0 0 0 3px var(--ib-hover); }
.draft[data-state="sending"] { opacity: 0.7; }
.draft-index {
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--ib-warn);
  color: var(--ib-warn-fg);
  font-size: var(--ib-text-xs);
  font-weight: 500;
  line-height: 20px;
  text-align: center;
}
.draft-body { flex: 1; min-width: 0; display: grid; gap: 4px; }
.draft-target { margin: 0; font-size: var(--ib-text-xs); color: var(--ib-muted); overflow-wrap: anywhere; }
.draft-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.draft-actions { display: flex; gap: 6px; }
.draft-actions button { padding: 1px 8px; font-size: var(--ib-text-xs); }
.drafts-footer { margin-top: 10px; display: grid; gap: 6px; }
.empty { margin: 0; }

/* A text button that reads as a link. */
/* An inline link inside a sentence keeps the line's height. */
button.link {
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent !important;
  color: var(--ib-link);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.agent-hint { margin: 12px 0 0; padding-top: 10px; border-top: 1px solid var(--ib-border); font-size: var(--ib-text-xs); }

/* "Use with your agent". */
.agent-intro { margin: 0 0 10px; font-size: var(--ib-text-xs); }
.agent-tabs { display: flex; flex-wrap: wrap; gap: 4px; margin: 0 0 10px; }
.agent-tabs [aria-selected="true"] { background: var(--ib-accent-soft); border-color: transparent; color: var(--ib-fg); font-weight: 500; }
.agent-body { display: grid; gap: 12px; }
.agent-step { display: grid; gap: 4px; }
.agent-step-title { display: flex; align-items: center; gap: 6px; margin: 0; font-size: var(--ib-text-xs); font-weight: 500; }
.agent-step-number {
  flex: none;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--ib-hover);
  color: var(--ib-fg2);
  font-size: var(--ib-text-xs);
  line-height: 18px;
  text-align: center;
}
.agent-caption { margin: 0; font-size: var(--ib-text-xs); }
.agent-manual { display: grid; gap: 4px; padding-top: 10px; border-top: 1px solid var(--ib-border); }
.agent-manual summary { padding: 6px 0; cursor: pointer; font-size: var(--ib-text-xs); font-weight: 500; color: var(--ib-fg2); margin-bottom: 2px; }
.snippet {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 6px 6px 6px 10px;
  border: 1px solid var(--ib-border);
  border-radius: 8px;
  background: var(--ib-surface);
}
.snippet-text {
  flex: 1;
  min-width: 0;
  margin: 0;
  padding: 2px 0;
  font: var(--ib-text-xs)/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--ib-fg);
}
.snippet[data-kind="prompt"] .snippet-text { font-family: inherit; font-size: var(--ib-text-xs); }
.copy {
  flex: none;
  min-height: var(--ib-hit);
  padding: 2px 8px;
  border: 1px solid var(--ib-border);
  background: var(--ib-bg);
  font-size: var(--ib-text-xs);
  font-weight: 500;
}
/* The copy command's text area (only where the Clipboard API is missing), out of sight inside the shadow root. */
.copy-buffer { position: fixed; top: 0; left: 0; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.copy[data-copied] { color: var(--ib-success-text); border-color: var(--ib-success); }

/* The Dev sheet: presets first, then a section per group of the page's dev controls, then agents' runs. Sections are
   split by a hairline; each control's last outcome and who ran it sit on one line under it (beside it for actions). */
.dev { display: grid; gap: 0; }
.dev-groups { display: grid; gap: 0; }
.dev-section { display: grid; gap: 6px; padding: 12px 0; border-top: 1px solid var(--ib-border); }
.dev > .dev-section:first-of-type, .dev-groups > .dev-section:first-child { border-top: 0; padding-top: 0; }
.dev > .dev-section[data-role="dev-presets"]:not([hidden]) + .dev-groups > .dev-section:first-child { border-top: 1px solid var(--ib-border); padding-top: 12px; }
.dev-section .section-title { margin: 0; }
.dev-section-head { display: flex; align-items: baseline; gap: 6px; }
.dev-section-head > .section-title { min-width: 0; overflow-wrap: anywhere; }
.dev-section-count { flex: none; font-size: var(--ib-text-xs); color: var(--ib-muted); font-variant-numeric: tabular-nums; }
.dev-presets, .dev-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.dev .dev-presets button, .dev .dev-actions button, .dev-control[data-kind="action"] > button {
  min-height: var(--ib-hit); padding: 2px 10px; font-size: var(--ib-text-xs); font-weight: 500; }
.dev-control { position: relative; display: grid; gap: 3px; }
.dev-control > button { justify-self: start; }
/* In a group, actions sit two to a row as full-width buttons, each with its last outcome on one line under it;
   every other control, and the group's heading, spans the row. */
.dev-group { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 8px; }
.dev-group > :not(.dev-control[data-kind="action"]) { grid-column: 1 / -1; }
.dev-control[data-kind="action"] { align-content: start; gap: 2px; }
.dev-control[data-kind="action"] > button { justify-self: stretch; min-width: 0; overflow-wrap: anywhere; text-align: left; }
.dev-control[data-kind="action"] > .dev-meta { padding: 0 2px; }
.dev-control[data-kind="action"]:has(.dev-status[data-ok="false"]:not([hidden])) { grid-column: 1 / -1; }
/* The control that ran last, across the sheet: an accent rule at its edge (an accent outline on an action) and a
   "Last run" tag. */
.dev-control[data-latest]:not([data-kind="action"])::before { content: ""; position: absolute; left: -10px; top: 2px; bottom: 2px; width: 2px; border-radius: 2px; background: var(--ib-accent); }
.dev-control[data-latest][data-kind="action"] > button { border-color: var(--ib-accent); box-shadow: inset 2px 0 0 var(--ib-accent); }
.dev-meta { display: flex; align-items: baseline; flex-wrap: wrap; min-width: 0; gap: 0; font-size: var(--ib-text-xs); line-height: 1.4; }
.dev-meta > * { flex: none; }
.dev-latest { margin-right: 6px; padding: 0 5px; border-radius: 4px; background: var(--ib-accent-soft); color: var(--ib-fg); font-weight: 500; }
.dev-field { display: flex; align-items: center; gap: 8px; }
.dev-field > label, .dev-label { flex: 1; min-width: 0; font-weight: 500; }
.dev-field select { max-width: 60%; }
.dev-field input[type="number"] { flex: 0 1 8em; }
.dev-field input[type="datetime-local"], .dev-field input[type="number"], .dev-field input[type="date"] { min-width: 0; font: inherit; color: inherit;
  background: var(--ib-surface); border: 1px solid var(--ib-border); border-radius: 6px; padding: 3px 8px; min-height: var(--ib-hit); }
.dev-field input[aria-invalid="true"] { border-color: var(--ib-danger-text); }
.dev-bounded { display: grid; gap: 2px; }
.dev-bounds { margin: 0; font-size: var(--ib-text-xs); }
.dev-field input[type="datetime-local"] { flex: 1; min-width: 0; font: inherit; color: inherit; background: var(--ib-surface);
  border: 1px solid var(--ib-border); border-radius: 6px; padding: 3px 8px; min-height: var(--ib-hit); }
.dev-toggle { align-items: center; }
/* The dev clock: its label with Freeze (or Run on) and Reset, the clock with a dot for its state, presets, then Move. */
.dev-time { display: grid; gap: 6px; }
.dev-time-head { flex-wrap: wrap; }
.dev-time-head > .dev-label { overflow-wrap: anywhere; }
.dev-time-head .dev-actions { flex: none; }
.dev-time > .dev-value { display: flex; align-items: center; gap: 6px; font-size: var(--ib-text-xs); color: var(--ib-fg); font-variant-numeric: tabular-nums; }
.dev-time > .dev-value::before { content: ""; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--ib-muted); }
.dev-time > .dev-value[data-state="real"]::before { background: var(--ib-success); }
.dev-time > .dev-value[data-state="moved"]::before { background: var(--ib-warn); }
.dev-time > .dev-value[data-state="frozen"]::before { background: var(--ib-accent); }
.dev-value { font: var(--ib-text-xs)/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; color: var(--ib-fg2); }
.dev-status { margin: 0; font-size: var(--ib-text-xs); color: var(--ib-success-text); overflow-wrap: anywhere; min-width: 0; }
/* Under a control, the result and who ran it share a line when they fit; either wraps within the cell when not. */
.dev-meta > .dev-status, .dev-meta > .dev-agent-mark { flex: 0 1 auto; min-width: 0; overflow-wrap: anywhere; }
.dev-status[data-ok="false"] { color: var(--ib-danger-text); white-space: normal; overflow-wrap: anywhere; }
.dev-status:not([hidden]) ~ .dev-agent-mark:not([hidden])::before { content: "·"; margin: 0 6px; color: var(--ib-muted); }
.dev-agent-mark[data-role="control-agent"] { color: var(--ib-fg2); font-weight: 500; }
/* Agents' runs, newest first: the control, who ran it and when on one line, the outcome under it. */
.dev-agent-runs { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.dev-agent-run { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 8px; font-size: var(--ib-text-xs); }
.dev-agent-run > .dev-label { min-width: 0; overflow-wrap: anywhere; }
.dev-agent-run > [data-role="agent-run-by"] { grid-column: 1; grid-row: 2; min-width: 0; overflow-wrap: anywhere; }
.dev-agent-run > time { grid-column: 2; grid-row: 1; font-variant-numeric: tabular-nums; }
.dev-agent-run > .dev-status { grid-column: 1 / -1; }
/* The presets' outcome, under their buttons. */
.dev-section[data-role="dev-presets"] > .dev-status { white-space: normal; }

/* The settings sheet. */
.settings { display: grid; gap: 16px; }
.settings-status { margin: 0; padding: 6px 10px; border-radius: 8px; background: var(--ib-surface); border: 1px solid var(--ib-border); font-size: var(--ib-text-xs); }
.settings-section { display: grid; gap: 8px; padding-bottom: 16px; border-bottom: 1px solid var(--ib-border); }
.settings-section:last-child { border-bottom: 0; padding-bottom: 0; }
.settings-section .section-title { margin: 0; }
.settings-group { display: grid; gap: 8px; }
.settings-line { margin: 0; }
.settings-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.settings-packages { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
.settings-package { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: baseline; gap: 10px; font-size: var(--ib-text-xs); }
.settings-package code { font: var(--ib-text-xs)/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
.settings-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.settings-label { font-weight: 500; }
.settings-choice { margin-right: 0; }
.settings-toggle { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 10px; min-height: var(--ib-hit); cursor: pointer; }
.settings-toggle input { width: 16px; height: 16px; margin: 2px 0 0; accent-color: var(--ib-accent); cursor: pointer; }
.settings-toggle > span { display: grid; gap: 2px; }
.settings-detail { font-size: var(--ib-text-xs); }
.settings-confirm { display: grid; gap: 8px; padding: 10px 12px; border: 1px solid var(--ib-danger); border-radius: 8px; background: var(--ib-surface); }
.settings-confirm p { margin: 0; }
button.danger { color: var(--ib-danger-text); border-color: color-mix(in srgb, var(--ib-danger) 55%, var(--ib-border)); }

/* The composer: a popover anchored next to the picked element. */
.composer {
  position: fixed;
  inset: auto;
  top: 0;
  left: 0;
  z-index: 2147483647;
  display: grid;
  gap: 6px;
  width: min(340px, calc(100vw - 2 * var(--ib-margin)));
  height: auto;
  /* Never taller than the viewport, so its buttons stay reachable; it scrolls instead. */
  max-height: calc(100vh - 2 * var(--ib-margin));
  margin: 0;
  padding: 10px;
  overflow: auto;
  color: var(--ib-fg);
  background: var(--ib-bg);
  border: 1px solid var(--ib-border);
  border-radius: 10px;
  box-shadow: var(--ib-shadow);
  pointer-events: auto;
}
.composer .section-title { margin: 0; }
.composer-target { margin: 0; color: var(--ib-muted); overflow-wrap: anywhere; cursor: help; }
.composer-text {
  font: inherit;
  color: inherit;
  width: 100%;
  min-height: 4.5em;
  margin: 0;
  padding: 6px 8px;
  resize: vertical;
  background: var(--ib-bg);
  border: 1px solid var(--ib-border);
  border-radius: 6px;
}
.composer-hint { margin: 0; font-size: var(--ib-text-xs); }
.composer-evidence { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; font-size: var(--ib-text-xs); }
.composer-evidence input { margin: 0; accent-color: var(--ib-accent); }
.draft-evidence { margin: 0; font-size: var(--ib-text-xs); }
.draft-missing { margin: 0; font-size: var(--ib-text-xs); color: var(--ib-warn); }
.composer-error { margin: 0; color: var(--ib-danger-text); overflow-wrap: anywhere; }
.composer-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }

/* The built-in agent's elements (from @devroll/iteration) take the bar's colours, type and radii. */
devroll-chat, devroll-thread-list, devroll-agent-homes {
  --devroll-bg: var(--ib-bg);
  --devroll-surface: var(--ib-surface);
  --devroll-raised: var(--ib-bg);
  --devroll-border: var(--ib-border);
  --devroll-text: var(--ib-fg);
  --devroll-text-muted: var(--ib-muted);
  --devroll-accent: var(--ib-accent);
  --devroll-accent-text: var(--ib-accent-fg);
  --devroll-accent-fg: var(--ib-link);
  --devroll-accent-soft: var(--ib-accent-soft);
  --devroll-danger: var(--ib-danger-text);
  --devroll-success: var(--ib-success-text);
  --devroll-shadow: var(--ib-shadow);
  --devroll-radius: 6px;
  --devroll-radius-lg: 8px;
  --devroll-font: inherit;
}
/* "Ask agent" ends the row of a thread's actions, under the same rule. With it the row holds four actions, which do
   not fit the sheet with all their names: Delete keeps its icon (its name stays for assistive technology and in its
   tip), so the row stays on one line. A sheet too narrow even for that wraps the actions under one another. */
.thread-body:has(> .thread-ask:not([hidden])) { grid-template-columns: minmax(0, 1fr) auto; column-gap: 0; }
.thread-body > * { grid-column: 1 / -1; }
.thread-body:has(> .thread-ask:not([hidden])) > .thread-actions { grid-column: 1; margin-right: 0; }
.thread-body:has(> .thread-ask:not([hidden])) > .thread-actions .danger > span {
  position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap;
}
.thread-body:has(> .thread-ask:not([hidden])) > .thread-actions .danger { position: relative; padding-inline: 6px; }
.icon.action.ask-agent { white-space: nowrap; }
.icon.action.ask-agent:disabled { opacity: 0.55; cursor: not-allowed; }
.thread-body > .thread-ask { grid-column: 2; display: flex; align-items: flex-start; margin: 2px -4px 0 0; padding: 6px 0 0 4px; border-top: 1px solid var(--ib-border); }
.icon.action.ask-agent:not([aria-pressed="true"]) { color: var(--ib-link); }
.icon.action.ask-agent[aria-pressed="true"] { background: var(--ib-accent); color: var(--ib-accent-fg); filter: none; }
.agent-note { margin: 0; font-size: var(--ib-text-xs); overflow-wrap: anywhere; }
/* A thread's chat grows with its messages up to a cap, then scrolls inside. */
.thread-agent { border: 1px solid var(--ib-border); border-radius: 8px; background: var(--ib-bg); }
/* Not clipped: the agent picker opens over the row. */
.thread-agent .thread-chat { height: auto; max-height: min(460px, 60vh); border-radius: 8px; }
/* The Chat sheet: its head stays put and the chat fills the rest, with its own scrolling. */
.panel[data-panel="chat"] .panel-body { display: flex; flex-direction: column; overflow: hidden; padding: 0; scrollbar-gutter: auto; }
.agent-chat { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.agent-head { display: flex; align-items: center; gap: 4px; padding: 8px 10px; border-bottom: 1px solid var(--ib-border); }
.agent-back { display: inline-flex; align-items: center; gap: 4px; border: 0; background: transparent; padding: 2px 6px; font-size: var(--ib-text-xs); color: var(--ib-fg2); }
.agent-back .glyph { width: var(--ib-icon-sm); height: var(--ib-icon-sm); transform: rotate(90deg); }
.agent-notice { margin: 0; padding: 14px; overflow-wrap: anywhere; }
.agent-body { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.agent-body > * { flex: 1; min-height: 0; }
.agent-body > :is(devroll-thread-list, devroll-agent-homes) { overflow: auto; padding: 10px 12px; }
.agent-body > devroll-thread-list::part(head) { display: none; }

`
  + PICKER_CSS;

let shared: CSSStyleSheet | null = null;

/** Gives `root` the bar's stylesheet: one constructed sheet shared by every bar, or a `<style>` element where unsupported. */
export function applyBarStyles(root: ShadowRoot): void {
  if ("adoptedStyleSheets" in root && typeof CSSStyleSheet === "function" && "replaceSync" in CSSStyleSheet.prototype) {
    if (!shared) {
      shared = new CSSStyleSheet();
      shared.replaceSync(BAR_CSS);
    }
    root.adoptedStyleSheets = [shared];
    return;
  }
  const style = document.createElement("style");
  style.textContent = BAR_CSS;
  root.append(style);
}
