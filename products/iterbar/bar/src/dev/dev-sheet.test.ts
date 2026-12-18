// @vitest-environment jsdom
import {
  createDevControlsRegistry,
  DevClock,
  installControlsApi,
  normalizeDevControlsConfig,
  type DevControlsConfig,
  type DevControlsRegistry,
} from "@iterbar/controls";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineIterbarBar, type IterbarBarElement } from "../element.js";
import { parseDevShortcut } from "./shortcut.js";

const PAGE_API = "__ITERBAR__";

/** A tick for the registry's promises and the sheet's reactions to settle. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup(config: Partial<DevControlsConfig> = {}, clock = new DevClock({ realNow: () => Date.UTC(2026, 11, 16, 9) })) {
  const current = { config: normalizeDevControlsConfig(config) };
  const registry = createDevControlsRegistry({ now: () => 0, clock, config: () => current.config });
  // The variants part of the page API: a page without slots.
  const pageApi = {
    schemaVersion: 2,
    getSnapshot: () => ({ schemaVersion: 2, slots: [], warnings: [] }),
    select: () => {},
    subscribe: () => () => {},
  };
  installControlsApi(registry, pageApi);
  (window as unknown as Record<string, unknown>)[PAGE_API] = pageApi;
  /** Replaces the page's config, as `setDevControlsConfig()` would. */
  const setConfig = (next: Partial<DevControlsConfig>) => {
    current.config = normalizeDevControlsConfig(next);
  };
  return { registry, clock, setConfig };
}

function mount(): { bar: IterbarBarElement; root: ShadowRoot } {
  const bar = document.createElement("iterbar-bar");
  document.body.append(bar);
  return { bar, root: bar.shadowRoot! };
}

const q = <T extends Element = HTMLElement>(root: ParentNode, selector: string) => root.querySelector<T>(selector)!;
const devButton = (root: ShadowRoot) => q<HTMLButtonElement>(root, "[data-role=dev-toggle]");
const panel = (root: ShadowRoot) => q(root, "[data-role=panel]");
const sheet = (root: ShadowRoot) => q(root, "[data-section=dev]");
const control = (root: ShadowRoot, id: string) => q(root, `[data-control="${id}"]`);
const status = (root: ShadowRoot, id: string) => q(control(root, id), "[data-role=control-status]");

