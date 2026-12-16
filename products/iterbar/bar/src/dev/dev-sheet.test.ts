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
  const normalized = normalizeDevControlsConfig(config);
  const registry = createDevControlsRegistry({ now: () => 0, clock, config: () => normalized });
  // The variants part of the page API: a page without slots.
  const pageApi = {
    schemaVersion: 2,
    getSnapshot: () => ({ schemaVersion: 2, slots: [], warnings: [] }),
    select: () => {},
    subscribe: () => () => {},
  };
  installControlsApi(registry, pageApi);
  (window as unknown as Record<string, unknown>)[PAGE_API] = pageApi;
  return { registry, clock };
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
