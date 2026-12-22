import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storedAppearance, type Appearance } from "../theme/appearance";
import { createHostClient, type HostClient } from "./api";
import { AppearanceSetting } from "./appearance.svelte";
import { HostSession } from "./session.svelte";
import Settings from "./Settings.svelte";

const theme = () => document.documentElement.dataset.theme;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
});
afterEach(cleanup);

describe("the appearance setting", () => {
  it("reads and saves through the host settings API", async () => {
    let saved = "dark";
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") saved = (JSON.parse(String(init.body)) as { appearance: string }).appearance;
      return Response.json({ editor: null, appearance: saved });
    });
    const setting = new AppearanceSetting(createHostClient(fetcher as unknown as typeof fetch));
    await setting.refresh();
    expect(setting.value).toBe("dark");
    expect(theme()).toBe("dark");
    await setting.set("light");
    expect(fetcher).toHaveBeenLastCalledWith("/api/settings", expect.objectContaining({ method: "PUT", body: '{"appearance":"light"}' }));
    expect(theme()).toBe("light");
    // An unknown stored value reads as system.
    saved = "sepia";
    await setting.refresh();
    expect(setting.value).toBe("system");
  });

  it("does not let an older read undo a newer choice", async () => {
    const read = deferred<Appearance>();
    const setting = new AppearanceSetting({ getAppearance: () => read.promise, setAppearance: async (value) => value });
    const refreshing = setting.refresh();
    await setting.set("dark");
    read.resolve("light");
    await refreshing;
    expect(setting.value).toBe("dark");
    expect(theme()).toBe("dark");
  });

  it("saves one choice at a time and ends on the last one", async () => {
    const first = deferred<Appearance>();
    const setAppearance = vi.fn<NonNullable<HostClient["setAppearance"]>>()
      .mockReturnValueOnce(first.promise)
      .mockImplementation(async (value) => value);
    const setting = new AppearanceSetting({ getAppearance: async () => "system", setAppearance });
    const saving = setting.set("dark");
    void setting.set("system");
    void setting.set("light");
    expect(theme()).toBe("light");
    expect(setAppearance).toHaveBeenCalledTimes(1);
    first.reject(new Error("offline"));
    await saving;
    expect(setAppearance.mock.calls).toEqual([["dark"], ["light"]]);
    expect(setting.value).toBe("light");
    expect(setting.error).toBeNull();
  });

  it("returns to the saved appearance and says so when a save fails", async () => {
    const setting = new AppearanceSetting({
      getAppearance: async () => "light",
      setAppearance: async () => { throw new Error("disk full"); },
    });
    await setting.refresh();
    await setting.set("dark");
    expect(setting.value).toBe("light");
    expect(theme()).toBe("light");
    expect(setting.error).toBe("Could not save the appearance. disk full");
  });

  it("keeps the choice when the host saved it but the reply was lost", async () => {
    let saved: Appearance = "light";
    const setting = new AppearanceSetting({
      getAppearance: async () => saved,
      setAppearance: async (value) => { saved = value; throw new Error("connection reset"); },
    });
    await setting.set("dark");
    expect(setting.value).toBe("dark");
    expect(theme()).toBe("dark");
    expect(setting.error).toBeNull();
  });

  it("drops the failure message once a later read shows the host has the choice", async () => {
    let online = false;
    const setting = new AppearanceSetting({
      getAppearance: async () => { if (!online) throw new Error("offline"); return "dark"; },
      setAppearance: async () => { throw new Error("connection reset"); },
    });
    await setting.set("dark");
    expect(setting.error).toBe("Could not save the appearance. connection reset");
    online = true;
    await setting.refresh();
    expect(setting.value).toBe("dark");
    expect(setting.error).toBeNull();
  });

  it("reads again after a save when the window was focused during it", async () => {
    const reply = deferred<Appearance>();
    const setting = new AppearanceSetting({ getAppearance: async () => "dark", setAppearance: () => reply.promise });
    const saving = setting.set("light");
    await setting.refresh();
    expect(theme()).toBe("light");
    reply.resolve("light");
    await saving;
    // Another window saved Dark in the meantime.
    expect(setting.value).toBe("dark");
    expect(theme()).toBe("dark");
  });

  it("keeps a choice for the next page load only once the host has it", async () => {
    const reply = deferred<Appearance>();
    const setting = new AppearanceSetting({ setAppearance: () => reply.promise });
    const saving = setting.set("dark");
    expect(theme()).toBe("dark");
    expect(storedAppearance()).toBe("system");
    reply.resolve("dark");
    await saving;
    expect(storedAppearance()).toBe("dark");
  });

  it("leaves a newer choice another tab kept alone when the host cannot be reached", async () => {
    const setting = new AppearanceSetting({
      getAppearance: async () => { throw new Error("offline"); },
      setAppearance: async () => { throw new Error("offline"); },
    });
    localStorage.setItem("diffpanel:appearance", "dark");
    await setting.set("light");
    expect(setting.value).toBe("system");
    expect(setting.error).toBe("Could not save the appearance. offline");
    expect(storedAppearance()).toBe("dark");
  });

  it("saves the next choice while the read after a failed save hangs, and ignores that read", async () => {
    const read = deferred<Appearance>();
    const setAppearance = vi.fn(async (value: Appearance) => value).mockRejectedValueOnce(new Error("offline"));
    const setting = new AppearanceSetting({ getAppearance: () => read.promise, setAppearance });
    const failed = setting.set("dark");
    await vi.waitFor(() => expect(setAppearance).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    await setting.set("light");
    expect(setAppearance).toHaveBeenLastCalledWith("light");
    read.resolve("dark");
    await failed;
    expect(setting.value).toBe("light");
    expect(theme()).toBe("light");
    expect(setting.error).toBeNull();
  });

  it("does not pretend to save on a host that answers without an appearance", async () => {
    const host = createHostClient((async () => Response.json({ editor: null })) as unknown as typeof fetch);
    const read = new AppearanceSetting(host);
    await read.refresh();
    expect(read.canSet).toBe(false);
    const saved = new AppearanceSetting(host);
    await saved.set("dark");
    expect(saved.canSet).toBe(false);
    expect(saved.value).toBe("system");
    expect(theme()).toBe("light");
    expect(storedAppearance()).toBe("system");
  });
});