function press(key: string, code: string, init: KeyboardEventInit = {}, target: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, code, bubbles: true, composed: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function isShown(element: Element): boolean {
  for (let node: Node | null = element; node; node = node instanceof ShadowRoot ? node.host : node.parentNode) {
    if (node instanceof HTMLElement && node.hidden) return false;
  }
  return true;
}

beforeAll(() => {
  defineIterbarBar();
  // jsdom lays nothing out: an element counts as rendered unless it or an ancestor is hidden.
  Element.prototype.checkVisibility = function checkVisibility(this: Element) {
    return isShown(this);
  };
  // Not a Mac, so `Mod` is Ctrl.
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  document.body.replaceChildren();
  delete (window as unknown as Record<string, unknown>)[PAGE_API];
  vi.useRealTimers();
});

describe("the Dev button", () => {
  it("shows no button without controls, and appears when the first control registers", () => {
    const { registry } = setup();
    const { root } = mount();
    expect(devButton(root).hidden).toBe(true);
    const unregister = registry.register({ id: "inbox.add", label: "+ Urgent ask (mock)", group: "Inbox", kind: "action" }, () => {});
    expect(devButton(root).hidden).toBe(false);
    expect(devButton(root).getAttribute("aria-label")).toBe("Dev controls");
    unregister();
    expect(devButton(root).hidden).toBe(true);
  });

  it("finds controls a page registers after the bar mounted", () => {
    vi.useFakeTimers();
    const { root } = mount();
    expect(devButton(root).hidden).toBe(true);
    const { registry } = setup();
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    vi.advanceTimersByTime(600);
    expect(devButton(root).hidden).toBe(false);
  });

  it("opens the sheet above the dock, in the bar's sheet, and closes it with focus back on the button", () => {
    const { registry } = setup();
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const { root } = mount();
    devButton(root).click();
    expect(panel(root).hidden).toBe(false);
    expect(panel(root).dataset.mode).toBe("sheet");
    expect(panel(root).dataset.panel).toBe("dev");
    expect(sheet(root).hidden).toBe(false);
    expect(devButton(root).getAttribute("aria-expanded")).toBe("true");
    expect(q(root, "#iterbar-panel-title").textContent).toBe("Dev controls");
    q<HTMLButtonElement>(root, "[data-role=panel-close]").click();
    expect(panel(root).hidden).toBe(true);
    expect(root.activeElement).toBe(devButton(root));
    expect(devButton(root).getAttribute("aria-expanded")).toBe("false");
  });
});

describe("the controls", () => {
  it("renders each kind with a label and operates it, its state following the registry", async () => {
    const calls: string[] = [];
    const { registry } = setup();
    let emit: (value: number) => void = () => {};
    registry.register({ id: "inbox.add", label: "+ Urgent ask (mock)", group: "Inbox", kind: "action" }, () => {
      calls.push("add");
      return { added: 1 };
    });
    registry.register({
      id: "session.role", label: "Signed-in role", group: "Session", kind: "select",
      options: [{ id: "owner", label: "Owner" }, { id: "viewer", label: "Viewer" }],
    }, (role) => {
      calls.push(`role:${role}`);
    });
    registry.register({ id: "network.offline", label: "Offline mode", group: "Network", kind: "toggle" }, (on) => {
      calls.push(`offline:${on}`);
    });
    registry.register({ id: "inbox.count", label: "Asks in the inbox", group: "Inbox", kind: "value" }, (send) => {
      emit = send;
    });
    const { root } = mount();
    devButton(root).click();

    // Action: a button named by its label, "(mock)" kept; its result shows under it.
    const add = q<HTMLButtonElement>(control(root, "inbox.add"), "button");
    expect(add.textContent).toBe("+ Urgent ask (mock)");
    add.click();
    await settle();
    expect(calls).toEqual(["add"]);
    expect(status(root, "inbox.add").hidden).toBe(false);
    expect(status(root, "inbox.add").textContent).toBe('Done: {"added":1}');

    // Select: labelled, shows the state, and runs the chosen option.
    const select = q<HTMLSelectElement>(control(root, "session.role"), "select");
    expect(q(control(root, "session.role"), `label[for="${select.id}"]`).textContent).toBe("Signed-in role");
    expect(select.value).toBe("owner");
    select.value = "viewer";
    select.dispatchEvent(new Event("change"));
    await settle();
    expect(calls.at(-1)).toBe("role:viewer");
    expect(registry.api.state("session.role")).toBe("viewer");
    expect(select.value).toBe("viewer");

    // Toggle: a labelled switch.
    const toggle = q<HTMLInputElement>(control(root, "network.offline"), "input");
    expect(toggle.getAttribute("role")).toBe("switch");
    expect(q(control(root, "network.offline"), `label[for="${toggle.id}"]`).textContent).toBe("Offline mode");
    expect(toggle.checked).toBe(false);
    toggle.click();
    await settle();
    expect(calls.at(-1)).toBe("offline:true");
    expect(registry.api.state("network.offline")).toBe(true);
    expect(toggle.checked).toBe(true);

    // Value: read-only, updating as its source emits.
    const output = q<HTMLOutputElement>(control(root, "inbox.count"), "output");
    expect(q(control(root, "inbox.count"), `label[for="${output.id}"]`).textContent).toBe("Asks in the inbox");
    expect(output.textContent).toBe("—");
    emit(3);
    expect(output.textContent).toBe("3");
    expect(control(root, "inbox.count").querySelector("button, input, select")).toBeNull();
  });

  it("follows state changes made outside the sheet", async () => {
    const { registry } = setup();
    registry.register({
      id: "session.role", label: "Role", kind: "select", options: [{ id: "owner", label: "Owner" }, { id: "viewer", label: "Viewer" }],
    }, () => {});
    const { root } = mount();
    await registry.api.run("session.role", "viewer");
    expect(q<HTMLSelectElement>(control(root, "session.role"), "select").value).toBe("viewer");
  });

  it("renders a time control with its presets, and moves, freezes and resets the dev clock", async () => {
    const clock = new DevClock({ realNow: () => Date.UTC(2026, 11, 16, 9) });
    const { registry } = setup({}, clock);
    registry.register({
      id: "app.time", label: "App time", group: "Time", kind: "time",
      options: { presets: [{ label: "Jump to 17:00", time: "17:00" }] },
    });
    const { root } = mount();
    devButton(root).click();
    const time = control(root, "app.time");
    expect(q(time, "[role=group]").getAttribute("aria-labelledby")).toBe(q(time, ".dev-label").id);
    expect(q(time, "[data-role=control-time]").textContent).toBe("Real time");

    q<HTMLButtonElement>(time, "[data-role=control-time-preset]").click();
    await settle();
    expect(new Date(clock.state().time).getHours()).toBe(17);
    expect(q(time, "[data-role=control-time]").textContent).toMatch(/^Moved to /);

    const freeze = q<HTMLButtonElement>(time, "[data-role=control-time-freeze]");
    freeze.click();
    await settle();
    expect(clock.state().frozen).toBe(true);
    expect(freeze.textContent).toBe("Run on");
    expect(q(time, "[data-role=control-time]").textContent).toMatch(/^Frozen at /);

    const field = q<HTMLInputElement>(time, "[data-role=control-time-input]");
    expect(q(time, `label[for="${field.id}"]`).textContent).toBe("App time: move to");
    field.value = "2026-12-24T08:30";
    q<HTMLButtonElement>(time, "[data-role=control-time-set]").click();
    await settle();
    expect(clock.state().time).toBe(new Date(2026, 11, 24, 8, 30).getTime());

    q<HTMLButtonElement>(time, "[data-role=control-time-reset]").click();
    await settle();
    expect(clock.state()).toMatchObject({ offset: 0, frozen: false });
    expect(q(time, "[data-role=control-time]").textContent).toBe("Real time");
  });

  it("shows a failing handler's error inline and keeps the state", async () => {
    const { registry } = setup();
    registry.register({ id: "inbox.fail", label: "Break the inbox (mock)", kind: "action" }, () => {
      throw new Error("the mock inbox is down");
    });
    registry.register({ id: "network.offline", label: "Offline", kind: "toggle" }, () => {
      throw new Error("no network to cut");
    });
    const { root } = mount();
    q<HTMLButtonElement>(control(root, "inbox.fail"), "button").click();
    await settle();
    expect(status(root, "inbox.fail").textContent).toBe("the mock inbox is down");
    expect(status(root, "inbox.fail").dataset.ok).toBe("false");
    const toggle = q<HTMLInputElement>(control(root, "network.offline"), "input");
    toggle.click();
    await settle();
    expect(status(root, "network.offline").textContent).toBe("no network to cut");
    expect(toggle.checked).toBe(false);
  });

  it("lists groups in the configured order, then the others as registered", () => {
    const { registry } = setup({ groups: ["Session", "Inbox"] });
    registry.register({ id: "network.offline", label: "Offline", group: "Network", kind: "toggle" }, () => {});
    registry.register({ id: "inbox.add", label: "Add", group: "Inbox", kind: "action" }, () => {});
    registry.register({ id: "loose", label: "Loose", kind: "action" }, () => {});
    registry.register({ id: "session.role", label: "Role", group: "Session", kind: "select", options: [{ id: "a", label: "A" }] }, () => {});
    const { root } = mount();
    const groups = [...root.querySelectorAll<HTMLElement>("[data-role=dev-group]")];
    expect(groups.map((group) => group.dataset.group)).toEqual(["Session", "Inbox", "Network", "General"]);
    for (const group of groups) {
      expect(root.getElementById(group.getAttribute("aria-labelledby")!)?.textContent).toBe(group.dataset.group);
    }
  });
});

describe("presets", () => {
  const presets = [
    { id: "busy", label: "Busy inbox", steps: [{ control: "session.role", input: "viewer" }, { control: "inbox.add" }] },
    { id: "broken", label: "Broken", steps: [{ control: "session.role", input: "nobody" }] },
  ];

  it("lists presets at the top of the sheet and runs one", async () => {
    const calls: string[] = [];
    const { registry } = setup({ presets });
    registry.register({
      id: "session.role", label: "Role", kind: "select", options: [{ id: "owner", label: "Owner" }, { id: "viewer", label: "Viewer" }],
    }, (role) => {
      calls.push(`role:${role}`);
    });
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {
      calls.push("add");
    });
    const { root } = mount();
    const section = q(root, "[data-role=dev-presets]");
    expect(section.hidden).toBe(false);
    expect(sheet(root).firstElementChild?.nextElementSibling).toBe(section);
    const buttons = [...section.querySelectorAll<HTMLButtonElement>("[data-role=preset]")];
    expect(buttons.map((button) => button.textContent)).toEqual(["Busy inbox", "Broken"]);
    buttons[0]!.click();
    await settle();
    await settle();
    expect(calls).toEqual(["role:viewer", "add"]);
    expect(q(section, "[data-role=preset-status]").textContent).toBe("Busy inbox: ran 2 steps.");
    expect(q<HTMLSelectElement>(control(root, "session.role"), "select").value).toBe("viewer");

    buttons[1]!.click();
    await settle();
    const stopped = q(section, "[data-role=preset-status]");
    expect(stopped.dataset.ok).toBe("false");
    expect(stopped.textContent).toMatch(/^Broken stopped at step 1 \(session\.role\): /);
  });

  it("hides the presets section without presets", () => {
    const { registry } = setup();
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const { root } = mount();
    expect(q(root, "[data-role=dev-presets]").hidden).toBe(true);
  });
});

