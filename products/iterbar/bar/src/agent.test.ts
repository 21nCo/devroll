import { messageContextSchema } from "@devroll/iteration";
import { IterationRequestError } from "@devroll/iteration/client";
import { describe, expect, it } from "vitest";
import {
  AgentProbe, AgentProbeError, agentProblem, agentReplied, askState, CONTEXT_REPLY_LIMIT, CONTEXT_TEXT_LENGTH, daemonRunsAgent,
  feedbackAgentContext, feedbackIdOf, isAgentAnswer, otherAgentClaim, otherAgentNote, threadOfFeedback,
} from "./agent.js";
import { SCHEMA_VERSION } from "@iterbar/core";
import { AT, feedback, thread } from "./agent-test-helpers.js";
import { BAR_CSS } from "./theme.js";
import { replyText, statusLabel } from "./threads.js";

const reply = (index: number, kind: "user" | "agent", text: string, name: string | null = null) =>
  ({ id: `reply_${String(index).padStart(6, "0")}`, author: { kind, name }, text, createdAt: AT });

describe("what the built-in agent is told about a feedback item", () => {
  it("carries the page, the element with its source, the variants, the comment and where the screenshot is", () => {
    const context = feedbackAgentContext(feedback());
    expect(messageContextSchema.parse(context)).toEqual(context);
    expect(context).toMatchObject({
      pageUrl: "http://localhost:5173/pricing",
      target: { selector: "main > h1", sourceLocation: { path: "src/routes/Pricing.tsx", line: 12, column: 5 } },
      activeVariants: { hero: "bold" },
      surface: {
        feedbackId: "fb_0123456789", kind: "comment", comment: "Make the heading bigger",
        screenshot: ".iterbar/feedback/fb_0123456789/attachments/att_0123456789.png",
      },
    });
    expect(context.surface).not.toHaveProperty("replies");
    expect(context.surface).not.toHaveProperty("status");
    expect(context.surface).not.toHaveProperty("choice");
  });

  it("carries the latest replies, clipped, with who wrote each", () => {
    const replies = Array.from({ length: CONTEXT_REPLY_LIMIT + 2 }, (_, index) =>
      (index % 2 === 0 ? reply(index, "agent", `Answer ${index} ${"x".repeat(CONTEXT_TEXT_LENGTH)}`, "Codex") : reply(index, "user", `Question ${index}`)));
    const { surface } = feedbackAgentContext(feedback({ replies, status: "needs-info" }));
    const carried = surface?.replies as { by: string; text: string }[];
    expect(carried).toHaveLength(CONTEXT_REPLY_LIMIT);
    expect(carried[0]).toMatchObject({ by: "Codex" });
    expect(carried[0]?.text).toHaveLength(CONTEXT_TEXT_LENGTH);
    expect(carried[1]).toEqual({ by: "user", text: "Question 3" });
    expect(carried.at(-1)).toEqual({ by: "user", text: `Question ${CONTEXT_REPLY_LIMIT + 1}` });
  });

  it("describes a variant choice without a note, a target or a screenshot", () => {
    const context = feedbackAgentContext(feedback({
      kind: "choose_variant", text: "", choice: { slot: "hero", variant: "bold" }, target: null, screenshot: null,
      screenshotUnavailableReason: "Capture was blocked by the page",
    }));
    expect(messageContextSchema.parse(context)).toEqual(context);
    expect(context.target).toBeNull();
    expect(context.surface).toEqual({ feedbackId: "fb_0123456789", kind: "choose_variant", choice: "hero=bold" });
  });
});

