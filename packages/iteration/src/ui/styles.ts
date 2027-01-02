/**
 * Stylesheets of the iteration elements, one per element, each adopted by that element's shadow root. A host restyles
 * them through the `--devroll-*` custom properties, which inherit into the shadow trees; the values below are the
 * defaults (the 21n iris scheme, light and dark).
 */
type Scheme = Readonly<Record<"bg" | "surface" | "border" | "text" | "text-muted" | "accent" | "accent-text" | "danger" | "success", string>>;

const LIGHT: Scheme = {
  bg: "hsl(0 0% 99%)", surface: "hsl(0 0% 96%)", border: "hsl(45 12% 87%)", text: "hsl(0 0% 20%)", "text-muted": "hsl(0 0% 42%)",
  accent: "hsl(239 55% 58%)", "accent-text": "hsl(0 0% 99%)", danger: "hsl(0 60% 48%)", success: "hsl(151 66% 28%)",
};
const DARK: Scheme = {
  bg: "hsl(228 26% 11%)", surface: "hsl(229 19% 16%)", border: "hsl(229 15% 26%)", text: "hsl(0 0% 93%)", "text-muted": "hsl(228 10% 68%)",
  accent: "hsl(239 84% 76%)", "accent-text": "hsl(228 26% 11%)", danger: "hsl(0 89% 71%)", success: "hsl(151 60% 55%)",
};

const tokens = (scheme: Scheme, colorScheme: string): string =>
  `${Object.entries(scheme).map(([name, value]) => `--_${name}: var(--devroll-${name}, ${value});`).join(" ")} color-scheme: ${colorScheme};`;

const BASE_CSS = String.raw`
:host {
  ${tokens(LIGHT, "light")}
  --_radius: var(--devroll-radius, 8px);
  --_radius-lg: var(--devroll-radius-lg, 12px);
  --_accent-fg: var(--devroll-accent-fg, var(--_accent));
  --_accent-soft: var(--devroll-accent-soft, color-mix(in srgb, var(--_accent) 14%, transparent));
  --_border-strong: var(--devroll-border-strong, color-mix(in srgb, var(--_text) 28%, var(--_border)));
  --_raised: var(--devroll-raised, var(--_bg));
  --_shadow: var(--devroll-shadow, 0 8px 28px rgb(0 0 0 / 0.18), 0 1px 3px rgb(0 0 0 / 0.12));
  --_mono: var(--devroll-mono, ui-monospace, "SF Mono", Menlo, Consolas, monospace);
  display: block;
  font-family: var(--devroll-font, inherit);
  font-size: 14px;
  line-height: 1.45;
  color: var(--_text);
}
:host([hidden]) { display: none; }
:host([data-theme="dark"]) { ${tokens(DARK, "dark")} }
@media (prefers-color-scheme: dark) {
  :host(:not([data-theme="light"])) { ${tokens(DARK, "dark")} }
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
p { margin: 0; }
button, input, select, textarea { font: inherit; color: inherit; }
button, select { cursor: pointer; }
button:disabled, select:disabled, input:disabled { cursor: default; opacity: 0.55; }
button {
  display: inline-flex; align-items: center; gap: 6px;
  min-height: 28px; padding: 0 10px;
  border: 1px solid var(--_border); border-radius: var(--_radius);
  background: var(--_bg);
}
button:hover:not(:disabled) { background: var(--_surface); }
button.primary { border-color: var(--_accent); background: var(--_accent); color: var(--_accent-text); }
button.primary:hover:not(:disabled) { background: var(--_accent); filter: brightness(1.08); }
button.danger { color: var(--_danger); }
.icon-button { justify-content: center; width: 28px; padding: 0; border-color: transparent; background: transparent; color: var(--_text-muted); }
.icon-button:hover:not(:disabled) { color: var(--_text); }
button.quiet { border-color: transparent; background: transparent; color: var(--_text-muted); font-size: 12px; padding: 0 6px; }
button.quiet:hover:not(:disabled) { color: var(--_text); }
.menu, .popover {
  position: absolute; z-index: 30;
  border: 1px solid var(--_border); border-radius: var(--_radius-lg);
  background: var(--_raised); box-shadow: var(--_shadow);
}
.menu { display: flex; flex-direction: column; gap: 2px; min-width: 200px; padding: 4px; }
.menu [role="menuitem"] {
  justify-content: flex-start; gap: 8px; width: 100%; min-height: 32px; padding: 6px 10px;
  border-color: transparent; background: transparent; text-align: left;
}
.menu [role="menuitem"]:hover:not(:disabled), .menu [role="menuitem"]:focus-visible { background: var(--_surface); }
.spin { animation: spin 0.9s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
input, select, textarea {
  min-height: 28px; padding: 3px 8px;
  border: 1px solid var(--_border); border-radius: var(--_radius);
  background: var(--_bg);
}
:is(button, input, select, textarea, summary):focus-visible { outline: 2px solid var(--_accent); outline-offset: 1px; }
.icon { flex: none; }
.muted { color: var(--_text-muted); }
.small { font-size: 12px; }
.mono { font-family: var(--_mono); font-size: 12px; }
.spacer { flex: 1; }
.row { display: flex; align-items: center; gap: 8px; }
.truncate { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agent-badge { display: inline-flex; vertical-align: middle; align-items: center; gap: 4px; min-width: 0; max-width: 100%; padding: 0 8px; border-radius: 999px; background: var(--_accent-soft); color: var(--_accent-fg); font-size: 12px; font-weight: 500; line-height: 20px; }
.agent-badge[data-side="outside"] { background: var(--_text); color: var(--_bg); }
.banner {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 6px 6px 10px;
  border: 1px solid var(--_danger); border-radius: var(--_radius);
  color: var(--_danger); font-size: 12px;
}
.banner > span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.warning { display: flex; gap: 6px; color: var(--_danger); font-size: 12px; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@keyframes blink { 50% { opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; }
}
`;