describe("the shortcut", () => {
  function withControls(config: Partial<DevControlsConfig>): DevControlsRegistry {
    const { registry } = setup(config);
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    return registry;
  }

  it("opens the sheet and closes it, focus returning to the Dev button", () => {
    withControls({ shortcut: "Mod+Shift+D" });
    const { root } = mount();
    expect(devButton(root).getAttribute("aria-keyshortcuts")).toBe("Control+Shift+D");
    const open = press("D", "KeyD", { ctrlKey: true, shiftKey: true });
    expect(open.defaultPrevented).toBe(true);
    expect(panel(root).hidden).toBe(false);
    expect(panel(root).dataset.panel).toBe("dev");
    expect(root.activeElement).toBe(q(root, "[data-role=panel-close]"));
    press("D", "KeyD", { ctrlKey: true, shiftKey: true }, root.activeElement!);
    expect(panel(root).hidden).toBe(true);
    expect(root.activeElement).toBe(devButton(root));
  });

  it("closes with Escape, focus returning to the Dev button", () => {
    withControls({ shortcut: "Mod+Shift+D" });
    const { root } = mount();
    press("D", "KeyD", { ctrlKey: true, shiftKey: true });
    press("Escape", "Escape", {}, root.activeElement!);
    expect(panel(root).hidden).toBe(true);
    expect(root.activeElement).toBe(devButton(root));
  });

  it("does nothing for other combinations, or without a configured shortcut", () => {
    withControls({ shortcut: "Mod+Shift+D" });
    const { root } = mount();
    expect(press("D", "KeyD", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press("D", "KeyD", { ctrlKey: true, shiftKey: true, altKey: true }).defaultPrevented).toBe(false);
    expect(panel(root).hidden).toBe(true);
    document.body.replaceChildren();

    withControls({});
    const second = mount();
    expect(devButton(second.root).hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(press("D", "KeyD", { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(panel(second.root).hidden).toBe(true);
  });

  it("does nothing while the page has no controls", () => {
    setup({ shortcut: "Mod+Shift+D" });
    const { root } = mount();
    expect(press("D", "KeyD", { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(panel(root).hidden).toBe(true);
  });
});

describe("the sheet by keyboard", () => {
  it("puts every control in the tab order with a name for each", () => {
    const { registry } = setup({ presets: [{ id: "p", label: "Scenario", steps: [] }] });
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    registry.register({ id: "role", label: "Role", kind: "select", options: [{ id: "a", label: "A" }] }, () => {});
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => {});
    const { root } = mount();
    devButton(root).click();
    const focusable = [...sheet(root).querySelectorAll<HTMLElement>("button, select, input")];
    expect(focusable.length).toBe(4);
    for (const element of focusable) {
      expect(element.tabIndex).toBe(0);
      expect(element.hasAttribute("disabled")).toBe(false);
      const named = element.textContent?.trim() || (element.id && root.querySelector(`label[for="${element.id}"]`)?.textContent);
      expect(named, element.outerHTML).toBeTruthy();
    }
  });
});

describe("parseDevShortcut", () => {
  it("reads the config's combinations", () => {
    expect(parseDevShortcut("Mod+Shift+D", true)).toMatchObject({ aria: "Shift+Meta+D", label: "⇧ ⌘ D", command: true });
    expect(parseDevShortcut("Alt+F2", false)).toMatchObject({ aria: "Alt+F2", label: "Alt F2", command: false });
    expect(parseDevShortcut("Ctrl++", false)?.aria).toBe("Control+Plus");
  });

  it("refuses text that is not a combination", () => {
    for (const text of [null, "", "D", "Shift+D", "Mod+Mod+D", "Hyper+D", "constructor+D", "Mod+Shift+DD"]) {
      expect(parseDevShortcut(text, false)).toBeNull();
    }
  });

  it("matches letters by their place on the keyboard, with exactly the modifiers named", () => {
    const shortcut = parseDevShortcut("Alt+D", true)!;
    // Option+D types "∂" on a Mac.
    expect(shortcut.matches(new KeyboardEvent("keydown", { key: "∂", code: "KeyD", altKey: true }))).toBe(true);
    expect(shortcut.matches(new KeyboardEvent("keydown", { key: "∂", code: "KeyD", altKey: true, shiftKey: true }))).toBe(false);
  });
});

describe("runs and rebuilds", () => {
  /** A handler that waits until the test lets it finish. */
  function gate() {
    let open: () => void = () => {};
    const wait = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { wait, open };
  }

  it("says each run's outcome to screen readers, a repeated one too", async () => {
    const { registry } = setup();
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const { root } = mount();
    const announcer = q(root, "[data-role=announce]");
    for (let time = 0; time < 2; time += 1) {
      q<HTMLButtonElement>(control(root, "inbox.add"), "button").click();
      await settle();
      expect(announcer.textContent).toBe("");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(announcer.textContent).toBe("Add: Done.");
    }
  });

  it("keeps a choice being applied when the sheet is rebuilt meanwhile", async () => {
    const { registry } = setup();
    const toggleGate = gate();
    const selectGate = gate();
    registry.register({ id: "offline", label: "Offline", kind: "toggle" }, () => toggleGate.wait);
    registry.register({
      id: "role", label: "Role", kind: "select", options: [{ id: "owner", label: "Owner" }, { id: "viewer", label: "Viewer" }],
    }, () => selectGate.wait);
    const { root } = mount();
    q<HTMLInputElement>(control(root, "offline"), "input").click();
    const select = q<HTMLSelectElement>(control(root, "role"), "select");
    select.value = "viewer";
    select.dispatchEvent(new Event("change"));
    await settle();
    // Another control registers (a hot update): the rows are built again while both runs are still going.
    registry.register({ id: "other", label: "Other", kind: "action" }, () => {});
    expect(q<HTMLInputElement>(control(root, "offline"), "input").checked).toBe(true);
    expect(q<HTMLSelectElement>(control(root, "role"), "select").value).toBe("viewer");
    toggleGate.open();
    selectGate.open();
    await settle();
    await settle();
    expect(registry.api.state("offline")).toBe(true);
    expect(q<HTMLInputElement>(control(root, "offline"), "input").checked).toBe(true);
    expect(q<HTMLSelectElement>(control(root, "role"), "select").value).toBe("viewer");
  });

  it("keeps a date-time being typed across snapshots and rebuilds until it is moved to", async () => {
    const clock = new DevClock({ realNow: () => Date.UTC(2026, 11, 16, 9) });
    const { registry } = setup({}, clock);
    let emit: (value: number) => void = () => {};
    registry.register({ id: "app.time", label: "App time", kind: "time" });
    registry.register({ id: "ticks", label: "Ticks", kind: "value" }, (send) => {
      emit = send;
    });
    const { root } = mount();
    const field = q<HTMLInputElement>(control(root, "app.time"), "[data-role=control-time-input]");
    field.value = "2026-12-24T08:30";
    field.dispatchEvent(new Event("input"));
    emit(1);
    registry.register({ id: "other", label: "Other", kind: "action" }, () => {});
    const rebuilt = q<HTMLInputElement>(control(root, "app.time"), "[data-role=control-time-input]");
    expect(rebuilt.value).toBe("2026-12-24T08:30");
    q<HTMLButtonElement>(control(root, "app.time"), "[data-role=control-time-set]").click();
    await settle();
    expect(clock.state().time).toBe(new Date(2026, 11, 24, 8, 30).getTime());
  });

  it("moves focus to the sheet's Close button when the focused control goes, and back when it returns", () => {
    const { registry } = setup();
    registry.register({ id: "keep", label: "Keep", kind: "action" }, () => {});
    const definition = { id: "inbox.add", label: "Add", kind: "action" } as const;
    const unregister = registry.register(definition, () => {});
    const { root } = mount();
    devButton(root).click();
    q<HTMLButtonElement>(control(root, "inbox.add"), "button").focus();
    unregister();
    expect(root.activeElement).toBe(q(root, "[data-role=panel-close]"));
    registry.register(definition, () => {});
    expect(root.activeElement).toBe(q(control(root, "inbox.add"), "button"));
  });

  it("does not confuse a preset with a control whose id looks like its focus key", () => {
    const { registry } = setup({ presets: [{ id: "a:run", label: "Scenario", steps: [] }] });
    registry.register({ id: "preset:a", label: "Tricky", kind: "action" }, () => {});
    const { root } = mount();
    devButton(root).click();
    const button = q<HTMLButtonElement>(control(root, "preset:a"), "button");
    button.focus();
    registry.register({ id: "other", label: "Other", kind: "action" }, () => {});
    expect(root.activeElement).toBe(q(control(root, "preset:a"), "button"));
  });

  it("shows a control's latest run, including one a preset made", async () => {
    let broken = true;
    const { registry } = setup({ presets: [{ id: "fix", label: "Fixed", steps: [{ control: "inbox.add" }] }] });
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {
      if (broken) throw new Error("the mock inbox is down");
    });
    const { root } = mount();
    q<HTMLButtonElement>(control(root, "inbox.add"), "button").click();
    await settle();
    expect(status(root, "inbox.add").textContent).toBe("the mock inbox is down");
    broken = false;
    q<HTMLButtonElement>(root, "[data-role=preset]").click();
    await settle();
    expect(status(root, "inbox.add").textContent).toBe("Done.");
    expect(status(root, "inbox.add").dataset.ok).toBe("true");
  });
});

describe("the stored Dev sheet", () => {
  it("stays closed on a page without controls, and opens once the page's controls register", () => {
    const first = setup();
    first.registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const before = mount();
    devButton(before.root).click();
    document.body.replaceChildren();

    // Another page of the project, without controls yet.
    const { registry } = setup();
    const { root } = mount();
    expect(panel(root).hidden).toBe(true);
    expect(q(root, ".dock").hasAttribute("data-awake")).toBe(false);
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    expect(panel(root).hidden).toBe(false);
    expect(panel(root).dataset.panel).toBe("dev");
  });

  it("stays open while a hot update unregisters and registers the controls again", () => {
    const { registry } = setup();
    const definition = { id: "inbox.add", label: "Add", kind: "action" } as const;
    const unregister = registry.register(definition, () => {});
    const { root } = mount();
    devButton(root).click();
    unregister();
    expect(panel(root).hidden).toBe(false);
    expect(q(root, "[data-role=dev-message]").hidden).toBe(false);
    registry.register(definition, () => {});
    expect(panel(root).hidden).toBe(false);
    expect(q(root, "[data-role=dev-message]").hidden).toBe(true);
  });
});

describe("more shortcuts", () => {
  it("follows a shortcut the config changes after the bar mounted", () => {
    const { registry, setConfig } = setup({ shortcut: "Mod+Shift+D" });
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const { root } = mount();
    setConfig({ shortcut: "Alt+K" });
    registry.register({ id: "other", label: "Other", kind: "action" }, () => {});
    expect(devButton(root).getAttribute("aria-keyshortcuts")).toBe("Alt+K");
    expect(press("D", "KeyD", { ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(press("k", "KeyK", { altKey: true }).defaultPrevented).toBe(true);
    expect(panel(root).hidden).toBe(false);
  });

  it("opens with an Escape-based shortcut without Escape closing it again", () => {
    const { registry } = setup({ shortcut: "Alt+Escape" });
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const { root } = mount();
    const logo = q<HTMLButtonElement>(root, "[data-role=logo]");
    logo.focus();
    press("Escape", "Escape", { altKey: true }, logo);
    expect(panel(root).hidden).toBe(false);
  });

  it("leaves AltGr typing in a text field alone", () => {
    const { registry } = setup({ shortcut: "Ctrl+Alt+Q" });
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const { root } = mount();
    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    const event = new KeyboardEvent("keydown", { key: "@", code: "KeyQ", ctrlKey: true, altKey: true, bubbles: true, composed: true, cancelable: true });
    Object.defineProperty(event, "getModifierState", { value: (name: string) => name === "AltGraph" });
    field.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(panel(root).hidden).toBe(true);
  });

  it("matches punctuation by its key, with the Shift its character needs", () => {
    const slash = parseDevShortcut("Mod+Shift+/", false)!;
    expect(slash.matches(new KeyboardEvent("keydown", { key: "?", code: "Slash", ctrlKey: true, shiftKey: true }))).toBe(true);
    const plus = parseDevShortcut("Mod++", false)!;
    expect(plus.matches(new KeyboardEvent("keydown", { key: "+", code: "Equal", ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(plus.matches(new KeyboardEvent("keydown", { key: "+", code: "NumpadAdd", ctrlKey: true }))).toBe(true);
    expect(plus.matches(new KeyboardEvent("keydown", { key: "=", code: "Equal", ctrlKey: true }))).toBe(false);
    // Option+. types "≥" on a Mac.
    const period = parseDevShortcut("Alt+.", true)!;
    expect(period.matches(new KeyboardEvent("keydown", { key: "≥", code: "Period", altKey: true }))).toBe(true);
  });
});

describe("edge cases", () => {
  it("leaves the Inbox tabs alone for an arrow-key Dev shortcut", () => {
    const { registry } = setup({ shortcut: "Ctrl+ArrowRight" });
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const { root } = mount();
    q<HTMLButtonElement>(root, "[data-role=inbox-toggle]").click();
    const tab = q<HTMLButtonElement>(root, "[data-role=inbox-tab]");
    tab.focus();
    press("ArrowRight", "ArrowRight", { ctrlKey: true }, tab);
    expect(panel(root).dataset.panel).toBe("dev");
  });

  it("shows the registry's choice when a hot update drops the option being applied", async () => {
    const { registry } = setup();
    let release: () => void = () => {};
    const definition = (options: string[]) => ({
      id: "role", label: "Role", kind: "select" as const, options: options.map((option) => ({ id: option, label: option })),
    });
    registry.register(definition(["owner", "viewer"]), () => new Promise<void>((resolve) => {
      release = resolve;
    }));
    const { root } = mount();
    const select = q<HTMLSelectElement>(control(root, "role"), "select");
    select.value = "viewer";
    select.dispatchEvent(new Event("change"));
    await settle();
    registry.register(definition(["owner", "admin"]), () => {});
    expect(q<HTMLSelectElement>(control(root, "role"), "select").value).toBe("owner");
    release();
    await settle();
  });

  it("keeps focus on the same clock preset when a hot update reorders them", () => {
    const { registry } = setup();
    const presets = [{ label: "Morning", time: "08:00" }, { label: "Evening", time: "18:00" }];
    registry.register({ id: "app.time", label: "App time", kind: "time", options: { presets } });
    const { root } = mount();
    devButton(root).click();
    q<HTMLButtonElement>(control(root, "app.time"), "[data-role=control-time-preset]").focus();
    registry.register({ id: "app.time", label: "App time", kind: "time", options: { presets: [...presets].reverse() } });
    expect((root.activeElement as HTMLElement).textContent).toBe("Morning");
  });

  it("does not pull focus back once the user has moved on from the Close button", () => {
    const { registry } = setup();
    registry.register({ id: "keep", label: "Keep", kind: "action" }, () => {});
    const definition = { id: "inbox.add", label: "Add", kind: "action" } as const;
    const unregister = registry.register(definition, () => {});
    const { root } = mount();
    devButton(root).click();
    q<HTMLButtonElement>(control(root, "inbox.add"), "button").focus();
    unregister();
    const close = q<HTMLButtonElement>(root, "[data-role=panel-close]");
    expect(root.activeElement).toBe(close);
    q<HTMLButtonElement>(control(root, "keep"), "button").focus();
    close.focus();
    registry.register(definition, () => {});
    expect(root.activeElement).toBe(close);
  });

  it("follows a config set by hand on an idle page", () => {
    const { registry, setConfig } = setup({ shortcut: "Mod+Shift+D" });
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const { root } = mount();
    setConfig({ shortcut: "Alt+K" });
    expect(press("k", "KeyK", { altKey: true }).defaultPrevented).toBe(true);
    expect(panel(root).hidden).toBe(false);
    expect(devButton(root).getAttribute("aria-keyshortcuts")).toBe("Alt+K");
  });

  it("writes early years with four digits in the date-time field", async () => {
    const { registry } = setup();
    registry.register({ id: "app.time", label: "App time", kind: "time" });
    const { root } = mount();
    await registry.api.run("app.time", "0099-02-03T09:00");
    expect(q<HTMLInputElement>(control(root, "app.time"), "[data-role=control-time-input]").value).toBe("0099-02-03T09:00");
  });
});

describe("after review", () => {
  it("gives a Dev shortcut the bar also uses to the Dev sheet alone", () => {
    const { registry } = setup({ shortcut: "Ctrl+ArrowRight" });
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const { root } = mount();
    const seen: string[] = [];
    root.addEventListener("keydown", () => seen.push("bar"));
    q<HTMLButtonElement>(root, "[data-role=logo]").focus();
    press("ArrowRight", "ArrowRight", { ctrlKey: true }, root.activeElement!);
    expect(panel(root).dataset.panel).toBe("dev");
    expect(seen).toEqual([]);
  });

  it("shows a replacement toggle's own state while a run of the earlier control under its id is going", async () => {
    const { registry } = setup();
    let release: () => void = () => {};
    registry.register({ id: "mode", label: "Mode", kind: "action" }, () => new Promise<void>((resolve) => {
      release = resolve;
    }));
    const { root } = mount();
    q<HTMLButtonElement>(control(root, "mode"), "button").click();
    await settle();
    registry.register({ id: "mode", label: "Mode", kind: "toggle", initial: true }, () => {});
    expect(q<HTMLInputElement>(control(root, "mode"), "input").checked).toBe(true);
    release();
    await settle();
  });
});

describe("a held Dev shortcut", () => {
  it("opens the sheet once and keeps its repeats from the bar's other keys", () => {
    const { registry } = setup({ shortcut: "Ctrl+Escape" });
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const { root } = mount();
    press("Escape", "Escape", { ctrlKey: true });
    expect(panel(root).hidden).toBe(false);
    const repeat = press("Escape", "Escape", { ctrlKey: true, repeat: true }, root.activeElement!);
    expect(repeat.defaultPrevented).toBe(true);
    expect(panel(root).hidden).toBe(false);
  });
});

describe("number and date controls", () => {
  const commit = (field: HTMLInputElement, value: string) => {
    field.value = value;
    field.dispatchEvent(new Event("input"));
    field.dispatchEvent(new Event("change"));
  };

  it("shows a number field with its bounds and unit, and applies a committed number", async () => {
    const { registry } = setup();
    const handler = vi.fn();
    registry.register({ id: "latency", label: "Latency", kind: "number", options: { min: 0, max: 5000, step: 50, unit: "ms" }, initial: 200 }, handler);
    const { root } = mount();
    const field = q<HTMLInputElement>(control(root, "latency"), "[data-role=control-number]");
    expect(field.type).toBe("number");
    expect([field.min, field.max, field.step, field.value]).toEqual(["0", "5000", "50", "200"]);
    expect(q(control(root, "latency"), "[data-role=control-unit]").textContent).toBe("ms");
    const hint = q(control(root, "latency"), "[data-role=control-bounds]");
    expect(hint.textContent).toBe("0 to 5000 ms, in steps of 50");
    expect(field.getAttribute("aria-describedby")).toBe(hint.id);
    expect(q(root, `label[for="${field.id}"]`).textContent).toBe("Latency");

    commit(field, "750");
    await settle();

    expect(handler).toHaveBeenCalledWith(750);
    expect(registry.state("latency")).toBe(750);
    expect(field.value).toBe("750");
    expect(status(root, "latency").dataset.ok).toBe("true");
  });

  it("shows a refused number's error inline, marks the field invalid and keeps the state", async () => {
    const { registry } = setup();
    const handler = vi.fn();
    registry.register({ id: "latency", label: "Latency", kind: "number", options: { min: 0, max: 1000, step: 50 } }, handler);
    const { root } = mount();
    const field = q<HTMLInputElement>(control(root, "latency"), "[data-role=control-number]");

    commit(field, "1200");
    await settle();
    expect(status(root, "latency").textContent).toContain("must be at most 1000");
    expect(status(root, "latency").dataset.ok).toBe("false");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.value).toBe("0");

    commit(field, "");
    await settle();
    expect(status(root, "latency").textContent).toContain("must be a finite number");

    commit(field, "100");
    await settle();
    expect(field.getAttribute("aria-invalid")).toBe("false");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(registry.state("latency")).toBe(100);
  });

  it("keeps a number being typed across snapshots until it is committed", () => {
    const { registry } = setup();
    let emit: (value: number) => void = () => {};
    registry.register({ id: "n", label: "N", kind: "number" }, () => {});
    registry.register({ id: "ticks", label: "Ticks", kind: "value" }, (send) => {
      emit = send;
    });
    const { root } = mount();
    const field = q<HTMLInputElement>(control(root, "n"), "[data-role=control-number]");
    field.value = "42";
    field.dispatchEvent(new Event("input"));
    emit(1);
    registry.register({ id: "other", label: "Other", kind: "action" }, () => {});
    expect(q<HTMLInputElement>(control(root, "n"), "[data-role=control-number]").value).toBe("42");
  });

  it("shows a date picker with its bounds, applies a chosen date and refuses one outside them", async () => {
    const { registry } = setup();
    const handler = vi.fn();
    registry.register({ id: "due", label: "Due date", kind: "date", options: { min: "2026-01-01", max: "2026-12-31" } }, handler);
    const { root } = mount();
    const field = q<HTMLInputElement>(control(root, "due"), "[data-role=control-date]");
    expect(field.type).toBe("date");
    expect([field.min, field.max, field.value]).toEqual(["2026-01-01", "2026-12-31", ""]);
    expect(q(control(root, "due"), "[data-role=control-bounds]").textContent).toBe("From 2026-01-01 to 2026-12-31");

    commit(field, "2026-03-15");
    await settle();
    expect(handler).toHaveBeenCalledWith("2026-03-15");
    expect(field.value).toBe("2026-03-15");

    commit(field, "2027-02-01");
    await settle();
    expect(status(root, "due").textContent).toContain("must be on or before 2026-12-31");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.value).toBe("2026-03-15");
    expect(registry.state("due")).toBe("2026-03-15");

    commit(field, "");
    await settle();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("keeps a date being typed as a draft until Enter or leaving the field, and leaves it alone meanwhile", async () => {
    const { registry } = setup();
    const handler = vi.fn();
    let emit: (value: number) => void = () => {};
    registry.register({ id: "due", label: "Due", kind: "date", options: { min: "2026-01-01" }, initial: "2026-03-15" }, handler);
    registry.register({ id: "ticks", label: "Ticks", kind: "value" }, (send) => {
      emit = send;
    });
    const { root } = mount();
    const field = q<HTMLInputElement>(control(root, "due"), "[data-role=control-date]");
    field.focus();
    // Each digit typed into the year makes a whole (early) date, and the browser fires change for it.
    for (const value of ["0002-03-15", "0020-03-15", "0202-03-15", "2027-03-15"]) {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: value[3]!, bubbles: true }));
      field.value = value;
      field.dispatchEvent(new Event("input"));
      field.dispatchEvent(new Event("change"));
      emit(Number(value.slice(0, 4)));
    }
    await settle();
    expect(handler).not.toHaveBeenCalled();
    expect(field.value).toBe("2027-03-15");
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(handler.mock.calls).toEqual([["2027-03-15"]]);
    expect(registry.state("due")).toBe("2027-03-15");
  });

  it("refuses a cleared date inline and shows the current date again when the field is left", async () => {
    const { registry } = setup();
    const handler = vi.fn();
    registry.register({ id: "due", label: "Due", kind: "date", initial: "2026-03-15" }, handler);
    const { root } = mount();
    const field = q<HTMLInputElement>(control(root, "due"), "[data-role=control-date]");
    field.focus();
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
    field.value = "";
    field.dispatchEvent(new Event("input"));
    field.blur();
    await settle();
    expect(handler).not.toHaveBeenCalled();
    expect(status(root, "due").textContent).toContain("must be an ISO date");
    expect(field.value).toBe("2026-03-15");
  });

  it("drops a number typed and changed back, so later state still shows", async () => {
    const { registry } = setup();
    const handler = vi.fn();
    registry.register({ id: "n", label: "N", kind: "number", initial: 5 }, handler);
    const { root } = mount();
    const field = q<HTMLInputElement>(control(root, "n"), "[data-role=control-number]");
    field.focus();
    field.value = "6";
    field.dispatchEvent(new Event("input"));
    field.value = "5";
    field.dispatchEvent(new Event("input"));
    field.blur();
    await registry.run("n", 10);
    await settle();
    expect(handler.mock.calls).toEqual([[10]]);
    expect(field.value).toBe("10");
  });

  it("applies a draft a rebuild put into a new field when that field is left", async () => {
    const { registry } = setup();
    const handler = vi.fn();
    registry.register({ id: "n", label: "N", kind: "number" }, handler);
    const { root } = mount();
    q<HTMLInputElement>(control(root, "n"), "[data-role=control-number]").focus();
    const first = q<HTMLInputElement>(control(root, "n"), "[data-role=control-number]");
    first.value = "42";
    first.dispatchEvent(new Event("input"));
    registry.register({ id: "other", label: "Other", kind: "action" }, () => {});
    const rebuilt = q<HTMLInputElement>(control(root, "n"), "[data-role=control-number]");
    expect(rebuilt).not.toBe(first);
    expect(rebuilt.value).toBe("42");
    rebuilt.focus();
    rebuilt.blur();
    await settle();
    expect(handler.mock.calls).toEqual([[42]]);
  });

  it("applies a number changed back while the run of the one before is still going", async () => {
    const { registry } = setup();
    const calls: number[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    registry.register({ id: "n", label: "N", kind: "number", initial: 5 }, (value) => (calls.push(value), held));
    const { root } = mount();
    const field = q<HTMLInputElement>(control(root, "n"), "[data-role=control-number]");
    for (const value of ["8", "5"]) {
      field.value = value;
      field.dispatchEvent(new Event("input"));
      field.dispatchEvent(new Event("change"));
    }
    release();
    await settle();
    await settle();
    expect(calls).toEqual([8, 5]);
    expect(registry.state("n")).toBe(5);
    expect(field.value).toBe("5");
  });

  /** A number control at 5 whose field is typed to 6 and back to 5 while an agent runs it with 10. */
  async function changedBackWhileAgentRuns() {
    const { registry } = setup();
    const handler = vi.fn();
    registry.register({ id: "n", label: "N", kind: "number", initial: 5 }, handler);
    const { root } = mount();
    const field = q<HTMLInputElement>(control(root, "n"), "[data-role=control-number]");
    const typeBack = () => {
      for (const value of ["6", "5"]) {
        field.value = value;
        field.dispatchEvent(new Event("input"));
      }
    };
    field.focus();
    typeBack();
    await registry.run("n", 10);
    return { registry, handler, field, typeBack };
  }

  it("applies nothing for a number changed back to where editing began, though an agent ran it meanwhile", async () => {
    const { registry, handler, field } = await changedBackWhileAgentRuns();
    field.blur();
    await settle();
    expect(handler.mock.calls).toEqual([[10]]);
    expect(registry.state("n")).toBe(10);
    expect(field.value).toBe("10");
  });

  it("shows the latest state after Enter on a number changed back to where editing began", async () => {
    const { handler, field, typeBack } = await changedBackWhileAgentRuns();
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(field.value).toBe("10");
    typeBack();
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(handler.mock.calls).toEqual([[10], [5]]);
  });

  it("shows the run still going, not a refused one made meanwhile", async () => {
    const { registry } = setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    registry.register({ id: "n", label: "N", kind: "number", options: { max: 5 } }, () => held);
    const { root } = mount();
    const field = q<HTMLInputElement>(control(root, "n"), "[data-role=control-number]");
    field.value = "4";
    field.dispatchEvent(new Event("input"));
    field.dispatchEvent(new Event("change"));
    field.value = "9";
    field.dispatchEvent(new Event("input"));
    field.dispatchEvent(new Event("change"));
    await settle();
    expect(status(root, "n").textContent).toContain("must be at most 5");
    expect(field.value).toBe("4");
    release();
    await settle();
    expect(registry.state("n")).toBe(4);
    expect(field.value).toBe("4");
  });

  it("writes each kind of bounds as a short hint", async () => {
    const { boundsText } = await import("./dev-sheet.js");
    expect(boundsText("number", { min: 1 })).toBe("At least 1");
    expect(boundsText("number", { max: 9, unit: "%" })).toBe("At most 9 %");
    expect(boundsText("number", { step: 0.5 })).toBe("In steps of 0.5");
    expect(boundsText("number", {})).toBeNull();
    expect(boundsText("date", { min: "2026-01-01" })).toBe("From 2026-01-01");
    expect(boundsText("date", { max: "2026-01-01" })).toBe("Until 2026-01-01");
  });
});

describe("who ran what, and what ran last", () => {
  const latest = (root: ShadowRoot) => [...root.querySelectorAll<HTMLElement>("[data-role=dev-control][data-latest]")].map((row) => row.dataset.control);
  const byYou = (root: ShadowRoot, id: string) => q(control(root, id), "[data-role=control-by-you]");
  const commitNumber = (field: HTMLInputElement, value: string) => {
    field.value = value;
    field.dispatchEvent(new Event("input"));
    field.dispatchEvent(new Event("change"));
  };

  it("says a preset's steps were run by you", async () => {
    const { registry } = setup({ presets: [{ id: "busy", label: "Busy", steps: [{ control: "session.role", input: "viewer" }, { control: "inbox.add" }] }] });
    registry.register({
      id: "session.role", label: "Role", kind: "select", options: [{ id: "owner", label: "Owner" }, { id: "viewer", label: "Viewer" }],
    }, () => {});
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    const { root } = mount();
    q<HTMLButtonElement>(root, "[data-role=preset]").click();
    await settle();
    await settle();
    expect(byYou(root, "session.role").hidden).toBe(false);
    expect(byYou(root, "inbox.add").hidden).toBe(false);
    expect(latest(root)).toEqual(["inbox.add"]);
  });

  it("keeps a refusal made while a preset runs once the preset finishes", async () => {
    let open: () => void = () => {};
    const wait = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { registry } = setup({ presets: [{ id: "slow", label: "Slow", steps: [{ control: "latency", input: 100 }, { control: "inbox.wait" }] }] });
    registry.register({ id: "latency", label: "Latency", kind: "number", options: { min: 0, max: 1000 } }, () => {});
    registry.register({ id: "inbox.wait", label: "Wait", kind: "action" }, () => wait);
    const { root } = mount();
    q<HTMLButtonElement>(root, "[data-role=preset]").click();
    await settle();
    commitNumber(q<HTMLInputElement>(control(root, "latency"), "[data-role=control-number]"), "1200");
    await settle();
    expect(status(root, "latency").dataset.ok).toBe("false");
    open();
    await settle();
    await settle();
    expect(q(root, "[data-role=preset-status]").textContent).toBe("Slow: ran 2 steps.");
    expect(status(root, "latency").dataset.ok).toBe("false");
    expect(status(root, "latency").textContent).toContain("must be at most 1000");
  });

  it("marks no row when the control that ran last is removed, and marks it again when it returns", async () => {
    const { registry } = setup();
    registry.register({ id: "a", label: "A", kind: "action" }, () => {});
    const bDef = { id: "b", label: "B", kind: "action" } as const;
    const unregisterB = registry.register(bDef, () => {});
    const { root } = mount();
    q<HTMLButtonElement>(control(root, "a"), "button").click();
    await settle();
    q<HTMLButtonElement>(control(root, "b"), "button").click();
    await settle();
    expect(latest(root)).toEqual(["b"]);
    unregisterB();
    await settle();
    expect(latest(root)).toEqual([]);
    registry.register(bDef, () => {});
    await settle();
    expect(latest(root)).toEqual(["b"]);
  });

  it("keeps Run by you on a result still shown after many later runs", async () => {
    const { registry } = setup();
    registry.register({ id: "a", label: "A", kind: "action" }, () => {});
    registry.register({ id: "b", label: "B", kind: "action" }, () => {});
    const { root } = mount();
    q<HTMLButtonElement>(control(root, "a"), "button").click();
    await settle();
    for (let index = 0; index < 55; index += 1) {
      q<HTMLButtonElement>(control(root, "b"), "button").click();
      await settle();
    }
    expect(byYou(root, "a").hidden).toBe(false);
    expect(byYou(root, "b").hidden).toBe(false);
  });

  it("keeps Run by you for a control that returns while its run is still in the log", async () => {
    const { registry } = setup();
    const unregister: (() => void)[] = [];
    for (let index = 0; index < 51; index += 1) {
      unregister.push(registry.register({ id: `c${index}`, label: `C${index}`, kind: "action" }, () => {}));
    }
    const { root } = mount();
    for (let index = 0; index < 50; index += 1) {
      q<HTMLButtonElement>(control(root, `c${index}`), "button").click();
      await settle();
    }
    unregister[49]!();
    await settle();
    q<HTMLButtonElement>(control(root, "c50"), "button").click();
    await settle();
    registry.register({ id: "c49", label: "C49", kind: "action" }, () => {});
    await settle();
    expect(byYou(root, "c49").hidden).toBe(false);
  });

  it("keeps Last run on the newest logged run when a later input is refused", async () => {
    const { registry } = setup();
    registry.register({ id: "inbox.add", label: "Add", kind: "action" }, () => {});
    registry.register({ id: "latency", label: "Latency", kind: "number", options: { min: 0, max: 1000 } }, () => {});
    const { root } = mount();
    q<HTMLButtonElement>(control(root, "inbox.add"), "button").click();
    await settle();
    const field = q<HTMLInputElement>(control(root, "latency"), "[data-role=control-number]");
    commitNumber(field, "100");
    await settle();
    expect(latest(root)).toEqual(["latency"]);
    commitNumber(field, "1200");
    await settle();
    expect(status(root, "latency").dataset.ok).toBe("false");
    expect(latest(root)).toEqual(["latency"]);
  });
});
