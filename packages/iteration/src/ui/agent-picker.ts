import type { AgentChoice, AgentDescription, AgentHomeStatus, PermissionPreset, SessionInfo, UsageFigures } from "../protocol.js";
import type { IterationState } from "../client/index.js";
import { agentDescription, agentIcon, agentKinds, agentName, attachPopover, h, icon, IterationElement, smallIcon } from "./dom.js";
import { AGENT_PICKER_CSS } from "./styles.js";

const PERMISSIONS: ReadonlyArray<{ value: PermissionPreset; label: string; note: string }> = [
  { value: "edit", label: "Can edit", note: "Edits files in the project and asks before anything else." },
  { value: "read-only", label: "Read-only", note: "Reads the project but cannot change it." },
];
const CODEX_NOTE = "Codex sets its sandbox when a thread starts, so this applies to new threads only.";
/** What a change that cannot go on with the agent's conversation does instead. */
export const NEW_SESSION_NOTE = "Starts a new session. Earlier messages will be passed along as text.";
const newSessionNote = (what: string): string => `${what} ${NEW_SESSION_NOTE.charAt(0).toLowerCase()}${NEW_SESSION_NOTE.slice(1)}`;
const USAGE_NOTE = "Tokens add up over every step of a turn, so they are more than the conversation's size.";

/**
 * The models offered for the agents every daemon has, besides the default and a custom name, with a daemon that does
 * not list models itself. A daemon's own list comes first, and a host that knows better sets `modelSuggestions`.
 */
export const MODEL_SUGGESTIONS: Readonly<Record<"claude-code" | "codex", readonly string[]>> = {
  "claude-code": ["opus", "sonnet", "haiku"],
  codex: [],
};

/** What stops `home` from running a turn, or null. */
export function homeProblem(home: AgentHomeStatus): string | null {
  if (home.adapterLoaded === false) return "not available: its adapter is not loaded";
  if (!home.installed) return "not installed";
  if (!home.meetsVersionFloor) return "needs an update";
  if (home.signedIn === false) return "not signed in";
  return null;
}

/** The home a choice names. A null `homeId` is the agent's default home, the one with no directory. */
export function homeOfChoice(homes: readonly AgentHomeStatus[], choice: AgentChoice): AgentHomeStatus | undefined {
  return homes.find((home) => home.agent === choice.agent && (choice.homeId === null ? home.directory === null : home.id === choice.homeId));
}

/**
 * The permission presets an agent offers, in the order they are shown. A daemon that does not say what its agents
 * offer is taken to offer both.
 */
export function permissionsOf(agents: readonly AgentDescription[] | undefined, kind: string): readonly PermissionPreset[] {
  const offered = agentDescription(agents, kind)?.permissions;
  const presets = PERMISSIONS.map(({ value }) => value);
  return offered ? presets.filter((preset) => offered.includes(preset)) : presets;
}

/** `wanted` when the agent offers it, else the first preset it offers. */
function offeredPermission(agents: readonly AgentDescription[] | undefined, kind: string, wanted: PermissionPreset): PermissionPreset {
  const offered = permissionsOf(agents, kind);
  return offered.includes(wanted) ? wanted : offered[0] ?? wanted;
}

/**
 * The first home that can run a turn, as a choice with the CLI's default model and the `edit` preset, or the preset
 * its agent offers instead when `agents` (what the daemon says about its agents) names none to edit with.
 */
export function firstUsableChoice(homes: readonly AgentHomeStatus[], agents?: readonly AgentDescription[]): AgentChoice | null {
  const home = homes.find((candidate) => homeProblem(candidate) === null);
  return home ? { agent: home.agent, homeId: homeIdOf(home), model: null, permission: offeredPermission(agents, home.agent, "edit") } : null;
}

/**
 * The agent that gets a new message, one for a thread that names none: the default the user saved, else the first home
 * that can run a turn. Null when there is none. Until the client's `connection` leaves "loading" the answer may change.
 */
