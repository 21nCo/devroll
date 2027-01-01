import type { IterationClient } from "../client/index.js";
import type { AgentDescription, AgentHomeStatus } from "../protocol.js";
import { homeOfChoice, homeProblem } from "./agent-picker.js";
import { agentDescription, agentIcon, agentKinds, agentName, errorMessage, h, icon, iconButton, IterationElement, type ServedAgents } from "./dom.js";
import { AGENT_HOMES_CSS } from "./styles.js";

/** What a person needs to know to set an agent up: where its home is named, and the commands to install and sign in. */
interface AgentSetup {
  /** The environment variable that points the CLI at a home directory; null when it is not known. */
  variable: string | null;
  install: string | null;
  /** The command that installs a newer version; the install command when there is no other. */
  update: string | null;
  /** The command that signs in, run after the variable is set. */
  signIn: string | null;
  /** A directory to suggest for another home. */
  example: string | null;
}

/** The agents every daemon has, for a daemon that does not describe its agents. */
const AGENT_SETUP: Readonly<Record<string, AgentSetup>> = {
  "claude-code": { variable: "CLAUDE_CONFIG_DIR", install: "npm install -g @anthropic-ai/claude-code", update: null, signIn: "claude /login", example: "/Users/you/.claude-work" },
  codex: { variable: "CODEX_HOME", install: "npm install -g @openai/codex", update: null, signIn: "codex login", example: "/Users/you/.codex-work" },
};
const NO_SETUP: AgentSetup = { variable: null, install: null, update: null, signIn: null, example: null };

/** How to set an agent kind up: what its daemon says, else what is known here. */
function setupOf(kind: string, description?: AgentDescription): AgentSetup {
  if (!description) return Object.hasOwn(AGENT_SETUP, kind) ? AGENT_SETUP[kind] ?? NO_SETUP : NO_SETUP;
  const { home, commands } = description;
  return { variable: home?.variable ?? null, install: commands.install, update: commands.update, signIn: commands.signIn, example: home?.example ?? null };
}

/**
 * The command that signs `home` in from a terminal, or null when the agent names none; a directory is quoted for a
 * POSIX shell. `description` is what the daemon says about the home's agent.
 */
export function signInCommand(home: Pick<AgentHomeStatus, "agent" | "directory">, description?: AgentDescription): string | null {
  const { variable, signIn } = setupOf(home.agent, description);
  if (signIn === null) return null;
  return home.directory === null || variable === null ? signIn : `${variable}='${home.directory.replaceAll("'", "'\\''")}' ${signIn}`;
}

type State = "good" | "bad" | "unknown";

function status(text: string, state: State, role: string): HTMLSpanElement {
  return h("span", { class: "status", "data-state": state, "data-role": role }, h("span", { class: "dot" }), text);
}

/**
 * `<devroll-agent-homes>`: the "Agents" panel. Lists every agent home by agent with what the daemon found there, says
 * what to do about a home that cannot run, picks the home new threads use, and adds, renames and removes homes.
 * A home is a directory holding one CLI sign-in, so several accounts of an agent can be used.
 */
