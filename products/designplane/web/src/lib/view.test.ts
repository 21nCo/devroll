import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceState } from "../state/appearance.svelte";
import { APPEARANCE_STORAGE_KEY } from "../theme/appearance";
import { createViewApi, viewKeeper, viewStorage, type ViewApi } from "./view";

function fakeApi() {
  const answers: (() => void)[] = [];
  const save = vi.fn<ViewApi["save"]>(() => new Promise((done) => answers.push(done)));
  return { api: { load: vi.fn(async () => ({})), save }, save, answer: async () => { answers.shift()!(); await new Promise((done) => setTimeout(done)); } };
}

beforeEach(() => localStorage.clear());

describe("view settings", () => {
  it("asks the daemon with the page's key, and starts with the defaults when it gives nothing usable", async () => {
    const answers = [
      () => new Response(JSON.stringify({ view: { panelWidth: 520 } })),
      () => new Response(JSON.stringify({ view: { panelWidth: "<b>" } })),
      () => new Response("{}", { status: 500 }),
      () => { throw new TypeError("gone"); },
    ];
    const fetch = vi.fn(async () => answers.shift()!());
    const api = createViewApi({ key: "test-page-key", fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(api.load()).resolves.toEqual({ panelWidth: 520 });
    expect(fetch).toHaveBeenCalledWith("/view", { method: "GET", credentials: "omit", headers: { Authorization: "Bearer test-page-key" } });
    for (let left = answers.length; left > 0; left -= 1) await expect(api.load()).resolves.toEqual({});
  });

  it("sends only what changed, one request at a time, with the last value of each", async () => {
    const { api, save, answer } = fakeApi();
    const storage = viewStorage({ panelWidth: 520, pageViews: { landing: "live" } }, viewKeeper(api));
    expect(storage.getItem("panelWidth")).toBe("520");
    expect(storage.getItem("pageViews")).toBe('{"landing":"live"}');
    expect(viewStorage({}, viewKeeper(api)).getItem("panelWidth")).toBeNull();

    for (const width of [500, 480, 460]) storage.setItem("panelWidth", String(width));
    storage.setItem("pageViews", '{"landing":"both"}');
    expect(save.mock.calls).toEqual([[{ panelWidth: 500 }]]);
    await answer();
    expect(save.mock.calls.slice(1)).toEqual([[{ panelWidth: 460, pageViews: { landing: "both" } }]]);
    await answer();
    expect(save).toHaveBeenCalledTimes(2);
    expect(storage.getItem("panelWidth")).toBe("460");
  });

  it("goes on after a change that could not be kept", async () => {
    const save = vi.fn<ViewApi["save"]>().mockRejectedValueOnce(new Error("gone")).mockResolvedValue(undefined);
    const keep = viewKeeper({ load: async () => ({}), save });
    keep({ panelWidth: 400 });
    await new Promise((done) => setTimeout(done));
    keep({ appearance: "dark" });
    expect(save).toHaveBeenLastCalledWith({ appearance: "dark" });
  });

  it("takes the project's theme over what an earlier program left at this address, and keeps a new choice", () => {
    const show = vi.fn();
    const keep = vi.fn();
    localStorage.setItem(APPEARANCE_STORAGE_KEY, "light");
    const appearance = new AppearanceState(show);
    appearance.follow("dark", keep);
    expect(appearance.choice).toBe("dark");
    expect(show).toHaveBeenLastCalledWith("dark");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe("dark");
    expect(keep).not.toHaveBeenCalled();
    appearance.choose("light");
    expect(keep).toHaveBeenCalledExactlyOnceWith({ appearance: "light" });
    appearance.follow(undefined, keep);
    expect(appearance.choice).toBe("system");
  });
});

describe("what is not saved yet", () => {
  const settled = () => new Promise((done) => setTimeout(done));
  const leave = () => window.dispatchEvent(new Event("pagehide"));
  beforeEach(() => sessionStorage.clear());

  it("never goes into the browser's storage, which a later program at this address could read", async () => {
    const written = vi.spyOn(Storage.prototype, "setItem");
    const { api, answer } = fakeApi();
    const storage = viewStorage({}, viewKeeper(api));
    storage.setItem("pageViews", '{"landing":"both"}');
    storage.setItem("panelWidth", "480");
    leave();
    await answer();
    expect(written).not.toHaveBeenCalled();
    expect([sessionStorage.length, localStorage.length]).toEqual([0, 0]);
    written.mockRestore();
  });

  it("is sent as the page goes, with the change that was still on its way, and only what changed", () => {
    const { api, save } = fakeApi();
    const storage = viewStorage({ appearance: "dark", panelWidth: 520 }, viewKeeper(api));
    storage.setItem("pageViews", '{"landing":"both"}');
    storage.setItem("panelWidth", "480");
    storage.setItem("pageViews", '{"landing":"live"}');
    leave();
    expect(save.mock.calls).toEqual([[{ pageViews: { landing: "both" } }], [{ pageViews: { landing: "live" }, panelWidth: 480 }, true]]);
  });

  it("is let go value by value once the daemon has it", async () => {
    const { api, save, answer } = fakeApi();
    const keep = viewKeeper(api);
    keep({ panelWidth: 480, appearance: "dark" });
    keep({ panelWidth: 460 });
    await answer();
    leave();
    expect(save).toHaveBeenLastCalledWith({ panelWidth: 460 }, true);
    await answer();
    const sent = save.mock.calls.length;
    leave();
    expect(save).toHaveBeenCalledTimes(sent);
  });

  it("is tried once more as the page goes after a failed save, and not before", async () => {
    const save = vi.fn<ViewApi["save"]>().mockRejectedValue(new Error("gone"));
    const keep = viewKeeper({ load: async () => ({}), save });
    keep({ panelWidth: 480 });
    await settled();
    expect(save).toHaveBeenCalledTimes(1);
    leave();
    await settled();
    expect(save.mock.calls.slice(1)).toEqual([[{ panelWidth: 480 }, true]]);
  });

  it("an older value that failed does not come back over a newer one that was saved", async () => {
    const save = vi.fn<ViewApi["save"]>().mockRejectedValueOnce(new Error("gone")).mockResolvedValue(undefined);
    const keep = viewKeeper({ load: async () => ({}), save });
    keep({ panelWidth: 480 });
    await settled();
    keep({ panelWidth: 460 });
    await settled();
    leave();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("leaves in a request that outlives the page", async () => {
    const fetch = vi.fn(async () => new Response("{}"));
    const api = createViewApi({ key: "test-page-key", fetch: fetch as unknown as typeof globalThis.fetch });
    await api.save({ panelWidth: 480 }, true);
    expect(fetch).toHaveBeenLastCalledWith("/view", expect.objectContaining({ method: "POST", keepalive: true, body: '{"panelWidth":480}' }));
  });
});
