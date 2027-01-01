import { describe, expect, it } from "vitest";
import { PAGE_INPUT_LIMITS, readPageInput } from "./contract.js";

const NONCE = "nonce-1";
const read = (body: object, envelope: object = { dp: 1, nonce: NONCE }) => readPageInput({ ...envelope, ...body }, NONCE);
const wheel = { type: "wheel", x: 10, y: 20, deltaX: -3, deltaY: 40, zoom: false };

describe("readPageInput", () => {
  it("reads each message a page may send, without the envelope and without fields it does not know", () => {
    for (const body of [
      { type: "press" }, wheel, { ...wheel, zoom: true }, { type: "space", held: true }, { type: "space", held: false },
      { type: "link", path: "/" }, { type: "link", path: "/pricing?plan=pro&from=%2Fapp#faq" },
    ]) expect(read(body), JSON.stringify(body)).toEqual(body);
    expect(read({ type: "press", tile: "landing/hero", run: "now" })).toEqual({ type: "press" });
  });

  it("drops a message without this page's token or envelope", () => {
    for (const envelope of [{}, { dp: 1 }, { dp: 1, nonce: "nonce-2" }, { dp: 1, nonce: "" }, { dp: 1, nonce: [NONCE] }, { dp: 2, nonce: NONCE }, { dp: "1", nonce: NONCE }]) {
      expect(read({ type: "press" }, envelope), JSON.stringify(envelope)).toBeNull();
    }
    expect(readPageInput({ dp: 1, nonce: "", type: "press" }, "")).toBeNull();
    for (const data of [null, undefined, "press", 7, true, [], [{ dp: 1, nonce: NONCE, type: "press" }]]) expect(readPageInput(data, NONCE)).toBeNull();
  });

  it("drops a made-up message", () => {
    for (const type of ["drag", "Press", "", "navigate", "ready", "__proto__", "constructor", null, 1, ["press"]]) expect(read({ type }), String(type)).toBeNull();
    expect(read({})).toBeNull();
  });

  it("drops a wheel step with a field of the wrong type or out of range", () => {
    const wrong: object[] = [
      ...["x", "y", "deltaX", "deltaY"].flatMap((field) => ["1", null, undefined, Number.NaN, Number.POSITIVE_INFINITY, {}, []].map((value) => ({ [field]: value }))),
      { x: -1 }, { x: PAGE_INPUT_LIMITS.x + 1 }, { y: -1 }, { y: PAGE_INPUT_LIMITS.y + 1 },
      ...["deltaX", "deltaY"].flatMap((field) => [{ [field]: PAGE_INPUT_LIMITS.delta + 1 }, { [field]: -PAGE_INPUT_LIMITS.delta - 1 }]),
      { zoom: "false" }, { zoom: 0 }, { zoom: undefined },
    ];
    for (const change of wrong) expect(read({ ...wheel, ...change }), JSON.stringify(change)).toBeNull();
    const most = { ...wheel, x: PAGE_INPUT_LIMITS.x, y: PAGE_INPUT_LIMITS.y, deltaX: -PAGE_INPUT_LIMITS.delta, deltaY: PAGE_INPUT_LIMITS.delta };
    expect(read(most)).toEqual(most);
  });

  it("drops Space without a plain yes or no", () => {
    for (const held of [undefined, null, 1, "true"]) expect(read({ type: "space", held }), String(held)).toBeNull();
  });

  it("drops a link that is no path of this app, or too long", () => {
    for (const path of [
      "", "pricing", "//example.com", "/\\example.com", "https://example.com/", "javascript:alert(1)", " /pricing", "/pri cing", "/pricing\n", "/pri\u0000cing", "/pri\u007fcing",
      `/${"a".repeat(PAGE_INPUT_LIMITS.path)}`, null, 7, undefined, ["/pricing"],
    ]) expect(read({ type: "link", path }), JSON.stringify(path)).toBeNull();
    const longest = `/${"a".repeat(PAGE_INPUT_LIMITS.path - 1)}`;
    expect(read({ type: "link", path: longest })).toEqual({ type: "link", path: longest });
  });

  it("reads the parts of a page up to a limit, and drops them when one has a size without sense", () => {
    const part = { x: -4, y: 20.5, width: 560, height: 294, corners: [12, 12, 0, 0], covers: false, asset: { type: "card", width: 560, height: 294, cut: [0, 0.05, 0, 0.05] }, tag: "end" };
    const most = { type: "marks", parts: Array.from({ length: PAGE_INPUT_LIMITS.parts }, () => part) };
    expect(read(most)).toEqual(most);
    expect(read({ type: "marks", parts: [] })).toEqual({ type: "marks", parts: [] });
    expect(read({ type: "marks", parts: [...most.parts, part] })).toBeNull();
    for (const change of [{ width: 0 }, { height: -1 }, { width: Infinity }, { x: NaN }, { width: PAGE_INPUT_LIMITS.x + 1 }, { corners: [1, 2] }, { tag: "over" }, { asset: { ...part.asset, cut: [0, 2, 0, 0] } }]) {
      expect(read({ type: "marks", parts: [{ ...part, ...change }] }), JSON.stringify(change)).toBeNull();
    }
  });
});