export function agentForNewMessage(state: Pick<IterationState, "defaults" | "homes" | "agents"> | null | undefined): AgentChoice | null {
  return state?.defaults?.agent ?? firstUsableChoice(state?.homes ?? [], state?.agents);
}

function homeIdOf(home: AgentHomeStatus): string | null {
  return home.directory === null ? null : home.id;
}

/**
 * Whether changing a thread that is under way from `current` to `next` starts a new agent session, which gets the
 * earlier messages as text. Another agent or home always does; for a model or permission change the daemon says, per
 * home, what its agent keeps. Null when the daemon does not say.
 */
export function startsNewSession(homes: readonly AgentHomeStatus[], current: AgentChoice, next: AgentChoice): boolean | null {
  const home = homeOfChoice(homes, next);
  // A home that is not listed is told apart by the id the choice names.
  if (current.agent !== next.agent || (homeOfChoice(homes, current)?.id ?? current.homeId) !== (home?.id ?? next.homeId)) return true;
  const keeps = home?.sessionKeeps;
  const model = current.model !== next.model;
  const permission = current.permission !== next.permission;
  if (!model && !permission) return false;
  if (!keeps) return null;
  return (model && !keeps.model) || (permission && !keeps.permission);
}

/** "950", "3.6k", "36k", "1.2M": a token count in at most four characters. */
export function formatTokens(count: number): string {
  const short = (value: number, unit: string) => `${value < 10 ? (Math.floor(value * 10) / 10).toFixed(1).replace(/\.0$/, "") : Math.floor(value)}${unit}`;
  if (count < 1000) return String(Math.max(0, Math.round(count)));
  return count < 1_000_000 ? short(count / 1000, "k") : short(count / 1_000_000, "M");
}

export function formatCost(usd: number): string {
  return usd > 0 && usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`;
}

/** "36k in · 181 out", and how much of the input came from the cache when that is known. */
function usageLine(figures: UsageFigures): string {
  const cached = figures.cachedInputTokens !== null && figures.inputTokens > 0 ? `${Math.round((figures.cachedInputTokens / figures.inputTokens) * 100)}% cached` : null;
  return [`${formatTokens(figures.inputTokens)} in`, cached && `(${cached})`, "·", `${formatTokens(figures.outputTokens)} out`].filter(Boolean).join(" ");
}

/** "22k of 1M (2%)": how full the model's context is, or null when its CLI gave no size. */
function contextLine(session: SessionInfo): { readonly short: string; readonly line: string; readonly spoken: string } | null {
  const tokens = session.contextTokens ?? null;
  if (tokens === null) return null;
  const window = session.contextWindow ?? null;
  const size = formatTokens(tokens);
  if (window === null || window <= 0) return { short: `${size} context`, line: `${size} tokens`, spoken: `The conversation is ${size} tokens long` };
  const percent = Math.min(100, Math.round((tokens / window) * 100));
  return {
    short: `${size} context · ${percent}%`,
    line: `${size} of ${formatTokens(window)} (${percent}%)`,
    spoken: `The conversation is ${size} tokens long, ${percent}% of the model's context`,
  };
}

export interface SessionSummary {
  /** The short text on the agent button; null before a turn has reported what it used. */
  readonly pill: string | null;
  /** The same in a sentence, for a tooltip and for assistive technology. */
  readonly spoken: string | null;
  /** Label and value of each line in the panel. */
  readonly rows: ReadonlyArray<readonly [label: string, value: string]>;
}