export class DevrollAgentHomes extends IterationElement {
  #renaming: string | null = null;
  #removing: string | null = null;
  #adding = false;
  /** The agent the form adds a home for; null until one is pressed, which means the first one offered. */
  #addAgent: string | null = null;
  #copied: string | null = null;
  #busy = false;
  #error: string | null = null;
  #rendered = "";
  readonly #groups = h("div", { class: "groups", "data-role": "homes" });
  readonly #empty = h("p", { class: "empty muted", hidden: true }, "No agents found yet. Install Claude Code or Codex, then press Refresh.");
  readonly #banner = h("p", { class: "banner", role: "alert", "data-role": "error", hidden: true });
  readonly #refresh = h("button", { type: "button", "data-role": "refresh", title: "Look at every home again" }, icon("refresh"), "Refresh");
  readonly #open = h("button", { type: "button", "data-role": "add-open" }, icon("plus"), "Add agent home");
  readonly #agents = h("div", { class: "segments", role: "group", "aria-label": "Agent", "data-role": "add-agent" });
  readonly #label = h("input", { id: "add-label", type: "text", required: true, maxlength: "60", autocomplete: "off", placeholder: "Work", "data-role": "add-label" });
  readonly #directory = h("input", {
    id: "add-directory", type: "text", required: true, maxlength: "1024", class: "mono", "aria-describedby": "add-hint",
    autocomplete: "off", spellcheck: "false", "data-role": "add-directory",
  });
  readonly #hint = h("p", { class: "hint", id: "add-hint", "data-role": "add-hint" });
  readonly #add = h("button", { type: "submit", class: "primary", "data-role": "add" }, "Add home");
  readonly #cancel = h("button", { type: "button", "data-role": "add-cancel" }, "Cancel");
  readonly #form = h("form", { class: "add", "data-role": "add-form", novalidate: true, hidden: true },
    h("h3", {}, "Add an agent home"),
    h("p", { class: "hint" }, "A home is a folder that holds one sign-in of an agent. Add one for each account you want to use."),
    this.#agents,
    h("label", { for: "add-label" }, "Label"), this.#label,
    h("label", { for: "add-directory" }, "Directory"), this.#directory, this.#hint,
    h("div", { class: "actions" }, this.#cancel, this.#add));

  constructor() {
    super(AGENT_HOMES_CSS);
    this.root.append(
      // `part` lets a host with its own title hide this one: `::part(title) { display: none }`.
      h("div", { class: "head" }, h("h2", { part: "title" }, "Agents"), this.#refresh, this.#open), this.#banner, this.#form, this.#groups, this.#empty);
    this.#refresh.addEventListener("click", () => this.#run((client) => client.listAgentHomes({ refresh: true })));
    this.#open.addEventListener("click", () => this.#showForm(true));
    this.#cancel.addEventListener("click", () => this.#showForm(false));
    this.#agents.addEventListener("click", (event) => {
      const agent = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-value]")?.dataset.value : undefined;
      if (agent === undefined || !this.#kinds().includes(agent)) return;
      this.#addAgent = agent;
      this.update();
    });
    this.#form.addEventListener("submit", (event) => {
      event.preventDefault();
      const agent = this.#adds();
      const label = this.#label.value.trim();
      const directory = this.#directory.value.trim();
      if (agent === undefined || label === "" || !/^(\/|[A-Za-z]:[\\/])/.test(directory)) {
        this.#error = "Give the home a label and an absolute directory.";
        this.update();
        return;
      }
      this.#run(async (client) => {
        await client.addAgentHome({ agent, label, directory });
        this.#label.value = "";
        this.#directory.value = "";
        this.#adding = false;
      });
    });
  }

  get #served(): ServedAgents {
    return this.state?.agents;
  }

  /** The agents a home can be added for: those the daemon runs. Homes of an agent it does not run are only listed. */
  #kinds(): string[] {
    return agentKinds(this.#served);
  }

  #adds(): string | undefined {
    const kinds = this.#kinds();
    return this.#addAgent !== null && kinds.includes(this.#addAgent) ? this.#addAgent : kinds[0];
  }

  #showForm(shown: boolean): void {
    this.#adding = shown;
    this.#error = null;
    this.update();
    if (shown) this.#label.focus();
    else this.#open.focus();
  }

  #run(action: (client: IterationClient) => Promise<unknown>): void {
    const client = this.client;
    if (!client || this.#busy) return;
    this.#busy = true;
    this.#error = null;
    this.update();
    action(client).catch((error: unknown) => {
      this.#error = errorMessage(error);
    }).finally(() => {
      this.#busy = false;
      this.update();
    });
  }

  /** A command with a button that copies it. */
  #command(text: string): HTMLElement {
    const copy = h("button", { type: "button", class: "quiet", "data-role": "copy" }, this.#copied === text ? "Copied" : "Copy");
    copy.addEventListener("click", () => {
      void navigator.clipboard?.writeText(text).then(() => {
        this.#copied = text;
        this.update();
      }, () => undefined);
    });
    return h("div", { class: "command" }, h("code", { "data-role": "command" }, text), copy);
  }

  /** What to do about a home that cannot run a turn, or null when it can. */
  #help(home: AgentHomeStatus): HTMLElement | null {
    const description = agentDescription(this.#served, home.agent);
    const name = agentName(home.agent, this.#served);
    const setup = setupOf(home.agent, description);
    const help = (text: string, command: string | null) =>
      h("div", { class: "help", "data-role": "help" }, h("p", {}, command === null ? text.replace(/:$/, ".") : text), command !== null && this.#command(command));
    // The reason is in the home's error line: the daemon has no adapter for this agent.
    if (home.adapterLoaded === false) return null;
    if (!home.installed) return help(`${name} is not installed on this machine. Install it, then press Refresh:`, setup.install);
    if (!home.meetsVersionFloor) return help(`This version of ${name} is too old to use here. Update it, then press Refresh:`, setup.update ?? setup.install);
    if (home.signedIn === false) return help("Sign in to this home from a terminal, then press Refresh:", signInCommand(home, description));
    return null;
  }

  #row(home: AgentHomeStatus, isDefault: boolean): HTMLLIElement {
    const problem = homeProblem(home);
    const item = h("li", { "data-home-id": home.id, "data-default": isDefault });

    if (this.#renaming === home.id) {
      const input = h("input", { type: "text", maxlength: "60", "aria-label": "Label", value: home.label, "data-role": "rename-input" });
      const save = h("button", { type: "submit", class: "primary", "data-role": "rename-save", disabled: this.#busy }, "Save");
      const cancel = h("button", { type: "button", "data-role": "rename-cancel" }, "Cancel");
      const form = h("form", { class: "row", "data-role": "rename-form" }, input, save, cancel);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const label = input.value.trim();
        if (label === "") return;
        this.#renaming = null;
        this.#run((client) => client.updateAgentHome(home.id, { label }));
      });
      cancel.addEventListener("click", () => {
        this.#renaming = null;
        this.update();
      });
      item.append(form);
    } else {
      const rename = iconButton("edit", `Rename ${home.label}`, "rename");
      rename.addEventListener("click", () => {
        this.#renaming = home.id;
        this.update();
        this.root.querySelector<HTMLInputElement>('[data-role="rename-input"]')?.select();
      });
      const head = h("div", { class: "row" }, h("span", { class: "name truncate" }, home.label),
        isDefault && h("span", { class: "badge", "data-role": "default", title: "New threads start with this home" }, "New threads"), h("span", { class: "spacer" }));
      if (!isDefault && problem === null) {
        const choose = h("button", { type: "button", class: "quiet", "data-role": "make-default", disabled: this.#busy }, "Use for new threads");
        choose.addEventListener("click", () => this.#run((client) => {
          const current = client.getState().defaults?.agent ?? null;
          // The model belongs to one agent; the permission is the owner's habit and carries over.
          return client.setDefaults({ agent: {
            agent: home.agent, homeId: home.directory === null ? null : home.id,
            model: current?.agent === home.agent ? current.model : null, permission: current?.permission ?? "edit",
          } });
        }));
        head.append(choose);
      }
      head.append(rename);
      // The default homes are the CLIs' own; there is nothing to remove.
      if (home.directory !== null) {
        const remove = iconButton("trash", `Remove ${home.label}`, "remove");
        remove.disabled = this.#busy;
        remove.addEventListener("click", () => {
          this.#removing = home.id;
          this.update();
          this.root.querySelector<HTMLElement>('[data-role="remove-cancel"]')?.focus();
        });
        head.append(remove);
      }
      item.append(head);
    }

    const variable = setupOf(home.agent, agentDescription(this.#served, home.agent)).variable;
    item.append(h("span", { class: "directory", title: home.directory !== null ? home.directory : variable === null ? "The home the CLI uses by default" : `The home the CLI uses when ${variable} is not set` }, home.directory ?? "CLI default"));
    const loaded = home.adapterLoaded !== false;
    const facts = h("div", { class: "facts" },
      !loaded ? status("Adapter not loaded", "bad", "installed")
        : !home.installed ? status("Not installed", "bad", "installed")
        : status(home.version ? `Version ${home.version}` : "Installed", home.meetsVersionFloor ? "good" : "bad", "installed"),
      home.installed && !home.meetsVersionFloor && status("Needs an update", "bad", "outdated"),
      !loaded ? null : home.signedIn === null ? status("Sign-in unknown", "unknown", "signed-in")
        : home.signedIn ? status(home.account ? `Signed in as ${home.account}` : "Signed in", "good", "signed-in") : status("Not signed in", "bad", "signed-in"),
      home.mcpRegistered === null ? null : home.mcpRegistered ? status("Tools registered", "good", "tools") : status("Tools not registered", "bad", "tools"));
    item.append(facts);

    const help = this.#help(home);
    if (help) item.append(help);
    if (home.mcpRegistered === false) {
      const register = h("button", { type: "button", "data-role": "register-mcp", disabled: this.#busy }, "Register tools");
      register.addEventListener("click", () => this.#run((client) => client.registerMcp(home.id)));
      item.append(h("div", { class: "help", "data-role": "tools-help" },
        h("p", {}, `${agentName(home.agent, this.#served)} cannot use this project's tools from this home yet. "Register tools" adds one MCP server entry to the config file in this home; nothing else in it changes.`),
        h("div", { class: "row" }, register)));
    }
    if (home.error !== null && (problem !== null || home.mcpRegistered === false)) {
      item.append(h("p", { class: "warning", "data-role": "home-error" }, icon("warning"), h("span", {}, home.error)));
    } else if (home.error !== null) {
      item.append(h("p", { class: "muted small", "data-role": "home-error" }, home.error));
    }

    if (this.#removing === home.id) {
      const confirm = h("button", { type: "button", class: "danger", "data-role": "remove-confirm", disabled: this.#busy }, "Remove");
      const cancel = h("button", { type: "button", "data-role": "remove-cancel" }, "Cancel");
      confirm.addEventListener("click", () => {
        this.#removing = null;
        this.#run((client) => client.removeAgentHome(home.id));
      });
      cancel.addEventListener("click", () => {
        this.#removing = null;
        this.update();
      });
      item.append(h("div", { class: "confirm", role: "group", "aria-label": `Remove ${home.label}?` },
        h("p", {}, "Remove this home from the list? The folder and its sign-in stay on disk."), h("div", { class: "row" }, confirm, cancel)));
    }
    return item;
  }

  protected update(): void {
    const state = this.state;
    const homes = state?.homes ?? [];
    const chosen = state?.defaults?.agent ? homeOfChoice(homes, state.defaults.agent) : undefined;
    const agents = this.#served;
    const signature = JSON.stringify([homes, agents ?? [], chosen?.id, this.#renaming, this.#removing, this.#adding, this.#addAgent, this.#copied, this.#busy, this.#error]);
    if (signature === this.#rendered) return;
    this.#rendered = signature;

    this.#groups.replaceChildren(...agentKinds(agents, homes.map((home) => home.agent)).flatMap((agent) => {
      const own = homes.filter((home) => home.agent === agent);
      if (own.length === 0) return [];
      const name = agentName(agent, agents);
      return [h("section", { "data-agent": agent, "aria-label": name },
        h("h3", {}, agentIcon(agent, 18, agents), name, h("span", { class: "count" }, own.length === 1 ? "1 home" : `${own.length} homes`)),
        h("ul", { "aria-label": `${name} homes` }, ...own.map((home) => this.#row(home, home === chosen))))];
    }));
    this.#empty.hidden = homes.length > 0;
    this.#banner.hidden = this.#error === null;
    this.#banner.textContent = this.#error ?? "";
    this.#refresh.disabled = this.#busy;

    this.#form.hidden = !this.#adding;
    this.#open.hidden = this.#adding;
    // Built once for the agents the daemon runs and then updated, so the pressed button keeps the keyboard.
    const kinds = this.#kinds();
    if (Array.from(this.#agents.children, (option) => option.getAttribute("data-value")).join("\n") !== kinds.join("\n")) {
      this.#agents.replaceChildren(...kinds.map((agent) =>
        h("button", { type: "button", class: "choice", "data-role": "add-agent-option", "data-value": agent }, agentIcon(agent, 16, agents), agentName(agent, agents))));
    }
    const adds = this.#adds();
    for (const option of this.#agents.children) option.setAttribute("aria-pressed", String(option.getAttribute("data-value") === adds));
    const setup = adds === undefined ? NO_SETUP : setupOf(adds, agentDescription(agents, adds));
    this.#directory.placeholder = setup.example ?? "/Users/you/agent-home";
    this.#hint.replaceChildren("The folder ", adds === undefined ? "the agent" : agentName(adds, agents), " keeps its settings and sign-in in",
      ...(setup.variable === null ? [] : [", the one you would set as ", h("code", {}, setup.variable)]),
      ". It must exist already; an empty folder is fine, you sign in to it afterwards.");
    this.#add.disabled = this.#busy || adds === undefined;
  }
}
