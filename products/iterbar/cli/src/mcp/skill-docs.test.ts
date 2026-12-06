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

  it("claims and changes statuses only from the status last read, so a withdrawal in between is never overwritten", async () => {
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replace(/\s+/g, " ");
    expect(text).toContain("Every status you set after reading an item passes expectedStatus: the status you last read for it");
    expect(text).toContain("If set_status fails with status_changed, the user or another agent changed the item since you read it (archived it, say): read it again with get_feedback, change no code for it, and handle it from what it says now");
    // An older MCP server would drop expectedStatus and write unconditionally, so the agent checks the tool first.
    expect(text).toContain("If the set_status tool you have lists no expectedStatus input, the project's Iterbar MCP server is older than this skill and would drop it: set no status, change no code, and ask the user to update Iterbar in the project and restart the MCP server");
    // A read that shows a withdrawal stops the step's own status, so done never replaces an archive.
    expect(text).toContain("A last read that shows the item archived, resolved or done sets no status and changes no code from the step you were on");
    expect(text).toContain("If set_status fails with daemon_outdated, the running daemon is the older one: set no status, change no code, and ask the user to update Iterbar and restart the dev server (iterbar dev)");
    // Only the change that failed is dropped: a later user reply on a done thread still reopens it.
    expect(text).toContain("If it is now archived, resolved, done or deleted, drop the change that failed; an unanswered user reply in it is still handled as step 1 and step 7 say");
    expect(text).toContain("3. set_status to working, with expectedStatus the status you last read, before you change code");
    expect(text).toContain("Then set_status working on every other unfinished item of the batch (leave items already done alone), each with expectedStatus the status get_batch gave it");
    expect(text).toContain("Claim it with set_status working, with expectedStatus the status you last read (open, or working for your own). If it fails with status_changed, change no code");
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
    expect(rule(1)).toContain("A choice is a choose_variant item, or a comment whose own text and element name exactly one slot and one variant without doubt. For any other comment that chooses a winner, change no code. Read it again with get_feedback; only if it is still open or working, reply asking which slot and variant the user means, then set_status needs-info");
    // A withdrawn comment, an archived batch item for example, is never reopened as needs-info by the question.
    expect(rule(1)).toContain("A withdrawn (archived, resolved, done or deleted) comment keeps its status, and you reply on it only to answer a user reply as rule 3 says");
    // An earlier choice that the user resent as an ordinary comment is never applied, and a withdrawn one keeps its status.
    // The needs-info reply asks the user to archive it first, since a waiting needs-info choice blocks the new one (rule 2).
    expect(rule(3)).toContain("A choice whose supersededBy (from get_batch) names a copy that is not a choice is never applied either: read it again with get_feedback and, only if it is still open or working, reply that it was sent again without the choice, so you will not apply it, and that to choose they archive this choice and then send a new choice from the bar, then set_status needs-info");
    // Every needs-info reply on a choice asks the user to archive it before choosing again; a new choice never clears it.
    expect(choose).toContain("A needs-info choice keeps waiting, and blocks every other choice for its slot (rule 2), until the user archives it, so every reply with which these rules set a choice, or a comment that chooses a winner, to needs-info also asks the user to archive it before they choose again from the bar");
    for (const clears of ["or sends a new choice", "to choose they send a new choice"]) {
      expect(choose, clears).not.toContain(clears);
    }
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
    expect(rule(3)).toContain("Never act on a needs-info choice or on replies in a choice's thread. Such a choice waits until the user withdraws it (archives it in the bar); a new choice never clears it");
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
    // The item is read last, after the lookups, so a reply or withdrawal that lands during them still stops the edit. A
    // batched choice is read last with get_batch, the only read that shows it was resent without the choice, and it
    // gives the status, thread and supersededBy together, so no resend can land between two reads of the item.
    expect(apply).toContain("Immediately before the first edit, look up the slot's choices again (both kinds), and only after both lookups read the item again as the last read: with get_feedback, or, for an item with a batchId, with get_batch (includeAttachments: false), whose entry for the item gives its status, thread and current supersededBy in one read. If the item is withdrawn (no longer listed or in its batch, or archived, resolved, done or deleted) or no longer working, change no code and stop: do not reply or set its status again");
    expect(apply).toContain("If its thread now has a user reply, or its supersededBy now names a copy that is not a choice, change no code and handle it as rule 3 says");
    expect(apply).toContain("If another choice for the slot now waits, change no code, then reply and set_status needs-info as in rule 2");
    // The winner is rendered from its own code first; the original is overwritten only after the cleanup lookup.
    expect(apply).toContain("Replace the Variants element with the chosen variant rendered directly from its own code, and change no other file yet: every discarded variant's code stays as it is");
    // The cleanup check re-reads the item too: a withdrawal stops it silently, and a reply or another choice keeps the code.
    expect(apply).toContain("Immediately before changing or deleting any discarded variant's code, look up the slot's choices again, then read the item again as the last read, the same way (get_batch for an item with a batchId). If the item is withdrawn or no longer working, change and delete nothing more, and do not reply or set its status again. If its thread now has a user reply, its supersededBy now names a copy that is not a choice, or another choice for the slot now waits, change and delete nothing more: reply with the variant the code now renders and that the discarded variants' code is still there (answering the user's reply, or saying it was sent again without the choice, as rule 3 says), then set_status needs-info");
    // The winner keeps its own path and name, and the original stays wherever anything else uses it, so neither an
    // import of the original nor a lookup of the winner by path (a glob) changes.
    expect(apply).toContain("Otherwise, keep the chosen variant's code at its own path and under its own name; never move or rename it, or move it over the original, since other code may find either by path or name");
    expect(apply).toContain("A component another file still uses stays, whether it imports it or finds it by path (a glob, for example)");
    for (const moved of ["so imports elsewhere keep working", "move its code to where the original lived", "give it the original's name"]) {
      expect(apply, moved).not.toContain(moved);
    }
    expect(apply).toContain("Delete only discarded code used nowhere else in the app");
    expect(apply).toContain("run npx iterbar check in the app's folder");
    expect(apply).toContain("Then reply with what was kept and removed, and set_status done");
    const order = ["Claim it with set_status working", "Immediately before the first edit", "Replace the Variants element", "Immediately before changing or deleting", "keep the chosen variant's code at its own path", "Delete only discarded code", "set_status done"];
    const at = order.map((step) => apply.indexOf(step));
    expect(at, order.join(" < ")).toEqual([...at].sort((a, b) => a - b));
    expect(at.every((index) => index > -1)).toBe(true);
    expect(choose).toContain("Never collapse a slot without an explicit choice from the user");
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
    expect(iterate).toContain("The steps here and under Batches never claim a choice, change code for it, set it done or resolved, or reopen it on a reply, and a later choice never replaces an earlier one");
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