describe("finding a feedback item's conversation with the built-in agent", () => {
  it("shows inline code as plain text only in the mirrored answer, keeping the original for matching", () => {
    const text = "Edited `src/main.ts` and `<b>`. Left ` unfinished.";
    const answer = reply(1, "agent", text, "Claude Code in the bar");
    expect(replyText(answer)).toBe("Edited src/main.ts and <b>. Left ` unfinished.");
    expect(replyText(reply(2, "user", text))).toBe(text);
    expect(isAgentAnswer(answer, thread("thread-1", "fb_0123456789", [text]))).toBe(true);
  });

  it("uses the high-contrast accent pair for pressed Ask agent, including on hover in both themes", () => {
    expect(BAR_CSS).toContain('.icon.action.ask-agent[aria-pressed="true"] { background: var(--ib-accent); color: var(--ib-accent-fg); filter: none; }');
    // Light, automatic dark and explicit dark use the same pair. Relative luminance of the sRGB channels.
    expect(BAR_CSS.match(/--ib-accent: hsl\(239 55% 58%\)/g)).toHaveLength(3);
    expect(BAR_CSS.match(/--ib-accent-fg: hsl\(0 0% 99%\)/g)).toHaveLength(3);
    const linear = (value: number) => ((value / 255 + 0.055) / 1.055) ** 2.4;
    const background = 0.2126 * linear(89) + 0.7152 * linear(91) + 0.0722 * linear(207);
    expect((linear(252) + 0.05) / (background + 0.05)).toBeGreaterThanOrEqual(4.5);
  });

  it("takes the newest thread started from the item, and none for a general chat", () => {
    const threads = [thread("thread-chat", null), thread("thread-new", "fb_0123456789"), thread("thread-old", "fb_0123456789"), thread("thread-other", "fb_other00000")];
    expect(threadOfFeedback(threads, "fb_0123456789")?.id).toBe("thread-new");
    expect(threadOfFeedback(threads, "fb_missing0000")).toBeUndefined();
    expect(feedbackIdOf(thread("thread-chat", null))).toBeNull();
  });

  it("tells the copy of an answer the chat shows from any other reply", () => {
    const linked = thread("thread-1", "fb_0123456789", ["The heading is larger now."]);
    expect(isAgentAnswer(reply(1, "agent", "The heading is larger now.", "Claude Code in the bar"), linked)).toBe(true);
    expect(isAgentAnswer(reply(2, "agent", "Which heading?", "Codex"), linked)).toBe(false);
    expect(isAgentAnswer(reply(3, "user", "The heading is larger now."), linked)).toBe(false);
    expect(isAgentAnswer(reply(4, "agent", "The heading is larger now."), undefined)).toBe(false);
  });
});

describe("a thread row and the built-in agent", () => {
  const row = { choice: null, handed: false, open: true, problem: null, acceptsReply: true } as const;

  it("is as before until the user asks the agent: the reply box, no chat", () => {
    expect(askState(row)).toEqual({ asking: false, chat: false, reply: true, note: null, blocked: false });
    expect(askState({ ...row, acceptsReply: false })).toMatchObject({ asking: false, reply: false });
  });

  it("shows the chat in place of the reply box once asked, when the row is open and the agent's part is loaded", () => {
    expect(askState({ ...row, choice: true })).toEqual({ asking: true, chat: true, reply: false, note: null, blocked: false });
    expect(askState({ ...row, choice: true, open: false })).toMatchObject({ asking: true, chat: false });
    expect(askState({ ...row, choice: true, ready: false })).toMatchObject({ asking: true, chat: false, reply: false });
  });

  it("asks by itself for an item that is handed to the agent, unless the user turned it off", () => {
    expect(askState({ ...row, handed: true })).toMatchObject({ asking: true, chat: true, reply: false });
    expect(askState({ ...row, handed: true, choice: false })).toEqual({ asking: false, chat: false, reply: true, note: null, blocked: false });
  });

  it("says what is missing in place of the chat, and only when asked", () => {
    const problem = "The built-in agent could not be reached.";
    expect(askState({ ...row, choice: true, problem })).toEqual({ asking: true, chat: false, reply: false, note: problem, blocked: false });
    expect(askState({ ...row, problem })).toMatchObject({ asking: false, note: null });
  });

  it("cannot ask while another agent has the item, whatever the user chose, and says who", () => {
    const claimed = "An agent (Codex) is already working on this.";
    expect(askState({ ...row, claimed })).toEqual({ asking: false, chat: false, reply: true, note: claimed, blocked: true });
    expect(askState({ ...row, choice: true, claimed })).toMatchObject({ asking: false, chat: false, blocked: true });
    // An item handed to the built-in agent is that agent's, working or not.
    expect(askState({ ...row, handed: true, claimed })).toMatchObject({ asking: true, chat: true, blocked: false, note: null });
  });
});

