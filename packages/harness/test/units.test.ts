import { describe, expect, it } from "vitest";

import { buildAgentEnvironment } from "../src/environment.js";
import { EventQueue } from "../src/queue.js";
import type { AgentEvent } from "../src/index.js";
import { meetsVersionFloor, parseVersion } from "../src/version.js";

const delta = (messageId: string, text: string): AgentEvent => ({ type: "message.delta", turnId: "turn-1", messageId, text });

describe("EventQueue", () => {
  it("joins consecutive deltas of one message while nobody is reading", async () => {
    const queue = new EventQueue();
    queue.push(delta("a", "Hel"));
    queue.push(delta("a", "lo"));
    queue.push(delta("b", "Hi"));
    queue.push({ type: "turn.started", turnId: "turn-2" });
    queue.push(delta("b", "!"));
    queue.end();
    const events: AgentEvent[] = [];
    for await (const event of queue) events.push(event);
    expect(events).toEqual([delta("a", "Hello"), delta("b", "Hi"), { type: "turn.started", turnId: "turn-2" }, delta("b", "!")]);
  });

  it("hands each event to a waiting reader as it arrives", async () => {
    const queue = new EventQueue();
    const iterator = queue[Symbol.asyncIterator]();
    const first = iterator.next();
    queue.push(delta("a", "one"));
    expect(await first).toEqual({ value: delta("a", "one"), done: false });
    const second = iterator.next();
    queue.push(delta("a", "two"));
    expect(await second).toEqual({ value: delta("a", "two"), done: false });
    const last = iterator.next();
    queue.end();
    expect((await last).done).toBe(true);
  });

  it("allows one consumer only", () => {
    const queue = new EventQueue();
    queue[Symbol.asyncIterator]();
    expect(() => queue[Symbol.asyncIterator]()).toThrow("one consumer");
  });
});

describe("buildAgentEnvironment", () => {
  const source = {
    PATH: "/usr/bin", HOME: "/home/person", LANG: "en_US.UTF-8", LC_ALL: "C", https_proxy: "http://proxy.example:8080",
    ANTHROPIC_API_KEY: "example-api-key", OPENAI_API_KEY: "example-api-key", CLAUDECODE: "1", CODEX_HOME: "/elsewhere", EXTRA_NAME: "extra",
  };

  it("passes only the fixed names, LC_ variables, allowed extras and the home variable", () => {
    expect(buildAgentEnvironment({ homeVariable: "CODEX_HOME", home: "/homes/codex-work", envAllowlist: ["EXTRA_NAME", "NOT_SET"], source })).toEqual({
      PATH: "/usr/bin", HOME: "/home/person", LANG: "en_US.UTF-8", LC_ALL: "C", https_proxy: "http://proxy.example:8080", EXTRA_NAME: "extra", CODEX_HOME: "/homes/codex-work",
    });
  });

  it("leaves the home variable unset for the default home, even when the caller has it set", () => {
    expect(buildAgentEnvironment({ homeVariable: "CODEX_HOME", home: null, envAllowlist: [], source })).not.toHaveProperty("CODEX_HOME");
  });
});

describe("versions", () => {
  it.each([
    ["2.1.355 (Claude Code)", "2.1.355"],
    ["codex-cli 0.180.0", "0.180.0"],
    ["no version here", null],
  ])("reads %s", (text, version) => {
    expect(parseVersion(text)).toBe(version);
  });

  it.each([
    ["2.1.314", "2.1.314", true],
    ["2.2.0", "2.1.314", true],
    ["2.1.99", "2.1.314", false],
    ["0.99.9", "0.180.0", false],
    ["1.0.0", "0.180.0", true],
  ])("%s against floor %s", (version, floor, expected) => {
    expect(meetsVersionFloor(version, floor)).toBe(expected);
  });
});

it("reads only own allowed names and reserves the selected home even when allowlisted", () => {
  const source = Object.assign(Object.create({ PATH: "test-path", EXTRA: "test-extra" }), { CODEX_HOME: "/other", LC_ALL: "C" });
  expect(buildAgentEnvironment({ source, homeVariable: "CODEX_HOME", home: null, envAllowlist: ["CODEX_HOME", "EXTRA"] })).toEqual({ LC_ALL: "C" });
});
