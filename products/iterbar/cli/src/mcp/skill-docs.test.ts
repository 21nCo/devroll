import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { deliveryContractProblems } from "./test-support/delivery.js";
import { HANDLED_EVENT_RULE, SESSION_RULE } from "./tools.js";

const skill = (path: string) => fileURLToPath(new URL(`../../../skills/iterbar/${path}`, import.meta.url));

async function choiceRules(): Promise<string> {
  const text = await readFile(skill("SKILL.md"), "utf8");
  const heading = "## Collapse to a chosen variant";
  const start = text.indexOf(heading);
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf("\n## ", start + heading.length);
  return text.slice(start, end < 0 ? undefined : end).replace(/[`*]/g, "").replace(/\s+/g, " ");
}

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

  describe("the winner-choice protocol", () => {
    it("orders by the latest deciding answer and protects later corrections during restart", async () => {
      const rules = await choiceRules();
      expect(rules).toContain("If the user answers more than once, use the latest answer");
      expect(rules).toContain("Use the deciding reply's createdAt as the decision time");
      expect(rules).toContain("If it only corrects a guess and the intended winner is still unclear, ask which variant they meant");
      expect(rules).toContain("For equal timestamps, compare the store sequence encoded in the deciding reply ID");
      expect(rules).toContain("rank IDs with a store sequence ahead of those without one");
      expect(rules).toContain("Read the record's actual winner and decision time. Later replies are separate pending feedback until applied");
      expect(rules).toContain("Never resolve an item with a changed decision or a correction that still needs clarification");
    });

    it("answers live questions and keeps corrections sent during replacement actionable", async () => {
      const rules = await choiceRules();
      expect(rules).toContain("A replacement record on a resolved item ends only the recorded decision");
      expect(rules).toContain("A newer unhandled correction stays eligible under rule 2, even when it arrived before the status write");
      expect(rules).toContain("Answer unanswered user questions on live, done and agent-replaced threads");
      expect(rules).toContain("The replacement reply may answer the exact unambiguous correction you compared");
      expect(rules).toContain("Reply with a replacement record naming the older decision time and deciding reply ID");
    });

    it("writes resumable ownership before claiming and keeps the winner at its original path", async () => {
      const rules = await choiceRules();
      expect(rules).toContain("Save the token and reply ID in your session notes before attempting the status write");
      expect(rules).toContain("A claim record does not itself handle its deciding reply");
      expect(rules).toContain("write and read back the claim record from rule 4. Recheck again under rule 5 after reading it back, before setting the selected item working");
      expect(rules).toContain("use the same claim token and resume the status write only after the same fresh recheck");
      expect(rules).toContain("confirm both the intended winner and that the earlier work has stopped");
      expect(rules).toContain("For the same exact decision, the earliest claim receipt in store order is current");
      expect(rules).toContain("identify the current claim by its token and reply ID");
      expect(rules).toContain("The claim must still match the one in the question. If it changed, ask again");
      expect(rules).toContain("If it is still current and no applied replacement exists, use rule 6 to record a new claim that names the earlier claim it replaces");
      expect(rules).toContain("Keep the chosen variant at its own path and under its existing name. Never move it over the original");
      expect(rules).toContain("Search for references to the discarded names and paths after cleanup");
    });

    it("looks for an applied replacement before recovering a claim", async () => {
      const rules = await choiceRules();
      const verify = rules.indexOf("Before recovering a claim, check for a completed replacement");
      const resume = rules.indexOf("finish the interrupted collapse");
      expect(verify).toBeGreaterThan(-1);
      expect(resume).toBeGreaterThan(verify);
      expect(rules).toContain("resolve the older decision as replaced without restoring it or editing its code");
      expect(rules).toContain("Compare them also before starting an older unclaimed decision");
      expect(rules).toContain("After the user's explicit yes, restore it directly from its existing code");
    });

    it("records the applied winner before replacing choices or removing recoverable code", async () => {
      const rules = await choiceRules();
      expect(rules).toContain("Only after reading that record back may you resolve older actionable decisions as replaced");
      expect(rules).toContain("Keep every variant an older actionable choice needs recoverable until the newer one is recorded as applied");
      expect(rules).toContain("A withdrawal or failed application before the record leaves the older choices usable");
      expect(rules).toContain("Keep every variant any still-actionable or pending choice may need");
    });

    it("distinguishes applications from declines, withdrawals and hand collapses", async () => {
      const rules = await choiceRules();
      expect(rules).toContain("A decline, a reply acknowledging a hand collapse, or done by itself is never an applied record");
      expect(rules).toContain("Consider a listed applied record for the same element in any status, including one the user archived after the application");
      expect(rules).toContain("the exact variant rendered, the decision time, and the deciding reply ID");
      expect(rules).toContain("verify the applied record or the separate hand-collapse record and confirm the current render matches it");
      expect(rules).toContain("Record it as hand-collapsed, and replace no older choices on its account");
      expect(rules).toContain("finish this exact satisfied choice");
      expect(rules).toContain("reuse the final reply when it describes the same completed cleanup");
      expect(rules).toContain("final outcome reply with a pending status write, even on needs-info with no unhandled reply");
      expect(rules).toContain("no newer answer changed the decision, finish only the status write");
      expect(rules).toContain("For a decline, confirm the same declining reply and decision");
      expect(rules).toContain("Declines and resends do not need render evidence");
      expect(rules).toContain("Leave its code, thread and status untouched");
    });

    it("uses one actionable definition for grouping, rechecks and cleanup", async () => {
      const rules = await choiceRules();
      expect(rules.match(/an actionable choice has/g)).toHaveLength(1);
      expect(rules).toContain("needs-info with an unhandled deciding reply");
      expect(rules).toContain("is neither withdrawn, declined nor resent as a non-choice");
      expect(rules).toContain("A reply cannot make this resent item actionable");
      expect(rules).toContain("set it done if it is still a live resend made without the choice");
      expect(rules).toContain("Apply only the newest actionable choice for the slot");
      expect(rules).toContain("look up both kinds again, using the same actionable definition as rule 2");
      expect(rules).toContain("Before each deletion, use rule 5 and the same actionable definition as rule 2");
      expect(rules).toContain("a single attachment-free get_batch read for a batched choice");
    });
  });

  it("sends every choice to the collapse rules: the per-item loop and batches never claim, finish or reopen one", async () => {
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replaceAll("**", "").replace(/\s+/g, " ");
    const section = (heading: string, next: string) => {
      const start = text.indexOf(heading);
      expect(start, heading).toBeGreaterThan(-1);
      return text.slice(start, text.indexOf(next, start));
    };
    const iterate = section("## Iterate on comments", "1. At the start of a session");
    expect(iterate).toContain("An item that chooses a winner (a choose_variant item, or a comment that chooses a winner for a slot) is a choice: handle it only under \"Collapse to a chosen variant\" below");
    expect(iterate).toContain("The steps here and under Batches never claim a choice, change code for it, set it done or resolved, or reopen it on a reply");
    const rules = await choiceRules();
    expect(iterate).toContain("a later choice never replaces an earlier one");
    expect(rules).toContain("The non-replacement rule in Iterate on comments applies to that loop and Batches");
    expect(rules).toContain("A later choice may replace an earlier decision only under this section, after application");
    // Batches set the choices aside before the batch-wide claim, and a supersededBy copy of a choice is a choice of its own.
    const batches = section("### Batches", "When nothing new is left");
    const aside = "2. First set aside every choice in the batch (see \"Collapse to a chosen variant\"), before any set_status: the steps below never claim a choice, change code for it, reply on it or set its status, and you handle each one under that section after the batch (rules 1 and 3 never change a withdrawn or finished choice's status)";
    expect(batches).toContain(aside);
    // Each retry link that touches a choice has one route: a choice is never acted on through the link, an earlier
    // choice the user resent without the choice is never applied, and only a still-unfinished ordinary entry is resolved.
    expect(batches).toContain("When an entry or the copy its link names is a choice, the link has only this route");
    expect(batches).toContain("Both are choices: the link changes nothing; each is a separate waiting choice under that section's rule 2");
    expect(batches).toContain("Only the entry is a choice: the user sent it again without the choice, so it is never applied (rule 3)");
    expect(batches).toContain("Only the copy named is a choice: handle that choice under that section only. Read the entry again with get_feedback; only if it is still open or working, reply on it that it was sent again and set it resolved. Leave a withdrawn (archived, resolved, done or deleted) entry and its thread as they are");
    // The ordinary retry rule no longer covers a link that touches a choice.
    expect(batches).toContain("An entry whose link joins two comments that are not choices is an earlier copy: act on the copy it names");
    expect(batches).not.toContain("An entry with supersededBy is an earlier copy");
    expect(batches).toContain("Then set_status working on every other unfinished item of the batch");
    expect(batches.indexOf(aside)).toBeLessThan(batches.indexOf("set_status working on every other unfinished item"));
  });

  it("requires the startup check over every status, the reopening of a resolved thread and attachment-free detail reads", () => {
    const without = (part: string) => deliveryContractProblems(`${SESSION_RULE.replace(part, "")} ${HANDLED_EVENT_RULE}`);
    expect(without("whatever its status, resolved and done ones included, ")).toEqual(["missing: a session starts by checking every item of every status"]);
    expect(without("Such a reply on a resolved or done thread reopens it: ")).toEqual(["missing: an unanswered reply reopens a resolved or done thread"]);
    expect(without(", with includeAttachments: false unless you need its screenshot or evidence")).toEqual(["missing: detail is read without attachments unless needed"]);
  });
});