describe("the Appearance control in Settings", () => {
  const client = (extra: Partial<HostClient>): HostClient => ({
    getHost: () => new Promise(() => undefined),
    getSettings: async () => ({ editor: null }),
    rescan: () => new Promise(() => undefined),
    setEditor: async (editor) => ({ editor }),
    getRepositories: async () => ({ repositories: [] }),
    ...extra,
  });

  it("offers System, Light and Dark, and applies and saves the one picked", async () => {
    const setAppearance = vi.fn(async (value: Appearance) => value);
    const session = new HostSession(client({ getAppearance: async () => "system", setAppearance }));
    render(Settings, { session, onclose: () => undefined });
    const radio = (name: string) => screen.getByRole<HTMLInputElement>("radio", { name, hidden: true });
    expect(["System", "Light", "Dark"].map((name) => radio(name).checked)).toEqual([true, false, false]);
    await fireEvent.click(radio("Dark"));
    expect(theme()).toBe("dark");
    expect(setAppearance).toHaveBeenCalledWith("dark");
    await waitFor(() => expect(["System", "Light", "Dark"].map((name) => radio(name).checked)).toEqual([false, false, true]));
  });

  it("is left out when the host does not keep the appearance", () => {
    render(Settings, { session: new HostSession(client({})), onclose: () => undefined });
    expect(screen.queryByRole("radiogroup", { name: "Appearance", hidden: true })).toBeNull();
  });
});