export const CHAT_CSS = `${BASE_CSS}${String.raw`
:host { display: flex; flex-direction: column; min-height: 0; height: 100%; background: var(--_bg); container-type: inline-size; }
.recipients { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); flex: none; gap: 4px; margin: 8px 12px 0; padding: 4px; border-radius: var(--_radius-lg); background: var(--_surface); }
.recipients button { justify-content: center; min-width: 0; min-height: 28px; padding: 0 6px; border-color: transparent; background: transparent; font-size: 13px; font-weight: 500; }
.recipients button:hover:not(:disabled) { background: var(--_bg); }
.recipients button[aria-pressed="true"] { background: var(--_accent-soft); color: var(--_accent-fg); opacity: 1; }
.recipients button[aria-pressed="true"]:last-child { background: var(--_text); color: var(--_raised); }
.recipient-lock, .presence { display: inline-flex; flex: none; align-items: center; }
.presence { gap: 4px; font-size: 12px; font-weight: 400; }
.presence-dot { width: 8px; height: 8px; border: 1.5px solid currentColor; border-radius: 50%; }
.presence[data-listening] .presence-dot { border-color: var(--_success); background: var(--_success); }
.messages { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 18px; padding: 16px 14px; scrollbar-width: thin; }
.messages:focus-visible { outline: 2px solid var(--_accent); outline-offset: -2px; }

.empty { margin-top: auto; display: flex; flex-direction: column; gap: 6px; padding: 8px 2px; }
.empty h2 { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.3; }
.starters { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; margin-top: 10px; }
.starter { max-width: 100%; min-height: 32px; padding: 5px 12px; border-radius: 999px; background: var(--_raised); text-align: left; }
.starter:hover:not(:disabled) { border-color: var(--_border-strong); }

