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

  it("applies one unambiguous choice per slot and changes no code in every other case (the fail-closed rules 1 to 6)", async () => {
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replaceAll("**", "").replace(/\s+/g, " ");
    const start = text.indexOf("## Collapse to a chosen variant");
    expect(start).toBeGreaterThan(-1);
    const end = text.indexOf("## ", start + 3);
    const choose = text.slice(start, end === -1 ? undefined : end);
    const rule = (n: number) => {
      const at = choose.indexOf(` ${n}. `);
      expect(at, `rule ${n}`).toBeGreaterThan(-1);
      const next = choose.indexOf(` ${n + 1}. `, at);
      return choose.slice(at, next === -1 ? choose.indexOf("Never collapse a slot") : next);
    };
    // Rule 1: a comment is a choice only when it names one slot and one variant without doubt; any other asks.
    expect(rule(1)).toContain("A choice is a choose_variant item, or a comment whose own text and element name exactly one slot and one variant without doubt. For any other comment that chooses a winner, change no code: reply asking which slot and variant the user means, then set_status needs-info");
    // Rule 2: only the sole waiting choice of either kind for a page's slot is applied; several choices all ask.
    expect(rule(2)).toContain("Act only on a choice that is open, or your own working one while its slot still renders through Variants (nothing edited yet), whose thread has no user reply (rule 3), and that is the only open, working or needs-info choice, of either kind, for its slot");
    expect(rule(2)).toContain("look up both kind: \"choose_variant\" and kind: \"comment\" with list_feedback, as lookups only, keeping your cursor");
    // The user archives every waiting choice, the wanted one too, so the old copy never blocks the fresh choice.
    expect(rule(2)).toContain("When there is more than one, change no code for any of them. On each, reply that several choices wait for this slot and ask the user to archive every one of them, the one they want included, and then choose once more from the bar");
    expect(rule(2)).toContain("then set_status needs-info");
    expect(choose).toContain("A slot is the Variants element that renders on the item's pageUrl under the name choice.slot");
    // Choices recorded on other URLs that render the same element count for the slot too.
    expect(choose).toContain("A slot's choices are the ones recorded on its page, and also those recorded on any other URL that you find renders the same Variants element");
    // Rule 3: a needs-info choice and replies in a choice's thread never lead to an edit, and a reply never reopens it.
    expect(rule(3)).toContain("Never act on a needs-info choice or on replies in a choice's thread. Such a choice waits until the user withdraws it or sends a new choice");
    // Any user reply keeps a choice from being applied, answered or not, so a stop between the answer and the status
    // write never lets a restart apply it; a withdrawn choice keeps its status.
    expect(rule(3)).toContain("A choice whose thread has any user reply is never applied, even after an agent reply answered it");
    expect(rule(3)).toContain("A user reply never makes a choice again or reopens it as working, whatever its status (an exception to reopening a thread on a reply, above): change no code for it");
    expect(rule(3)).toContain("Then, only if the choice is open or working, set_status needs-info; leave a withdrawn (archived, resolved, done or deleted) choice's status as it is");
    // Rule 4: a slot that no longer renders through Variants is never finished or restored, even for your own item.
    expect(rule(4)).toContain("If the slot no longer renders through Variants (collapsed by hand, or by an earlier session that stopped), change no code and delete nothing. This includes your own working item. reply naming the variant the code keeps and any discarded variant's code that remains, then set_status needs-info");
    // Rule 5: a hash-free pageUrl that can render two Variants elements of the slot's name asks.
    expect(rule(5)).toContain("If more than one Variants element named choice.slot can render under the item's pageUrl");
    expect(rule(5)).toContain("change no code: reply naming where each one renders, then set_status needs-info");
    // Rule 6: claim, re-read just before the first edit, replace, re-check before deleting, then clean up and check.
    const apply = rule(6);
    expect(apply).toContain("Claim it with set_status working");
    // The item is read after both lookups, so a reply or withdrawal that lands during them still stops the edit.
    expect(apply).toContain("Immediately before the first edit, look up the slot's choices again (both kinds), and only after both lookups read the item again with get_feedback. If the item is withdrawn (no longer listed, or archived, resolved, done or deleted) or no longer working, change no code and stop: do not reply or set its status again");
    expect(apply).toContain("If its thread now has a user reply, change no code and handle it as rule 3 says");
    expect(apply).toContain("If another choice for the slot now waits, change no code, then reply and set_status needs-info as in rule 2");
    // The winner is rendered from its own code first; the original is overwritten only after the cleanup lookup.
    expect(apply).toContain("Replace the Variants element with the chosen variant rendered directly from its own code, and change no other file yet: every discarded variant's code stays as it is");
    // The cleanup check re-reads the item too: a withdrawal stops it silently, and a reply or another choice keeps the code.
    expect(apply).toContain("Immediately before changing or deleting any discarded variant's code, look up the slot's choices again, then read the item again with get_feedback. If the item is withdrawn or no longer working, change and delete nothing more, and do not reply or set its status again. If its thread now has a user reply, or another choice for the slot now waits, change and delete nothing more: reply with the variant the code now renders and that the discarded variants' code is still there (answering the user's reply as rule 3 says), then set_status needs-info");
    expect(apply).toContain("Otherwise, if the chosen variant is not the original, move its code to where the original lived and give it the original's name");
    expect(apply).toContain("Delete only discarded code used nowhere else in the app");
    expect(apply).toContain("run npx iterbar check in the app's folder");
    expect(apply).toContain("Then reply with what was kept and removed, and set_status done");
    const order = ["Claim it with set_status working", "Immediately before the first edit", "Replace the Variants element", "Immediately before changing or deleting", "move its code to where the original lived", "Delete only discarded code", "set_status done"];
    const at = order.map((step) => apply.indexOf(step));
    expect(at, order.join(" < ")).toEqual([...at].sort((a, b) => a - b));
    expect(at.every((index) => index > -1)).toBe(true);
    expect(choose).toContain("Never collapse a slot without an explicit choice from the user");
  });

  it("no longer carries the multi-choice protocol deferred to ROLL-67", async () => {
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replaceAll("**", "").replace(/\s+/g, " ");
    const start = text.indexOf("## Collapse to a chosen variant");
    const end = text.indexOf("## ", start + 3);
    const choose = text.slice(start, end === -1 ? undefined : end);
    for (const deferred of [
      // Newest-wins ordering and choice time.
      "apply only the newest",
      "Never apply an older choice",
      "Choice time",
      "newest actionable choice",
      // Resolving older choices as replaced.
      "replaced it",
      "resolved as replaced",
      "set_status resolved",
      // Deciding and correcting replies.
      "Deciding reply",
      "decides that choice's slot and variant",
      "names or corrects the slot or variant",
      "Handled reply",
      "Declined",
      "Actionable",
      // Resuming an interrupted collapse, finishing or restoring a hand collapse, and the newer-choice deletion guard.
      "Finish your own interrupted collapses first",
      "so finish it",
      "bring the chosen variant back",
      "pre-edit check",
      "unless that choice is older than this one",
      "a newer choice waiting for the user names",
    ]) {
      expect(choose, deferred).not.toContain(deferred);
    }
  });

  it("requires the startup check over every status, the reopening of a resolved thread and attachment-free detail reads", () => {
    const without = (part: string) => deliveryContractProblems(`${SESSION_RULE.replace(part, "")} ${HANDLED_EVENT_RULE}`);
    expect(without("whatever its status, resolved and done ones included, ")).toEqual(["missing: a session starts by checking every item of every status"]);
    expect(without("Such a reply on a resolved or done thread reopens it: ")).toEqual(["missing: an unanswered reply reopens a resolved or done thread"]);
    expect(without(", with includeAttachments: false unless you need its screenshot or evidence")).toEqual(["missing: detail is read without attachments unless needed"]);
  });
});
