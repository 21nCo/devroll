import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { deliveryContractProblems } from "./test-support/delivery.js";
import { HANDLED_EVENT_RULE, SESSION_RULE } from "./tools.js";

const skill = (path: string) => fileURLToPath(new URL(`../../../skills/iterbar/${path}`, import.meta.url));

async function choiceRules() {
  const text = await readFile(skill("SKILL.md"), "utf8");
  const heading = "## Collapse to a chosen variant";
  const start = text.indexOf(heading);
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf("\n## ", start + heading.length);
  const choice = text.slice(start, end < 0 ? undefined : end);
  const normalize = (content: string) => content.replace(/[`*]/g, "").replace(/\s+/g, " ");
  const headings = [...choice.matchAll(/^([1-6])\. \*\*/gm)];
  expect(headings.map((match) => Number(match[1]))).toEqual([1, 2, 3, 4, 5, 6]);
  const rule = (number: number) => normalize(choice.slice(headings[number - 1]!.index, headings[number]?.index));
  return { whole: normalize(choice), rule };
}

function expectOrder(text: string, steps: string[]): void {
  let previous = -1;
  for (const step of steps) {
    const current = text.indexOf(step);
    expect(current, step).toBeGreaterThan(previous);
    previous = current;
  }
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
    const cases: Array<{
      name: string;
      clausesByRule: Partial<Record<number, string[]>>;
      verify?: (choice: Awaited<ReturnType<typeof choiceRules>>) => void;
    }> = [
      {
        name: "orders by the latest deciding answer and protects later corrections during restart",
        clausesByRule: {
          1: [
            "If the user answers more than once, use the latest answer",
            "Use the deciding reply's createdAt as the decision time",
            "When the intended winner is unclear, ask about the slot or variant before asking permission to apply it",
            "Unless the user explicitly declines the choice, a no to a guessed winner or to a question that mixes clarification with permission leaves the item awaiting clarification",
            "Ask the user to identify the slot, the variant, or both, depending on what is still unclear",
            "A no to a question solely about applying or restoring an already unambiguous winner declines that decision",
            "Finish it under rule 3 and keep any earlier replacement record as historical evidence",
            "A no about takeover never closes the winner choice",
            "For equal timestamps, compare the store sequence encoded in the deciding reply ID",
            "rank IDs with a store sequence ahead of those without one",
            "An answer that only permits or declines takeover leaves the winner decision and its deciding reply ID and time unchanged",
            "An explicit change of winner is a new decision",
            "A slot is the actual Variants element on the item's pageUrl. Group URLs that render the same element",
            "If a hash-free URL and slot name can identify several elements, change no code and ask where each choice applies",
          ],
          4: ["Read the record's actual winner and decision time. Later replies are separate pending feedback until applied"],
          6: ["Never resolve an item with a changed decision or a correction that still needs clarification"],
        },
        verify({ whole }) {
          expect(whole).toContain("Never collapse a slot without an explicit choice from the user");
        },
      },
      {
        name: "accepts a renewed explicit apply or restore after declining the same winner",
        clausesByRule: {
          2: [
            "A later unhandled reply that explicitly instructs you to apply or restore the same unambiguous winner after a recorded decline also starts a fresh decision, even with no outstanding question",
            "Use that reply's ID and time to rank it",
            "If the slot still renders through Variants, use the usual rechecks and claim before applying it (rules 5 and 6)",
            "If the slot is already collapsed, follow rule 4",
            "An acknowledgement, a bare yes to the closed question, or a reply already handled leaves the recorded decision intact",
          ],
          4: ["Ask whether to restore the chosen one unless a fresh explicit apply or restore instruction under rule 2 already authorizes it"],
        },
      },
      {
        name: "applies a newer explicit choice after a verified agent collapse",
        clausesByRule: {
          4: [
            "If a newer actionable decision explicitly chooses a different variant after a completed agent collapse",
            "verify that the current render matches the applied record for the same element",
            "With that match, an explicit choice to apply or restore the variant authorizes the switch without another confirmation",
            "For either kind of collapse, render the requested variant directly from its existing code after the usual rechecks and a fresh claim",
            "If that code is unavailable, ask rather than reconstructing it",
          ],
        },
      },
      {
        name: "rechecks a decline after acknowledging it so withdrawal or a newer decision survives",
        clausesByRule: {
          2: ["For a decline, confirm the same declining reply and decision and use rule 3's status check"],
        },
        verify({ rule }) {
          expectOrder(rule(3), [
            "Before ending a declined choice, re-read it",
            "citing the declining reply ID",
            "After posting that acknowledgement, re-read the item",
            "Set done only if it is still open, working or needs-info and the same decline is still current, matching both the decision and declining reply ID",
            "If it was withdrawn or has a newer answer that changes the decision, leave its status alone",
          ]);
        },
      },
      {
        name: "answers live questions and keeps corrections sent during replacement actionable",
        clausesByRule: {
          3: [
            "A replacement record on a resolved item ends only the recorded decision",
            "A newer unhandled correction stays eligible under rule 2, even when it arrived before the status write",
            "Answer unanswered user questions on live, done and agent-replaced threads",
          ],
          6: [
            "The replacement reply may answer the exact unambiguous correction you compared",
            "Reply with a replacement record naming the older decision time and deciding reply ID",
          ],
        },
      },
      {
        name: "writes resumable ownership before claiming and keeps the winner at its original path",
        clausesByRule: {
          2: [
            "Save the token and reply ID in your session notes before attempting the status write",
            "confirm both the intended winner and that the earlier work has stopped",
            "For the same exact decision, the earliest claim receipt in store order is current",
            "identify the current claim by its token and reply ID",
            "The claim must still match the one in the question. If it changed, ask again",
            "If it is still current and no applied replacement exists, use rule 6 to record a new claim that names the earlier claim it replaces",
          ],
          1: ["A claim record does not itself handle its deciding reply"],
          6: [
            "write and read back the claim record from rule 4. Recheck again under rule 5 after reading it back, before setting the selected item working",
            "use the same claim token and resume the status write only after the same fresh recheck",
            "Keep the chosen variant at its own path and under its existing name. Never move it over the original",
            "Search for references to the discarded names and paths after cleanup",
          ],
        },
      },
      {
        name: "looks for an applied replacement before recovering a claim",
        clausesByRule: {
          4: [
            "resolve the older decision as replaced without restoring it or editing its code",
            "Compare them also before starting an older unclaimed decision",
            "the user's explicit yes to your question",
          ],
        },
        verify({ rule }) {
          expectOrder(rule(4), ["Before recovering a claim, check for a completed replacement", "finish the interrupted collapse"]);
        },
      },
      {
        name: "records the applied winner before replacing choices or removing recoverable code",
        clausesByRule: {
          6: [
            "Only after reading that record back may you resolve older actionable decisions as replaced",
            "Keep every variant an older actionable choice needs recoverable until the newer one is recorded as applied",
            "A withdrawal or failed application before the record leaves the older choices usable",
            "Keep every variant any still-actionable or pending choice may need",
          ],
        },
        verify({ rule }) {
          expectOrder(rule(6), [
            "write and read back the claim record",
            "before setting the selected item working",
            "Recheck before replacing the element",
            "Render it directly, keeping the original and other variants recoverable",
            "write the applied record first",
            "Only after reading that record back",
            "may you resolve older actionable decisions as replaced",
            "Reply with a replacement record naming the older decision",
            "same decision and live status once more before setting it resolved",
            "Before each deletion, use rule 5",
            "remove only discarded components",
            "record what was kept and removed",
            "Re-read before setting done",
          ]);
        },
      },
      {
        name: "distinguishes applications from declines, withdrawals and hand collapses",
        clausesByRule: {
          4: [
            "A decline, a reply acknowledging a hand collapse, or done by itself is never an applied record",
            "Consider a listed applied record for the same element in any status, including one the user archived after the application",
            "the exact variant rendered, the decision time, and the deciding reply ID",
            "Record it as hand-collapsed, and replace no older choices on its account",
            "finish this exact satisfied choice",
          ],
          6: [
            "verify the applied record or the separate hand-collapse record and confirm the current render matches it",
            "reuse the final reply when it describes the same completed cleanup",
          ],
          2: [
            "final outcome reply with a pending status write, even on needs-info with no unhandled reply",
            "no newer answer changed the decision, finish only the status write",
            "For a decline, confirm the same declining reply and decision",
            "Declines and resends do not need render evidence",
            "An outcome recorded to preserve a terminal status needs no status write",
          ],
          3: [
            "For a fresh decline on a still-done or agent-replaced resolved item, acknowledge the same exact decline and cite its reply ID",
            "Preserve its status and earlier replacement receipt, and record that this outcome needs no status write",
            "Leave its code, thread and status untouched",
          ],
        },
      },
      {
        name: "uses one actionable definition for grouping, rechecks and cleanup",
        clausesByRule: {
          2: [
            "needs-info with an unhandled deciding reply",
            "is neither withdrawn, declined nor resent as a non-choice",
            "Apply only the newest actionable choice for the slot",
            "Rank a working choice's unambiguous, unhandled correction even when its claim still names the previous decision",
            "Do not fall back to an older choice while the latest correction awaits a safe claim",
            "verify ownership of the earlier claim or obtain the same explicit stop confirmation before taking a new claim for the corrected decision",
          ],
          3: [
            "A reply cannot make this resent item actionable",
            "set it done if it is still a live resend made without the choice",
          ],
          4: ["When an owned earlier edit is verified and a newer correction wins, keep both variants recoverable and apply the correction under a new claim"],
          5: [
            "look up both kinds again, using the same actionable definition as rule 2",
            "a single attachment-free get_batch read for a batched choice",
            "Then read the item itself last",
            "If its decision changed or a newer actionable choice now leads, stop editing",
          ],
          6: ["Before each deletion, use rule 5 and the same actionable definition as rule 2"],
        },
        verify({ whole }) {
          expect(whole.match(/an actionable choice has/g)).toHaveLength(1);
        },
      },
    ];

    for (const { name, clausesByRule, verify } of cases) {
      it(name, async () => {
        const choice = await choiceRules();
        for (const [number, clauses] of Object.entries(clausesByRule)) {
          const rule = choice.rule(Number(number));
          for (const clause of clauses) expect(rule, `rule ${number}`).toContain(clause);
        }
        verify?.(choice);
      });
    }
  });

  it("sends every choice to the collapse rules: the per-item loop and batches never claim, finish or reopen one", async () => {
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replaceAll("**", "").replace(/\s+/g, " ");
    const section = (heading: string, next: string) => {
      const start = text.indexOf(heading);
      expect(start, heading).toBeGreaterThan(-1);
      return text.slice(start, text.indexOf(next, start));
    };
    const iterate = section("## Iterate on comments", "1. At the start of a session");
    for (const clause of [
      "An item that chooses a winner (a choose_variant item, or a comment that chooses a winner for a slot) is a choice: handle it only under \"Collapse to a chosen variant\" below",
      "The steps here and under Batches never claim a choice, change code for it, set it done or resolved, or reopen it on a reply",
      "a later choice never replaces an earlier one",
    ]) expect(iterate).toContain(clause);

    const { whole: rules } = await choiceRules();
    for (const clause of [
      "The non-replacement rule in Iterate on comments applies to that loop and Batches",
      "A later choice may replace an earlier decision only under this section, after application",
    ]) expect(rules).toContain(clause);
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