.message { display: flex; flex-direction: column; gap: 6px; max-width: 100%; }
.message[data-author="user"] { align-self: flex-end; align-items: flex-end; max-width: 88%; }
.message[data-author="user"] .body {
  padding: 8px 12px; border: 1px solid var(--_border); border-radius: 14px 14px 4px 14px; background: var(--_surface);
}
.meta { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 12px; color: var(--_text-muted); }
.meta time { flex: none; }
:host([data-recipient]) .legacy-time { display: none; }
.receipt { display: inline-flex; align-self: flex-end; align-items: center; gap: 4px; margin-top: -4px; color: var(--_text-muted); font-size: 12px; line-height: 16px; white-space: nowrap; }
.receipt-mark { display: inline-flex; }
.receipt[data-read] .receipt-mark { color: var(--_accent-fg); }
.body { display: flex; flex-direction: column; gap: 8px; min-width: 0; max-width: 100%; overflow-wrap: anywhere; line-height: 1.55; }
.body p { white-space: pre-wrap; }
.body strong, .body .heading { font-weight: 600; }
.body ul, .body ol { display: flex; flex-direction: column; gap: 4px; margin: 0; padding-left: 20px; }
.body code { font-family: var(--_mono); font-size: 12px; padding: 1px 4px; border-radius: 4px; background: var(--_surface); }
.body pre { margin: 0; padding: 8px 10px; overflow-x: auto; border: 1px solid var(--_border); border-radius: var(--_radius); background: var(--_surface); }
.body pre code { padding: 0; background: none; white-space: pre; }
.message[data-author="user"] .body code { background: var(--_bg); }
.draft:has(.body:empty) { display: none; }
.draft[data-streaming] .body > :last-child::after {
  content: ""; display: inline-block; width: 7px; height: 1em; margin-left: 2px; vertical-align: text-bottom;
  background: var(--_accent); animation: blink 1s steps(1) infinite;
}
.chip {
  display: inline-flex; align-items: center; gap: 6px; max-width: 100%;
  padding: 2px 8px; border: 1px solid var(--_border); border-radius: 999px;
  font-family: var(--_mono); font-size: 12px; color: var(--_text-muted);
}
.marker { display: flex; align-items: center; gap: 10px; margin: -4px 0; font-size: 12px; line-height: 1.4; color: var(--_text-muted); text-align: center; }
.marker::before, .marker::after { content: ""; flex: 1; min-width: 12px; height: 1px; background: var(--_border); }
.marker > span { min-width: 0; max-width: 80%; overflow-wrap: anywhere; }
.marker time { white-space: nowrap; }
.thumbs { display: flex; flex-wrap: wrap; gap: 6px; }
.message[data-author="user"] .thumbs { justify-content: flex-end; }
.thumb { display: block; width: 96px; height: 64px; object-fit: contain; border: 1px solid var(--_border); border-radius: 6px; background: var(--_surface); }

.turn { display: flex; flex-direction: column; gap: 8px; }
.activity { font-size: 13px; color: var(--_text-muted); }
div.activity, .activity > summary { display: flex; align-items: center; gap: 8px; min-width: 0; min-height: 24px; }
.activity > summary { cursor: pointer; list-style: none; border-radius: 6px; }
.activity > summary::-webkit-details-marker { display: none; }
.activity > summary:hover { color: var(--_text); }
.activity > summary > .icon:last-child { transition: transform 120ms; }
.activity[open] > summary > .icon:last-child { transform: rotate(90deg); }
.activity .icon:first-child:not(:last-child) { color: var(--_accent-fg); animation: spin 0.9s linear infinite; }
.count { flex: none; padding: 0 6px; border-radius: 999px; background: var(--_surface); font-size: 11px; font-variant-numeric: tabular-nums; }
/* Room after the pill for a second digit (one digit is 0.6em wide), so the arrow stays where it is from 9 to 10. */
.count.one-digit { margin-right: 0.6em; }
.tools { display: flex; flex-direction: column; gap: 4px; margin: 6px 0 0; padding: 0 0 0 10px; border-left: 1px solid var(--_border); list-style: none; font-size: 12px; color: var(--_text-muted); }
.tools li { display: flex; align-items: center; gap: 6px; min-width: 0; }
.tools li .icon { width: 14px; height: 14px; }
.tools li[data-state="running"] .icon { animation: spin 0.9s linear infinite; }
.tools li[data-state="done"] .icon { color: var(--_success); }
.tools li[data-state="failed"] { color: var(--_danger); }
.tool-name { flex: none; color: var(--_text); }
.tools li[data-state="failed"] .tool-name { color: inherit; }

.approval {
  display: flex; flex-direction: column; gap: 8px; padding: 12px;
  border: 1px solid var(--_accent); border-radius: var(--_radius-lg); background: var(--_accent-soft);
}
.approval-title { display: flex; align-items: center; gap: 8px; font-weight: 600; }
.approval-title .icon { color: var(--_accent-fg); }
.approval .summary {
  margin: 0; max-height: 168px; overflow: auto; padding: 8px 10px;
  border: 1px solid var(--_border); border-radius: var(--_radius); background: var(--_bg);
  font-family: var(--_mono); font-size: 12px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere;
}
.approval .summary:focus-visible { outline: 2px solid var(--_accent); outline-offset: 1px; }
.approval button { min-height: 32px; padding: 0 14px; }

