import { types } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EvidenceEvent } from "catchfn";
import { MASKED, maskEvidenceEvent } from "./mask.js";

type Errors = typeof import("./errors.js");

describe("thrownFields", () => {
  let errors: Errors;
  const stacks = new WeakMap<object, string>();
  const state = { reads: 0 };
  const read = (): string => {
    state.reads += 1;
    return "test-getter@x:7654321:8765432";
  };

  const domExceptionCode = Object.getOwnPropertyDescriptor(DOMException.prototype, "code")!.get!;
  const isDomException = (value: unknown): boolean => {
    try {
      domExceptionCode.call(value);
      return true;
    } catch {
      return false;
    }
  };

  // Node exposes `DOMException` through an accessor of the global, where a browser has a data property, which the
  // module reads; it is set as one, as a browser has it, and restored after.
  const domExceptionGlobal = Object.getOwnPropertyDescriptor(globalThis, "DOMException")!;

  // Node has neither `Error.isError` nor Firefox's `Error.prototype.stack` accessor: both are installed before the
  // module reads them, as Firefox has them, and removed after. Like Firefox's, the `Error.isError` brand-checks without
  // running code and accepts a DOMException too, and the `stack` getter walks a receiver that is not an error itself up
  // its prototype chain to find one.
  beforeAll(async () => {
    Object.defineProperty(globalThis, "DOMException", { configurable: true, writable: true, value: DOMException });
    Object.defineProperty(Error, "isError", {
      configurable: true, writable: true, value: (value: unknown) => types.isNativeError(value) || isDomException(value),
    });
    Object.defineProperty(Error.prototype, "stack", {
      configurable: true,
      get(this: object) {
        let found: object | null = Object(this) as object;
        while (found !== null && !types.isNativeError(found)) found = Object.getPrototypeOf(found) as object | null;
        return found === null ? undefined : stacks.get(found);
      },
      set(this: object, value: string) { stacks.set(this, value); },
    });
    vi.resetModules();
    errors = await import("./errors.js");
  });
  afterAll(() => {
    Reflect.deleteProperty(Error.prototype, "stack");
    Reflect.deleteProperty(Error, "isError");
    Object.defineProperty(globalThis, "DOMException", domExceptionGlobal);
  });

  /**
   * `errors.thrownFields`, with a getter planted as `Object.prototype.value` meanwhile: a descriptor field read that is
   * not its own would run it.
   */
  const fieldsOf = (value: unknown, style: "at-sign" | "v8"): ReturnType<Errors["thrownFields"]> => {
    Object.defineProperty(Object.prototype, "value", { configurable: true, get: read });
    try {
      return errors.thrownFields(value, style);
    } finally {
      Reflect.deleteProperty(Object.prototype, "value");
    }
  };

  const masked = (fields: object): unknown =>
    maskEvidenceEvent({ schemaVersion: 1, kind: "error", seq: 0, timestamp: 0, source: "error", message: MASKED, ...fields } as EvidenceEvent, "at-sign");

  it("reads an at-sign stack as the engine wrote it, own (Safari) or through Error.prototype (Firefox)", () => {
    const own = new Error("test-value");
    Object.defineProperty(own, "stack", { configurable: true, writable: true, value: "render@http://x.test/a.js?q#f:12:34\n@x:5:6" });
    expect(masked(fieldsOf(own, "at-sign"))).toMatchObject({ name: MASKED, stack: `${MASKED}:12:34\n${MASKED}:5:6` });
    const inherited = new Error("test-value");
    Reflect.deleteProperty(inherited, "stack");
    stacks.set(inherited, "render@x:7:8");
    expect(masked(fieldsOf(inherited, "at-sign"))).toMatchObject({ stack: `${MASKED}:7:8` });
    expect(state.reads).toBe(0);
  });

  it("never calls a stack, name or message accessor of the error, nor any getter or conversion of another value", () => {
    const watched = new Error("test-value");
    for (const field of ["name", "message", "stack"]) Object.defineProperty(watched, field, { configurable: true, get: read });
    expect(fieldsOf(watched, "at-sign")).toEqual({ name: MASKED, stack: MASKED });
    expect(fieldsOf(watched, "v8")).toEqual({ name: MASKED, stack: MASKED });
    const reason = { get secret() { return read(); }, toJSON: read, toString: read, valueOf: read };
    expect(fieldsOf(reason, "at-sign")).toEqual({ value: MASKED });
    expect(fieldsOf(undefined, "at-sign")).toEqual({ value: MASKED });
    expect(fieldsOf(null, "at-sign")).toEqual({ value: MASKED });
    expect(state.reads).toBe(0);
  });

  it("never calls the stack accessor on a DOMException, so no proxy trap of its prototype chain runs; an own stack is kept", () => {
    const traps = { count: 0 };
    const counted = new Proxy(DOMException.prototype, Object.fromEntries(
      (["get", "getPrototypeOf", "getOwnPropertyDescriptor", "has", "ownKeys"] as const).map((trap) => [trap, (...args: unknown[]) => {
        traps.count += 1;
        return (Reflect[trap] as (...a: unknown[]) => unknown)(...args);
      }]),
    ));
    const exception = new DOMException("test-value", "test-name");
    Reflect.deleteProperty(exception, "stack");
    Object.setPrototypeOf(exception, counted);
    stacks.set(exception, "render@x:7:8");
    expect(fieldsOf(exception, "at-sign")).toEqual({ name: MASKED, stack: MASKED });
    const own = new DOMException("test-value");
    Object.defineProperty(own, "stack", { configurable: true, writable: true, value: "render@x:7:8" });
    expect(masked(fieldsOf(own, "at-sign"))).toMatchObject({ name: MASKED, stack: `${MASKED}:7:8` });
    const nested = new DOMException("test-value");
    Reflect.deleteProperty(nested, "stack");
    Object.setPrototypeOf(nested, Object.create(counted) as object);
    stacks.set(nested, "render@x:7:8");
    expect(fieldsOf(nested, "at-sign")).toEqual({ name: MASKED, stack: MASKED });
    class SubclassError extends Error {}
    const subclass = new SubclassError("test-value");
    Reflect.deleteProperty(subclass, "stack");
    stacks.set(subclass, "render@x:7:8");
    expect(masked(fieldsOf(subclass, "at-sign"))).toMatchObject({ stack: `${MASKED}:7:8` });
    expect(traps.count).toBe(0);
    expect(state.reads).toBe(0);
  });

  it("keeps at most MAX_STACK_CHARS of a stack, cut after a whole line", () => {
    const long = new Error("test-value");
    const frame = "f@x:1:2\n";
    Object.defineProperty(long, "stack", { configurable: true, writable: true, value: frame.repeat(200_000) });
    const { stack } = fieldsOf(long, "at-sign");
    expect(stack!.length).toBeLessThanOrEqual(errors.MAX_STACK_CHARS);
    expect(stack!.length % frame.length).toBe(frame.length - 1);
    Object.defineProperty(long, "stack", { configurable: true, writable: true, value: "x".repeat(1_000_000) });
    expect(fieldsOf(long, "at-sign").stack).toBe("");
  });

  // The built-in precondition the module documents: a built-in it takes when it loads runs as the page held it then,
  // and one replaced later is not called for a thrown value; the global `Error` and its `stack`, which the stack-style
  // probe looks up the first time a style is needed, run whatever the page installed by then.
  it("calls a taken built-in the page replaced before the bar loaded, not one replaced after, and the live Error", async () => {
    const calls = { isError: 0, code: 0, stack: 0, probe: 0, probeStack: 0 };
    const isError = Object.getOwnPropertyDescriptor(Error, "isError")!;
    const code = Object.getOwnPropertyDescriptor(DOMException.prototype, "code")!;
    const stack = Object.getOwnPropertyDescriptor(Error.prototype, "stack")!;
    const counted = <K extends keyof typeof calls>(key: K, original: (this: unknown, ...args: never[]) => unknown) =>
      function (this: unknown, ...args: never[]): unknown {
        calls[key] += 1;
        return Reflect.apply(original, this, args);
      };
    const error = new Error("test-value");
    Reflect.deleteProperty(error, "stack");
    stacks.set(error, "render@x:7:8");
    Object.defineProperty(Error, "isError", { ...isError, value: counted("isError", isError.value as () => boolean) });
    Object.defineProperty(DOMException.prototype, "code", { ...code, get: counted("code", code.get!) });
    Object.defineProperty(Error.prototype, "stack", { ...stack, get: counted("stack", stack.get!) });
    // Counts are taken as each call returns: the matchers may call `Error.isError` themselves.
    let replacedLater: typeof calls;
    let replacedEarlier: typeof calls;
    let probeAvoided: typeof calls;
    try {
      const replacedAfterLoad = fieldsOf(error, "at-sign");
      replacedLater = { ...calls };
      vi.resetModules();
      const replacedBeforeLoad: Errors = await import("./errors.js");
      const fields = replacedBeforeLoad.thrownFields(error, "at-sign");
      replacedEarlier = { ...calls };
      // Replaced after load, as Firefox writes a stack: through `Error.prototype`, the error having none of its own.
      Object.defineProperty(Error.prototype, "stack", { ...stack, get: counted("probeStack", stack.get!) });
      const PlatformError = Error;
      globalThis.Error = class extends PlatformError {
        constructor(message?: string) {
          super(message);
          Reflect.deleteProperty(this, "stack");
          calls.probe += 1;
        }
      } as ErrorConstructor;
      try {
        replacedBeforeLoad.thrownFields(error, "at-sign");
        probeAvoided = { ...calls };
        replacedBeforeLoad.thrownFields(error);
      } finally {
        globalThis.Error = PlatformError;
      }
      expect(masked(replacedAfterLoad)).toMatchObject({ name: MASKED, stack: `${MASKED}:7:8` });
      expect(masked(fields)).toMatchObject({ name: MASKED, stack: `${MASKED}:7:8` });
    } finally {
      Object.defineProperty(Error, "isError", isError);
      Object.defineProperty(DOMException.prototype, "code", code);
      Object.defineProperty(Error.prototype, "stack", stack);
    }
    expect(replacedLater).toEqual({ isError: 0, code: 0, stack: 0, probe: 0, probeStack: 0 });
    expect(replacedEarlier).toEqual({ isError: 1, code: 1, stack: 1, probe: 0, probeStack: 0 });
    // A thrown error's stack is read with the getter taken at load, never the later one; the probe reads the later one.
    expect(probeAvoided).toMatchObject({ stack: 2, probe: 0, probeStack: 0 });
    // The probe's own error has no stack here, so stacks are masked whole and the thrown one is not read again.
    expect(calls).toMatchObject({ stack: 2, probe: 1, probeStack: 1 });
    expect(state.reads).toBe(0);
  });
});