describe("who has a feedback item", () => {
  const barReply = reply(1, "agent", "The heading is larger now.", "Claude Code in the bar");

  it("reads a claim of another agent from a working item that is not handed to the bar's agent", () => {
    expect(otherAgentClaim(feedback({ status: "open" }))).toBeNull();
    expect(otherAgentClaim(feedback({ status: "working", barAgent: { since: AT } }))).toBeNull();
    expect(otherAgentClaim(feedback({ status: "working" }))).toEqual({ name: null, since: null });
    // The name of the agent that replied last, never the bar's own.
    expect(otherAgentClaim(feedback({ status: "working", replies: [reply(0, "agent", "Looking.", "Codex"), barReply, reply(2, "user", "Go on")] })))
      .toEqual({ name: "Codex", since: null });
    expect(otherAgentClaim(feedback({ status: "working", delivery: { "feedback:fb_0123456789": { deliveredAt: AT, deliveredTo: "Cursor" } } })))
      .toEqual({ name: "Cursor", since: AT });
  });

  it("says so in the words the row shows", () => {
    expect(otherAgentNote({ name: null, since: null })).toMatch(/^An agent is already working on this\. .*"Ask agent" is off/);
    expect(otherAgentNote({ name: "Codex", since: AT }, () => "10:00")).toMatch(/^An agent \(Codex\) is already working on this, since 10:00\./);
  });

  it("calls an item the bar's agent answered \"Agent replied\", and leaves every other status its name", () => {
    expect(agentReplied(feedback({ status: "needs-info", replies: [barReply] }))).toBe(true);
    expect(statusLabel(feedback({ status: "needs-info", replies: [barReply] }))).toBe("Agent replied");
    // An agent that waits on the feedback asked something, the user wrote last, or the status moved on.
    expect(statusLabel(feedback({ status: "needs-info", replies: [reply(1, "agent", "Which heading?", "Codex")] }))).toBe("Needs info");
    expect(statusLabel(feedback({ status: "needs-info", replies: [barReply, reply(2, "user", "The top one")] }))).toBe("Needs info");
    expect(statusLabel(feedback({ status: "needs-info" }))).toBe("Needs info");
    expect(statusLabel(feedback({ status: "done", replies: [barReply] }))).toBe("Done");
    expect(statusLabel(feedback({ status: "working", replies: [barReply] }))).toBe("In progress");
  });
});

describe("whether the daemon runs the built-in agent", () => {
  const config = { url: "http://127.0.0.1:4100", token: "a".repeat(64) };
  const info = { schemaVersion: SCHEMA_VERSION, pid: 4242, startedAt: AT, projectRoot: "/work/shop", feedbackDirectory: "/work/shop/.iterbar/feedback" };
  const answering = (status: number, body: unknown) => {
    const calls: { url: string; authorization: string | undefined }[] = [];
    const request = ((url: string, init?: RequestInit) => {
      calls.push({ url, authorization: (init?.headers as Record<string, string> | undefined)?.authorization });
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    }) as typeof fetch;
    return { calls, request };
  };

  it("reads it from the daemon's info, which every daemon answers", async () => {
    const present = answering(200, { ...info, features: ["expectedStatus", "agent"] });
    expect(await daemonRunsAgent(config, present.request)).toBe(true);
    expect(present.calls).toEqual([{ url: "http://127.0.0.1:4100/info?features=1", authorization: `Bearer ${config.token}` }]);
    expect(await daemonRunsAgent(config, answering(200, { ...info, features: ["expectedStatus"] }).request)).toBe(false);
    // A daemon from before the feature list, and a test's stand-in.
    expect(await daemonRunsAgent(config, answering(200, info).request)).toBe(false);
    await expect(daemonRunsAgent(config, answering(401, {}).request)).rejects.toMatchObject({ status: 401 });
  });

  it("asks a daemon without an agent once, and never again", async () => {
    let asked = 0;
    const probe = new AgentProbe(() => Promise.resolve((asked += 1) < 0));
    expect(probe.presence).toBe("unknown");
    const first = probe.ask();
    expect(probe.presence).toBe("asking");
    // A second sheet that opens meanwhile shares the question.
    expect(await Promise.all([first, probe.ask()])).toEqual(["absent", "absent"]);
    expect(await probe.ask()).toBe("absent");
    expect(probe.presence).toBe("absent");
    expect(asked).toBe(1);
  });

  it("asks again after a question that failed, and keeps a yes", async () => {
    const answers: (() => Promise<boolean>)[] = [() => Promise.reject(new TypeError("Failed to fetch")), () => Promise.resolve(true)];
    let asked = 0;
    const probe = new AgentProbe(() => answers[asked++]!());
    await expect(probe.ask()).rejects.toThrow("Failed to fetch");
    expect(probe.presence).toBe("unknown");
    expect(await probe.ask()).toBe("present");
    expect(await probe.ask()).toBe("present");
    expect(asked).toBe(2);
  });
});

describe("why the built-in agent cannot be used", () => {
  it("names an older daemon, a refused token and a daemon that is not there", () => {
    expect(agentProblem(new IterationRequestError(404, "not_found", "Not found"))).toContain("Restart the dev server");
    expect(agentProblem(new IterationRequestError(401, "unauthorized", "bad token"))).toContain("Reload the page");
    expect(agentProblem(new AgentProbeError(401))).toContain("Reload the page");
    expect(agentProblem(new TypeError("Failed to fetch"))).toContain("could not be reached");
  });
});