.notice { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--_text-muted); }
.notice[data-failed] { color: var(--_danger); }
.turn-actions { display: flex; flex-wrap: wrap; align-items: center; margin-top: -10px; }
.turn-actions .quiet { margin-left: -6px; }
/* What an undo left alone sits on a line of its own under "Undo", with the action that takes it too. */
.undo-result { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 10px; flex-basis: 100%; font-size: 12px; color: var(--_text-muted); }
.paths {
  margin: 0; padding: 6px 8px; max-height: 132px; overflow: auto; list-style: none;
  border: 1px solid var(--_border); border-radius: var(--_radius); background: var(--_surface);
}
.paths:focus-visible { outline: 2px solid var(--_accent); outline-offset: 1px; }
.paths li { overflow-wrap: anywhere; }
.confirm { display: flex; flex-direction: column; gap: 8px; width: 100%; padding: 10px 12px; border: 1px solid var(--_border); border-radius: var(--_radius-lg); font-size: 13px; }

.footer { display: flex; flex-direction: column; gap: 8px; padding: 4px 12px 12px; }
.status { font-size: 12px; color: var(--_text-muted); }
.status:empty { display: none; }
.route-status { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 8px; font-size: 12px; overflow-wrap: anywhere; }
.route-status > span { min-width: 0; max-width: 100%; }
.route-status button { max-width: 100%; text-align: start; }
.composer {
  position: relative; display: flex; flex-direction: column;
  border: 1px solid var(--_border-strong); border-radius: var(--_radius-lg); background: var(--_raised);
  transition: border-color 120ms, box-shadow 120ms;
}
.composer:focus-within { border-color: var(--_accent); box-shadow: 0 0 0 3px var(--_accent-soft); }
.pending {
  display: flex; align-items: center; gap: 8px; min-width: 0; margin: 8px 8px 0; padding: 4px 4px 4px 6px;
  border: 1px solid var(--_border); border-radius: var(--_radius); background: var(--_surface); color: var(--_text-muted);
}
.pending .thumb { flex: none; width: 44px; height: 30px; background: var(--_bg); }
.pending [data-role="pending-label"] { flex: 1; color: var(--_text); }
textarea {
  display: block; width: 100%; min-height: 79px; padding: 12px 14px 4px;
  border: 0; border-radius: var(--_radius-lg); background: transparent; resize: none; overflow-y: hidden;
  font-size: 14px; line-height: 21px;
}
textarea::placeholder { color: var(--_text-muted); opacity: 1; }
textarea:focus-visible { outline: none; }
.toolbar { display: flex; align-items: center; gap: 6px; min-width: 0; padding: 6px 8px 8px; }
devroll-agent-picker { flex: 0 1 auto; min-width: 0; position: static; }
.send-group { flex: none; display: inline-flex; }
.send-group button, .stop { min-height: 32px; }
.send { padding: 0 12px 0 10px; border-radius: var(--_radius) 0 0 var(--_radius); }
:host([data-recipient]) .send { border-radius: var(--_radius); }
:host([data-recipient="outside"]) .send:not(:disabled) { border-color: var(--_text); background: var(--_text); color: var(--_bg); }
.send-group:not([data-ready]) .send-more:not(:disabled) { opacity: 0.55; }
.send-more { justify-content: center; width: 26px; padding: 0; border-radius: 0 var(--_radius) var(--_radius) 0; margin-left: 1px; }
.stop { flex: none; border-color: var(--_border-strong); }
.composer > .menu { right: 0; bottom: calc(100% + 6px); width: min(100%, 300px); }
.composer > .menu [role="menuitem"] { flex-direction: column; align-items: flex-start; gap: 0; }
@container (max-width: 359px) {
  .send-label { display: none; }
  .send { padding: 0 9px; }
}
`}`;