/** What to show of a thread's session: nothing before its first turn, and only what the agent's CLI reported. */
export function sessionSummary(session: SessionInfo | null | undefined): SessionSummary {
  if (!session || (session.turns === 0 && session.model === null)) return { pill: null, spoken: null, rows: [] };
  const last = session.lastTurn;
  const cost = session.total.costUsd;
  const rows: Array<readonly [string, string]> = [];
  const context = contextLine(session);
  if (session.model !== null) rows.push(["Model", session.model]);
  if (context) rows.push(["Context", context.line]);
  if (last) rows.push(["Last turn", usageLine(last)]);
  if (session.turns > 0) rows.push([session.turns === 1 ? "This thread, 1 turn" : `This thread, ${session.turns} turns`, usageLine(session.total)]);
  if (cost !== null) rows.push(["Cost", last && last.costUsd !== null && session.turns > 1 ? `${formatCost(cost)} (last turn ${formatCost(last.costUsd)})` : formatCost(cost)]);
  return {
    // What a turn read adds up over its steps; the size of the conversation is shown instead where the CLI gives it.
    pill: context?.short ?? (last ? `${formatTokens(last.inputTokens)} in` : null),
    spoken: context?.spoken ?? (last ? `Last turn read ${formatTokens(last.inputTokens)} tokens and wrote ${formatTokens(last.outputTokens)}` : null),
    rows,
  };
}

const optionValue = (agent: string, homeId: string | null): string => `${agent}|${homeId ?? ""}`;

/** The second line of a home: account, version and what is wrong with it. */
function homeFacts(home: AgentHomeStatus): string {
  const state = homeProblem(home) ?? (home.signedIn ? "signed in" : "");
  const before = [home.account, home.installed && home.version ? `v${home.version}` : null].filter(Boolean);
  return [...before, before.length === 0 ? state.charAt(0).toUpperCase() + state.slice(1) : state].filter(Boolean).join(" · ");
}

function choiceButton(role: string, value: string, pressed: boolean, disabled: boolean, ...children: Array<Node | string>): HTMLButtonElement {
  return h("button", { type: "button", class: "choice", "data-role": role, "data-value": value, "aria-pressed": String(pressed), disabled }, ...children);
}

const STATE_ATTRIBUTES = / (?:aria-pressed="[^"]*"|disabled="")/g;

/**
 * Shows `nodes` in `container`. When they are the nodes already there but for which one is pressed or disabled, the
 * existing ones are kept and updated: a button replaced between the press and the release of a click never gets the
 * click, and a field's `change` on losing focus re-renders exactly then.
 */
function showChoices(container: HTMLElement, nodes: HTMLElement[]): void {
  const shape = (node: Element): string => node.outerHTML.replace(STATE_ATTRIBUTES, "");
  const current = Array.from(container.children);
  if (current.length !== nodes.length || current.some((node, index) => shape(node) !== shape(nodes[index] as Element))) {
    container.replaceChildren(...nodes);
    return;
  }
  current.forEach((node, index) => {
    const next = nodes[index];
    if (!(node instanceof HTMLButtonElement) || !(next instanceof HTMLButtonElement)) return;
    node.setAttribute("aria-pressed", next.getAttribute("aria-pressed") ?? "false");
    node.disabled = next.disabled;
  });
}

/**
 * `<devroll-agent-picker>`: one button that names the agent answering, and a panel to choose the agent home, the model
 * and the permission preset. Fires `devroll-agent-change` with `{ value }` when the user changes any of the three, and
 * `devroll-manage-agents` when the user asks for the agent homes panel.
 */
