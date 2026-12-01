import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { deliveryContractProblems } from "./test-support/delivery.js";
import { HANDLED_EVENT_RULE, SESSION_RULE } from "./tools.js";

const skill = (path: string) => fileURLToPath(new URL(`../../../skills/iterbar/${path}`, import.meta.url));

describe("the shipped Iterbar skill", () => {
  it.each(["SKILL.md", "references/tools.md"])("%s states at-least-once delivery and how to skip a handled event", async (path) => {
    expect(deliveryContractProblems(await readFile(skill(path), "utf8"))).toEqual([]);
  });

  it("applies the skip rule to every tool, not only to filtered lookups", async () => {
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replace(/\s+/g, " ");
    expect(text).toContain("an event you already got can come back, from either tool");
  });

  it.each([
    // The round-4 startup rule: it skips a user reply on a resolved thread.
    "at the start of a session read every item that is not resolved with get_feedback, done ones included",
    "read every unresolved thread at the start of a session",
    "handle each item that is not resolved",
    // Reply-order selectors, in any wording.
    "handle the threads whose last reply is from the user",
    "a thread needs you when the last reply came from the user",
    "a thread needs you when the last reply was from the user",
    "a thread needs you if its last reply comes from the user",
  ])("rejects a status-bounded or reply-order startup rule: %s", (wrong) => {
    expect(deliveryContractProblems(`${SESSION_RULE} ${HANDLED_EVENT_RULE}`)).toEqual([]);
    const problems = deliveryContractProblems(`${SESSION_RULE} ${HANDLED_EVENT_RULE} ${wrong}`);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.every((problem) => problem.startsWith("wrong rule: "))).toBe(true);
  });

  it("finishes its own interrupted collapse first, applies only the newest choice of a page's slot, stops on a withdrawn one and changes no code for a finished one", async () => {
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replace(/\s+/g, " ");
    const start = text.indexOf("## Collapse to a chosen variant");
    expect(start).toBeGreaterThan(-1);
    const end = text.indexOf("## ", start + 3);
    const choose = text.slice(start, end === -1 ? undefined : end);
    // Several open choices for one slot: the newest wins and the older ones are resolved as replaced, never applied.
    expect(choose).toContain("list_feedback and kind: \"choose_variant\"");
    expect(choose).toContain("apply only the newest: the latest createdAt, and on a tie the one list_feedback lists later");
    // A slot is a page's Variants element: the same slot name on another page is a different slot, applied on its own.
    expect(choose).toContain("Group them by slot: by pageUrl and choice.slot together");
    expect(choose).toContain("render the same Variants element");
    expect(choose).toContain("Choices for different elements are independent, even with the same slot name: apply each of them");
    expect(choose).toContain("replaced it, then set_status resolved");
    expect(choose).toContain("Never apply an older choice");
    // A slot that no longer renders through Variants: one kept other than the chosen variant changes no code and asks.
    expect(choose).toContain("If the slot no longer renders through Variants");
    expect(choose).toContain("The variant it keeps is not the chosen one: change no code. reply with the variant that is kept, then set_status needs-info");
    // The agent's own interrupted collapse is finished before any grouping, so a newer choice never resolves it as replaced.
    const interrupted = choose.indexOf("Finish your own interrupted collapses first");
    expect(interrupted).toBeGreaterThan(-1);
    expect(interrupted).toBeLessThan(choose.indexOf("Look up every choice still waiting"));
    expect(choose).toContain("take each of your own working items whose slot no longer renders through Variants");
    // It finishes only toward this item's own choice; a slot hand-collapsed to another variant goes to needs-info untouched.
    expect(choose).toContain("Finish its collapse only when the variant the code keeps is this item's choice.variant");
    expect(choose).toContain("Run steps 4 and 5 below, npx iterbar check included, then step 6's reply and set_status done");
    expect(choose).toContain("When the code keeps another variant (the slot was collapsed by hand to it), change no code and delete nothing: reply with the variant that is kept, then set_status needs-info");
    expect(choose.indexOf("When the code keeps another variant")).toBeLessThan(choose.indexOf("Look up every choice still waiting"));
    expect(choose).toContain("Never resolve such an item as replaced, even when a newer choice for its slot waits");
    // A hand collapse that left a discarded variant's leftovers is finished, not marked done.
    expect(choose).toContain("A discarded variant's component, import, test or story remains: the slot was collapsed by hand and not finished, so finish it");
    expect(choose).toContain("Resume at step 4 below (delete those leftovers), then run step 5's checks, npx iterbar check included, before step 6's reply and set_status done");
    // Cleanup deletes only code nothing else in the app still uses.
    expect(choose).toContain("Delete only code used nowhere else in the app");
    expect(choose).toContain("Otherwise it is already collapsed: nothing of a discarded variant remains. Change no code");
    // The rules come before the collapse steps, so the agent groups choices before deleting any variant.
    expect(choose.indexOf("apply only the newest")).toBeLessThan(choose.indexOf("Delete the other variants"));
    // A choice that arrives while the agent works supersedes it: the slot's choices are looked up again just before the edit.
    const recheck = choose.indexOf("Immediately before you edit any code, look up the slot's choices again with list_feedback and kind: \"choose_variant\"");
    expect(recheck).toBeGreaterThan(choose.indexOf("set_status to working on the item"));
    expect(recheck).toBeLessThan(choose.indexOf("Replace the Variants element"));
    // Only a newer actionable choice replaces this item; an archived, resolved or deleted one is ignored.
    expect(choose).toContain("If a newer choice for the slot whose status is open or working arrived since, reply on this item that the later choice (name its variant) replaced it, then set_status resolved, and apply the newest choice instead");
    expect(choose).toContain("A newer choice that is archived, resolved or deleted replaces nothing: ignore it");
    expect(choose).toContain("set_status to working on the item, only while the latest lookup still lists it as open or working; if it no longer does (the user archived, resolved or deleted it), change no code and stop on it");
    // A choice the user withdrew before the edit changes no code and keeps the status the user gave it.
    expect(choose).toContain("and read this item's status there. If this item is no longer listed or is no longer working (the user archived, resolved or deleted it), the choice was withdrawn: change no code, do not set its status again, and stop on it");
    expect(choose.indexOf("the choice was withdrawn")).toBeLessThan(choose.indexOf("Replace the Variants element"));
  });

  it("requires the startup check over every status, the reopening of a resolved thread and attachment-free detail reads", () => {
    const without = (part: string) => deliveryContractProblems(`${SESSION_RULE.replace(part, "")} ${HANDLED_EVENT_RULE}`);
    expect(without("whatever its status, resolved and done ones included, ")).toEqual(["missing: a session starts by checking every item of every status"]);
    expect(without("Such a reply on a resolved or done thread reopens it: ")).toEqual(["missing: an unanswered reply reopens a resolved or done thread"]);
    expect(without(", with includeAttachments: false unless you need its screenshot or evidence")).toEqual(["missing: detail is read without attachments unless needed"]);
  });
});