export const THREAD_LIST_CSS = `${BASE_CSS}${String.raw`
:host { background: var(--_bg); }
.head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--_border); }
.head h2 { flex: 1; margin: 0; font-size: 14px; font-weight: 500; }
ul { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 6px; list-style: none; }
li { position: relative; display: flex; align-items: center; border-radius: var(--_radius); }
li:hover, li[data-menu-open] { background: var(--_surface); }
li[data-selected] { background: var(--_accent-soft); }
.open {
  flex: 1; min-width: 0; display: grid; grid-template-columns: 16px minmax(0, 1fr) auto; align-items: center; gap: 2px 8px;
  min-height: 44px; padding: 8px 10px 8px 8px; border-color: transparent; background: transparent; text-align: left;
}
.open:hover:not(:disabled) { background: transparent; }
.dot { grid-column: 1; display: grid; place-items: center; width: 16px; height: 16px; color: var(--_text-muted); }
.dot:empty::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
.dot[data-status="open"] { color: var(--_accent); }
.dot[data-status="working"] { color: var(--_accent-fg); animation: spin 0.9s linear infinite; }
.dot[data-status="needs-info"] { color: var(--_danger); }
.dot[data-status="done"] { color: var(--_success); }
.dot[data-status="archived"]::before { background: transparent; border: 1.5px solid currentColor; }
.open .title { grid-column: 2; }
li[data-selected] .title { font-weight: 500; }
.open time { grid-column: 3; font-size: 12px; color: var(--_text-muted); font-variant-numeric: tabular-nums; }
.second { grid-column: 2 / -1; display: flex; align-items: center; gap: 8px; min-width: 0; font-size: 12px; color: var(--_text-muted); }
.anchor { flex: 1; font-family: var(--_mono); }
.running { flex: none; margin-left: auto; color: var(--_accent-fg); }
.more { position: absolute; top: 6px; right: 6px; opacity: 0; background: var(--_raised); border-color: var(--_border); color: var(--_text); }
li:hover .more, li:focus-within .more, li[data-menu-open] .more { opacity: 1; }
li:hover time, li:focus-within time, li[data-menu-open] time { visibility: hidden; }
@media (hover: none) {
  .more { opacity: 1; position: static; margin-right: 6px; }
  li time { visibility: visible !important; }
}
.menu { position: fixed; min-width: 168px; }
.menu .danger { color: var(--_danger); }
.confirm { display: flex; align-items: center; gap: 6px; padding: 0 8px 0 6px; font-size: 12px; }
.empty { padding: 16px 12px; }
.banner { margin: 8px; }
`}`;