export class DevrollAgentPicker extends IterationElement {
  #value: AgentChoice | null = null;
  #disabled = false;
  #threadStarted = false;
  #session: SessionInfo | null = null;
  #customModel = false;
  #modelSuggestions: Partial<Record<string, readonly string[]>> = {};
  #rendered = "";
  readonly #pillIcon = h("span", { class: "pill-icon" });
  readonly #pillLabel = h("span", { class: "truncate", "data-role": "agent-label" });
  readonly #pillLock = h("span", { class: "pill-lock", title: "Read-only", hidden: true }, smallIcon("lock", 14));
  readonly #pillUsage = h("span", { class: "pill-usage", "data-role": "usage", hidden: true });
  readonly #pill = h("button", { type: "button", class: "pill", "aria-haspopup": "dialog", "data-role": "agent-pill" },
    this.#pillIcon, this.#pillLabel, this.#pillUsage, this.#pillLock, smallIcon("caret"));
  readonly #warning = h("p", { class: "warning", role: "status", "data-role": "warning", hidden: true });
  readonly #homes = h("div", { class: "homes", role: "group", "aria-label": "Agent", "data-role": "home" });
  readonly #switchNote = h("p", { class: "note", "data-role": "switch-note", hidden: true });
  readonly #modelNote = h("p", { class: "note", "data-role": "model-note", hidden: true }, newSessionNote("Another model"));
  readonly #sessionRows = h("dl", { class: "session", "data-role": "session-rows" });
  readonly #sessionBox: HTMLDivElement = h("div", { class: "session-box", role: "group", "aria-label": "Session", title: USAGE_NOTE, "data-role": "session", hidden: true },
    h("div", { class: "section-head" }, h("span", { class: "label" }, "Session")), this.#sessionRows, h("p", { class: "sr-only" }, USAGE_NOTE));
  readonly #manage = h("button", { type: "button", class: "link", "data-role": "manage-agents" }, "Manage agents…");
  readonly #modelChoices = h("div", { class: "chips", role: "group", "aria-label": "Model", "data-role": "model-choices" });
  readonly #model = h("input", {
    class: "model", type: "text", maxlength: "100", placeholder: "Model name", "aria-label": "Custom model name",
    autocomplete: "off", spellcheck: "false", "data-role": "model", hidden: true,
  });
  readonly #permission = h("div", { class: "segments", role: "group", "aria-label": "Permission", "aria-describedby": "note", "data-role": "permission" });
  readonly #note = h("p", { class: "note", id: "note", "data-role": "note" });
  readonly #panel: HTMLDivElement = h("div", { class: "popover", role: "dialog", "aria-label": "Agent, model and permission", "data-role": "agent-popover" },
    this.#warning,
    h("div", { class: "section-head" }, h("span", { class: "label" }, "Agent"), this.#manage),
    this.#homes, this.#switchNote,
    h("div", { class: "section-head" }, h("span", { class: "label" }, "Model")),
    this.#modelChoices, this.#model, this.#modelNote,
    h("div", { class: "section-head" }, h("span", { class: "label" }, "Permission")),
    this.#permission, this.#note, this.#sessionBox);
  readonly #popover = attachPopover(this.#pill, this.#panel);

  constructor() {
    super(AGENT_PICKER_CSS);
    this.root.append(this.#pill, this.#panel);
    this.#homes.addEventListener("click", (event) => {
      const [agent, homeId = ""] = this.#chosen(event, "home-option")?.split("|") ?? [];
      // Only a kind one of the listed homes has can be chosen.
      const kind = (this.state?.homes ?? []).find((home) => home.agent === agent)?.agent;
      if (!kind) return;
      // A model name belongs to one agent, so it does not carry over to another.
      const model = this.#value?.agent === kind ? this.#value.model : null;
      if (this.#value?.agent !== kind) this.#customModel = false;
      // Nor does a permission the other agent does not offer.
      const permission = offeredPermission(this.state?.agents, kind, this.#value?.permission ?? "edit");
      this.#change({ agent: kind, homeId: homeId === "" ? null : homeId, model, permission });
    });
    this.#modelChoices.addEventListener("click", (event) => {
      const model = this.#chosen(event, "model-option");
      if (model === null || !this.#value) return;
      this.#customModel = model === "custom";
      if (this.#customModel) {
        this.update();
        this.#model.focus();
      } else if ((model || null) === this.#value.model) this.update();
      else this.#change({ ...this.#value, model: model || null });
    });
    this.#model.addEventListener("change", () => {
      if (this.#value) this.#change({ ...this.#value, model: this.#model.value.trim() || null });
    });
    this.#permission.addEventListener("click", (event) => {
      const chosen = this.#chosen(event, "permission-option");
      // Only a preset the agent offers is on a button.
      const permission = this.#value ? permissionsOf(this.state?.agents, this.#value.agent).find((preset) => preset === chosen) : undefined;
      if (permission && this.#value) this.#change({ ...this.#value, permission });
    });
    this.#manage.addEventListener("click", () => {
      this.#popover.hide();
      this.emit("devroll-manage-agents", {});
    });
  }

  get value(): AgentChoice | null {
    return this.#value;
  }

  set value(value: AgentChoice | null) {
    this.#value = value;
    this.update();
  }

  get disabled(): boolean {
    return this.#disabled;
  }

  set disabled(disabled: boolean) {
    this.#disabled = disabled;
    this.update();
  }

  /** True once the thread has messages: Codex then keeps the permission it started with, and the panel says so. */
  get threadStarted(): boolean {
    return this.#threadStarted;
  }

  set threadStarted(started: boolean) {
    this.#threadStarted = started;
    this.update();
  }

  /** Model and usage of the thread's turns so far, shown on the button and in the panel; null before there are any. */
  get session(): SessionInfo | null {
    return this.#session;
  }

  set session(session: SessionInfo | null) {
    this.#session = session;
    this.update();
  }

  /** Model names offered for each agent, in place of `MODEL_SUGGESTIONS`; any other name can still be typed. */
  get modelSuggestions(): Partial<Record<string, readonly string[]>> {
    return this.#modelSuggestions;
  }

  set modelSuggestions(suggestions: Partial<Record<string, readonly string[]>>) {
    this.#modelSuggestions = suggestions;
    this.update();
  }

  /** The `data-value` of the enabled `role` button an event came from. */
  #chosen(event: Event, role: string): string | null {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(`button[data-role="${role}"]`) : null;
    return button && !button.disabled ? button.dataset.value ?? null : null;
  }

  #change(value: AgentChoice): void {
    this.#value = value;
    this.update();
    this.emit("devroll-agent-change", { value });
  }

  protected update(): void {
    // Everything the panel shows is in the signature, the "Custom" choice too: it is state of this element, not of the value.
    const signature = JSON.stringify([this.state?.homes ?? [], this.state?.agents ?? [], this.#value, this.#disabled, this.#modelSuggestions, this.#threadStarted, this.#customModel, this.#session]);
    if (signature === this.#rendered) return;
    this.#rendered = signature;
    this.#render();
  }

  #render(): void {
    const homes = this.state?.homes ?? [];
    const agents = this.state?.agents;
    const value = this.#value;
    const selected = value ? homeOfChoice(homes, value) : undefined;
    const problem = selected ? homeProblem(selected) : null;
    const warning = [
      value && !selected && "This agent home no longer exists. Choose another.",
      selected && problem && `${selected.label} is ${problem}.`,
      selected?.error,
    ].filter(Boolean).join(" ");

    // A choice whose home was removed still shows, so the picker never names a different agent than the thread has.
    const name = !value ? "Choose an agent" : selected ? selected.label : `${agentName(value.agent, agents)} · home not found`;
    const label = value?.model ? `${name} · ${value.model}` : name;
    const readOnly = value?.permission === "read-only";
    this.#pillIcon.replaceChildren(warning ? icon("warning") : agentIcon(value?.agent, 16, agents));
    this.#pillLabel.textContent = label;
    this.#pillLock.hidden = !readOnly;
    this.#pill.toggleAttribute("data-empty", !value);
    this.#pill.toggleAttribute("data-warning", warning !== "");
    this.#pill.disabled = this.#disabled;
    const summary = sessionSummary(value ? this.#session : null);
    this.#pillUsage.hidden = summary.pill === null;
    this.#pillUsage.textContent = summary.pill ?? "";
    const details = value
      ? [agentName(value.agent, agents), label, readOnly ? "read-only" : "can edit", summary.spoken, warning].filter(Boolean).join(", ")
      : "No agent chosen";
    this.#pill.setAttribute("aria-label", `${details}. Change the agent, model and permission`);
    this.#pill.title = this.#disabled ? "The agent cannot change while it is working" : value ? details : "Choose the agent that answers";
    if (this.#disabled) this.#popover.hide();

    this.#warning.hidden = warning === "";
    this.#warning.replaceChildren(icon("warning"), h("span", {}, warning));

    const homeNodes: HTMLElement[] = agentKinds(agents, homes.map((home) => home.agent)).flatMap((agent) => {
      const own = homes.filter((home) => home.agent === agent);
      if (own.length === 0) return [];
      return [h("div", { class: "group-label" }, agentIcon(agent, 14, agents), agentName(agent, agents)), ...own.map((home) => {
        const facts = homeFacts(home);
        return choiceButton("home-option", optionValue(home.agent, homeIdOf(home)), home === selected, (!home.installed || home.adapterLoaded === false) && home !== selected,
          h("span", { class: "tick" }, icon("check")),
          h("span", { class: "home-text" },
            h("span", { class: "home-label truncate" }, home.label),
            facts !== "" && h("span", { class: "home-facts truncate", "data-state": homeProblem(home) ? "bad" : null }, facts)));
      })];
    });
    showChoices(this.#homes, homes.length === 0 ? [h("p", { class: "note" }, "No agents found yet.")] : homeNodes);
    // Said before the choice is made: picking another agent is one click and cannot go on with this one's conversation.
    const under = this.#threadStarted ? value : null;
    this.#switchNote.hidden = !under || homes.filter((home) => home !== selected).length === 0;
    this.#switchNote.textContent = newSessionNote("Another agent");
    this.#sessionBox.hidden = summary.rows.length === 0;
    this.#sessionRows.replaceChildren(...summary.rows.flatMap(([term, text]) => [h("dt", {}, term), h("dd", {}, text)]));

    // The host's list first, then the daemon's own, then what is known here of the agents every daemon has.
    const served = value ? agentDescription(agents, value.agent)?.models : undefined;
    const suggestions: ReadonlyArray<{ readonly id: string; readonly label: string }> = !value ? []
      : (this.#modelSuggestions[value.agent] ?? (served ? null : (MODEL_SUGGESTIONS as Readonly<Record<string, readonly string[] | undefined>>)[value.agent]))?.map((id) => ({ id, label: id })) ?? served ?? [];
    const model = value?.model ?? null;
    const custom = this.#customModel || (model !== null && !suggestions.some(({ id }) => id === model));
    const modelChoice = (option: string, text: string, title: string | null = null): HTMLButtonElement => {
      const button = choiceButton("model-option", option, option === (custom ? "custom" : model ?? ""), !value, text);
      if (title) button.title = title;
      return button;
    };
    showChoices(this.#modelChoices, [
      modelChoice("", "Default", "The agent's own setting"),
      ...suggestions.map(({ id, label }) => modelChoice(id, label)),
      modelChoice("custom", "Custom…", "Type another model name"),
    ]);
    this.#model.hidden = !custom;
    if (this.#model.value.trim() !== (model ?? "")) this.#model.value = model ?? "";
    this.#model.disabled = !value;
    this.#modelNote.hidden = !(under && startsNewSession(homes, under, { ...under, model: under.model === null ? "another" : null }) === true);

    const permission = value?.permission ?? "edit";
    // What the chosen agent offers; before an agent is chosen, both, disabled.
    const offered = value ? permissionsOf(agents, value.agent) : PERMISSIONS.map((preset) => preset.value);
    showChoices(this.#permission, PERMISSIONS.filter((preset) => offered.includes(preset.value))
      .map((preset) => choiceButton("permission-option", preset.value, preset.value === permission, !value, preset.label)));
    const other = offered.find((preset) => preset !== permission);
    const restarts = under && other ? startsNewSession(homes, under, { ...under, permission: other }) : false;
    this.#note.textContent = [
      PERMISSIONS.find((preset) => preset.value === permission && offered.includes(preset.value))?.note,
      restarts === true && newSessionNote("Changing it"),
      // A daemon that does not say what its agents keep gets the older, Codex-only note.
      restarts === null && value?.agent === "codex" && CODEX_NOTE,
    ].filter(Boolean).join(" ");
  }
}