export const AGENT_PICKER_CSS = `${BASE_CSS}${String.raw`
:host { display: inline-block; position: relative; max-width: 100%; }
.pill {
  max-width: 100%; min-height: 30px; padding: 0 8px; gap: 6px;
  border-color: transparent; background: transparent; color: var(--_text-muted); font-size: 13px;
}
.pill:hover:not(:disabled), .pill[aria-expanded="true"] { background: var(--_surface); color: var(--_text); }
.pill > * { flex: none; }
.pill > .truncate { flex: 0 1 auto; }
.pill-icon, .pill-lock { display: inline-flex; }
.pill[data-empty] { border-color: var(--_accent); background: var(--_accent-soft); color: var(--_accent-fg); font-weight: 500; }
.pill[data-warning] .pill-icon { color: var(--_danger); }
.pill-usage { padding-left: 6px; border-left: 1px solid var(--_border); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.session-box { display: flex; flex-direction: column; gap: 4px; margin-top: 6px; padding-top: 4px; border-top: 1px solid var(--_border); }
.session { display: grid; grid-template-columns: auto 1fr; gap: 2px 12px; margin: 0; font-size: 12px; }
.session dt { color: var(--_text-muted); font-variant-numeric: tabular-nums; }
.session dd { margin: 0; min-width: 0; overflow-wrap: anywhere; text-align: right; font-variant-numeric: tabular-nums; }
.popover {
  top: calc(100% + 6px); left: 0; width: min(340px, 92vw); max-height: min(80vh, 600px); overflow-y: auto;
  display: flex; flex-direction: column; gap: 4px; padding: 10px;
}
:host([placement="top"]) .popover { top: auto; bottom: calc(100% + 6px); right: 0; width: auto; }
.section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 24px; margin-top: 6px; }
.section-head:first-of-type { margin-top: 0; }
.label { font-size: 12px; font-weight: 500; color: var(--_text-muted); }
.link { min-height: 24px; padding: 0 4px; border-color: transparent; background: transparent; color: var(--_accent-fg); font-size: 12px; }
.link:hover:not(:disabled) { background: transparent; text-decoration: underline; }
.homes { display: flex; flex-direction: column; gap: 2px; }
.group-label { display: flex; align-items: center; gap: 6px; padding: 4px 8px 0; font-size: 11px; color: var(--_text-muted); }
.homes .choice {
  justify-content: flex-start; align-items: center; gap: 8px; width: 100%; min-height: 38px; padding: 4px 8px;
  border-color: transparent; background: transparent; text-align: left;
}
.homes .choice:hover:not(:disabled) { background: var(--_surface); }
.homes .choice[aria-pressed="true"] { background: var(--_accent-soft); }
.tick { flex: none; display: inline-flex; width: 16px; color: var(--_accent-fg); }
.choice:not([aria-pressed="true"]) .tick > * { visibility: hidden; }
.home-text { display: flex; flex-direction: column; min-width: 0; }
.home-label { font-weight: 500; }
.home-facts { font-size: 12px; color: var(--_text-muted); }
.home-facts[data-state="bad"] { color: var(--_danger); }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chips .choice { min-height: 28px; padding: 0 10px; border-radius: 999px; font-size: 13px; }
.chips .choice[aria-pressed="true"], .segments .choice[aria-pressed="true"] { border-color: var(--_accent); background: var(--_accent-soft); color: var(--_accent-fg); font-weight: 500; }
.model { width: 100%; margin-top: 6px; min-height: 32px; font-family: var(--_mono); font-size: 12px; }
.segments { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.segments .choice { justify-content: center; min-height: 32px; }
.note { margin-top: 4px; font-size: 12px; color: var(--_text-muted); }
.warning { margin-bottom: 4px; }
`}`;

export const AGENT_HOMES_CSS = `${BASE_CSS}${String.raw`
:host { background: var(--_bg); }
.head { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 0 0 12px; }
.head h2 { flex: 1; margin: 0; font-size: 14px; font-weight: 600; }
.groups { display: flex; flex-direction: column; gap: 16px; }
section { display: flex; flex-direction: column; gap: 8px; }
section h3 { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 13px; font-weight: 600; }
.count { font-size: 12px; font-weight: 400; font-variant-numeric: tabular-nums; color: var(--_text-muted); }
ul { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
li {
  display: flex; flex-direction: column; gap: 6px; padding: 10px 12px;
  border: 1px solid var(--_border); border-radius: var(--_radius-lg); background: var(--_raised);
}
li[data-default] { border-color: var(--_accent); }
.row { min-width: 0; min-height: 28px; flex-wrap: wrap; gap: 4px 8px; }
.name { font-weight: 500; }
.badge { flex: none; padding: 1px 8px; border-radius: 999px; background: var(--_accent-soft); color: var(--_accent-fg); font-size: 11px; font-weight: 500; }
.directory { font-family: var(--_mono); font-size: 12px; color: var(--_text-muted); overflow-wrap: anywhere; }
.facts { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 12px; }
.status { display: inline-flex; align-items: center; gap: 6px; min-width: 0; overflow-wrap: anywhere; }
.dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--_text-muted); }
.status[data-state="good"] .dot { background: var(--_success); }
.status[data-state="bad"] .dot { background: var(--_danger); }
.status[data-state="unknown"] { color: var(--_text-muted); }
.status[data-state="unknown"] .dot { background: transparent; border: 1.5px solid currentColor; }
.help, .confirm { display: flex; flex-direction: column; gap: 6px; margin-top: 2px; padding: 8px 10px; border-radius: var(--_radius); background: var(--_surface); font-size: 12px; }
.command { display: flex; align-items: center; gap: 8px; padding: 4px 4px 4px 8px; border: 1px solid var(--_border); border-radius: var(--_radius); background: var(--_bg); }
.command code { flex: 1; min-width: 0; font-family: var(--_mono); font-size: 12px; overflow-wrap: anywhere; user-select: all; }
.command .quiet { flex: none; min-height: 24px; }
form.add {
  display: grid; grid-template-columns: auto 1fr; gap: 8px 10px; align-items: center; margin-bottom: 16px; padding: 12px;
  border: 1px solid var(--_border-strong); border-radius: var(--_radius-lg); background: var(--_raised);
}
form.add h3 { grid-column: 1 / -1; margin: 0; font-size: 14px; font-weight: 600; }
form.add label { font-size: 12px; color: var(--_text-muted); }
form.add input { min-height: 32px; min-width: 0; }
.hint { grid-column: 1 / -1; font-size: 12px; color: var(--_text-muted); }
.hint code { font-family: var(--_mono); }
#add-hint { grid-column: 2; }
.segments { grid-column: 1 / -1; display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.segments .choice { justify-content: center; min-height: 32px; }
.segments .choice[aria-pressed="true"] { border-color: var(--_accent); background: var(--_accent-soft); color: var(--_accent-fg); font-weight: 500; }
form.add .actions { grid-column: 1 / -1; display: flex; justify-content: flex-end; gap: 8px; }
.banner { margin: 0 0 12px; }
.empty { padding: 8px 0; }
`}`;
