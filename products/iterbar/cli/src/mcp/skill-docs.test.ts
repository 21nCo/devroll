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

  it("finishes its own interrupted collapse first, applies only the newest choice of a page's slot, puts every edit behind one pre-edit check and changes no code for a finished one", async () => {
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replaceAll("**", "").replace(/\s+/g, " ");
    const start = text.indexOf("## Collapse to a chosen variant");
    expect(start).toBeGreaterThan(-1);
    const end = text.indexOf("## ", start + 3);
    const choose = text.slice(start, end === -1 ? undefined : end);
    // Several open choices for one slot: the newest wins and the older ones are resolved as replaced, never applied.
    expect(choose).toContain("list_feedback and kind: \"choose_variant\"");
    expect(choose).toContain("For a slot with more than one actionable choice, apply only the newest by choice time");
    // A slot is a page's Variants element: the same slot name on another page is a different slot, applied on its own.
    expect(choose).toContain("Group them by slot: by pageUrl and choice.slot together");
    expect(choose).toContain("render the same Variants element");
    expect(choose).toContain("Choices for different elements are independent, even with the same slot name: apply each of them");
    expect(choose).toContain("replaced it, unless an agent reply there already says so, then set_status resolved");
    expect(choose).toContain("Never apply an older choice");
    // A slot that no longer renders through Variants: one kept other than the chosen variant changes no code and asks.
    expect(choose).toContain("If the slot no longer renders through Variants");
    expect(choose).toContain("The variant it keeps is not the chosen one. Unless a reply decides the item (as above) with a yes to bringing the chosen variant back, change no code: reply with the variant that is kept, then set_status needs-info (ask whether they want the chosen variant back)");
    // The user's yes to that question brings the chosen variant back behind the pre-edit check, never through Variants,
    // so a confirmed item never loops back to the same question.
    expect(choose).toContain("After such a reply, bring the chosen variant back while its code is still in the project: run the pre-edit check below on the item, render the chosen variant directly in place of the kept one (as step 2 of applying a choice does, never through Variants), then steps 3 to 5 with the kept variant as a discarded one. When its code is gone, change no code: reply that it was removed, then set_status needs-info");
    // A hash-free pageUrl cannot tell two Variants elements of one name apart: such a choice asks, never supersedes.
    expect(choose).toContain("pageUrl has no fragment (#…), so when more than one Variants element named choice.slot can render under it");
    expect(choose).toContain("a choice cannot be tied to one element: change no code, reply naming where each of those elements renders, and set_status needs-info. Never group or supersede such choices against each other");
    // The agent's own interrupted collapse is finished before any grouping, so a newer choice never resolves it as replaced.
    const interrupted = choose.indexOf("Finish your own interrupted collapses first");
    expect(interrupted).toBeGreaterThan(-1);
    expect(interrupted).toBeLessThan(choose.indexOf("Look up every choice still waiting"));
    expect(choose).toContain("take each of your own actionable working items whose slot no longer renders through Variants");
    // It finishes only toward this item's own choice; a slot hand-collapsed to another variant goes to needs-info untouched.
    expect(choose).toContain("Finish its collapse only when the variant the code keeps is this item's choice.variant");
    expect(choose).toContain("When the code keeps another variant (the slot was collapsed by hand to it), change no code and delete nothing: reply with the variant that is kept, then set_status needs-info");
    expect(choose).toContain("Once a reply decides the item (as above) with a yes to bringing its variant back, leave it to rule 3's first bullet, which brings it back");
    expect(choose.indexOf("When the code keeps another variant")).toBeLessThan(choose.indexOf("Look up every choice still waiting"));
    expect(choose).toContain("Never resolve such an item as replaced, even when a newer choice for its slot waits");
    // Every path that edits or deletes code goes through one named pre-edit check: applying, rule 1's resumed cleanup
    // and rule 3's hand collapse.
    const check = choose.indexOf("The pre-edit check comes before every edit or deletion for a choice, on every path");
    expect(check).toBeGreaterThan(-1);
    expect(choose).toContain("Never edit code for an item that has not passed it");
    expect(choose).toContain("Run the pre-edit check below on it, then steps 3 and 4 of applying a choice, npx iterbar check included, then step 5's reply and set_status done");
    expect(choose).toContain("A discarded variant's component, import, test or story remains: the slot was collapsed by hand and not finished, so finish it");
    expect(choose).toContain("Run the pre-edit check below on the item (it claims an actionable item), then step 3 of applying a choice (delete those leftovers) and step 4's checks, npx iterbar check included, before step 5's reply and set_status done");
    expect(choose).toContain("1. Run the pre-edit check on the item: it claims the item and looks up the slot's choices again just before you edit. 2. Replace the Variants element");
    expect(check).toBeLessThan(choose.indexOf("Replace the Variants element"));
    // The check claims only an actionable item, then looks again just before the first edit: a withdrawn choice stops
    // with no code change and keeps the status the user gave it.
    expect(choose).toContain("Claim the item: set_status working only while it is actionable, judged from the latest lookup of its own kind and, for a needs-info item, its thread read with get_feedback. If it is not, change no code and stop on it: end a declined one as Declined says, and leave a withdrawn one, or one that waits for the user, as it is");
    expect(choose).toContain("Immediately before the first edit or deletion, look up the slot's choices again with list_feedback and kind: \"choose_variant\", and kind: \"comment\" as well (lookups only; keep your cursor), then read this item again with get_feedback");
    // A winner chosen in a comment goes through the same rules: a kind: "choose_variant" lookup never lists it, so its
    // status comes from a lookup of its own kind, and it is grouped and ordered with the slot's other choices.
    expect(choose).toContain("A winner chosen in a comment is a choice too, and every rule below applies to it");
    expect(choose).toContain("If the comment does not name one slot and one variant without doubt, change no code: reply asking which slot and variant they mean, and set_status needs-info");
    expect(choose).toContain("Wherever these rules look up the choices waiting with list_feedback and kind: \"choose_variant\", also look up kind: \"comment\" (a lookup only; keep your cursor) and count each comment that chooses a winner as a choice for its slot: it is grouped with the slot's other choices and ordered with them by its time");
    // One definition of the deciding reply: an unhandled user reply that names or corrects the winner of a comment
    // choice, or that answers the agent's outstanding question about an already explicit winner (rule 3's restore
    // question, which rule 1 asks too). It decides the choice and its order, never the variant the comment first named.
    expect(choose).toContain("Deciding reply: a user reply no agent reply has handled that names or corrects the slot or variant of a comment choice, or says yes without doubt to the agent's outstanding question about applying a winner already explicit in the choice or its thread (rule 3's question whether they want the chosen variant back, which rule 1 asks too, or any later question about that winner). The slot and variant carry forward unless that reply changes them");
    // A correction keeps deciding a comment choice's winner after an agent handled it, so a resumed item keeps it.
    expect(choose).toContain("The user's latest reply in a comment choice's thread (read it with get_feedback) that names or corrects the slot or variant decides that choice's slot and variant, whether or not an agent reply has handled it, never the variant the comment first named; when that reply still leaves doubt, ask again as above");
    expect(choose).toContain("Winner: a choose_variant item always keeps its choice");
    // What counts is the winner decision itself: an answer to a side question leaves it pending.
    // A reply that closes a no handles it, so a restart only finishes the status write and never replies twice.
    expect(choose).toContain("Handled reply: an agent reply (yours or another client's) handles a user reply when it applies the choice, asks the user something further about it, tells them the chosen variant's code was removed (rule 3) or answers their no that the code stays as it is (then only a pending set_status done is left to finish); one that only answers another question in the user's reply or acknowledges it does not. Judge this by what the replies say, not by their order or author");
    expect(choose).toContain("A user may also reply after an agent read the thread and before its question or needs-info reply, which leaves that reply unhandled");
    // A bare acknowledgement, a decision another client already handled (no replay after rule 3's needs-info) and a no
    // to any pending winner question never reopen the item; only the latest answer counts, and a no ends it unchanged.
    expect(choose).toContain("None of these is a deciding reply: a bare acknowledgement that answers no outstanding question about the winner; a reply a later agent reply already handled (one an agent applied before rule 3 set the item needs-info, for example), even when it names a slot and variant; a no, or any answer that declines the pending winner action. When the user answered the agent's question more than once, only their latest answer counts: a later yes decides, and a later no takes back an earlier yes");
    expect(choose).toContain("Declined: a choice that is not withdrawn, where the user's latest answer to the agent's question about its winner is a no. Unless it is already done, end it with no code change: reply that the code stays as it is unless an agent reply already answered that no, then set_status done. It is never applied, and it replaces nothing");
    // set_status cannot set open, so the claim takes a decided needs-info choice up as working, unless withdrawn.
    expect(choose).toContain("The pre-edit check's claim takes a needs-info one up again as working");
    expect(choose).not.toContain("later reply of yours");
    expect(choose).not.toContain("sent after your latest reply");
    expect(choose).not.toContain("When such a reply decides a comment choice");
    expect(choose).not.toContain("that names or corrects the slot or variant decides the comment's choice");
    expect(choose).toContain("One the user archived, resolved or deleted stays withdrawn");
    // A reply that changes a claimed comment choice just before the edit stops it: the agent applies what it names now.
    // Just before the edit, the item is read again: a withdrawal seen in that read stops it, and a later no takes back
    // the user's yes, so nothing is restored or deleted.
    expect(choose).toContain("then read this item again with get_feedback. If either read no longer lists it or shows it archived, resolved, deleted or no longer working, the choice was withdrawn: change no code, do not reply or set its status again, and stop on it. If a user reply since you last read the thread changes a comment choice's slot or variant, change no code and take it up again from rule 2 with the choice it names now; if the item is now declined, change no code and end it as Declined says; if it leaves the choice in doubt, change no code and ask as above");
    expect(choose).not.toContain("For a comment choice, also read its thread again");
    expect(choose).not.toContain("For either kind, also read its thread again");
    expect(choose).toContain("Choice time: a choice's createdAt, except that a choice a user reply decided takes that reply's createdAt: its deciding reply, or, once an agent handled it, the latest yes or correction the choice was taken up or applied on (a comment choice's latest correction always counts). Wherever these rules order choices (newest, newer, older, latest), they use this time. On a tie, a choose_variant item counts as newer than a comment, and otherwise the one list_feedback lists later (it lists oldest first) is the newer one");
    expect(choose.indexOf("The user's latest reply in a comment choice's thread")).toBeLessThan(choose.indexOf("Finish your own interrupted collapses first"));
    expect(choose).toContain("An item's own status is always read from the lookup of its own kind: kind: \"comment\" for a comment choice, kind: \"choose_variant\" for the others");
    expect(choose.indexOf("A winner chosen in a comment")).toBeLessThan(choose.indexOf("Finish your own interrupted collapses first"));
    // Only a newer actionable choice counts. After the element was replaced, one naming another variant stops the
    // cleanup and asks, and this item is never resolved as replaced.
    expect(choose).toContain("In that lookup, only a newer actionable choice for the slot counts. A newer choice that is not actionable (withdrawn, declined, or waiting for the user) replaces nothing: ignore it");
    // Before any edit a newer one takes this item's place, but the item is left as it is: it is resolved as replaced
    // only by rule 2's order, so a newest choice withdrawn during its own check leaves it waiting.
    expect(choose).toContain("While the slot still renders through Variants (nothing edited yet), a newer one takes this item's place: change no code, leave this item as it is (no reply and no status write yet), and apply the newest choice instead, from step 1 of applying a choice");
    expect(choose).toContain("This item is resolved as replaced only as rule 2 says, once the newest is applied; if the newest ends any other way, group the slot's choices again from a new lookup");
    expect(choose).not.toContain("a newer one replaces this item");
    expect(choose).toContain("a newer one that names this item's variant changes nothing: go on. One that names another variant stops the cleanup: delete nothing, reply with the variant the code keeps and that a newer choice for that variant waits, then set_status needs-info. Never resolve this item as replaced");
    // Older choices are resolved as replaced only once the newest is applied; a newest that ends any other way
    // replaced nothing, and the slot is grouped again.
    expect(choose).toContain("Leave the older ones as they are until the newest is applied: as step 5 of applying it (or rule 3's last bullet) finishes it, after its reply and before its set_status done, look up the slot's choices again and, on each one that is still actionable and older than the newest by the choice time it had when it was claimed (a correction to the newest that came later does not count), reply that a later choice (name its variant) replaced it, unless an agent reply there already says so, then set_status resolved. If the newest ends any other way (withdrawn, declined or needs-info), it replaced nothing: never reply so, and group the slot's choices again from a new lookup, where it no longer counts");
    // Cleanup deletes only code nothing else in the app still uses, and never a variant a waiting choice names.
    expect(choose).toContain("Delete only code used nowhere else in the app");
    expect(choose).toContain("Never delete a variant that an actionable choice for the slot names, unless that choice is older than this one (rule 2 resolves it as replaced once this one is applied)");
    expect(choose).toContain("Otherwise it is already collapsed: nothing of a discarded variant remains. Change no code");
    // The rules come before the collapse steps, so the agent groups choices before deleting any variant.
    expect(choose.indexOf("apply only the newest")).toBeLessThan(choose.indexOf("Delete the other variants"));
  });

  it("defines a choice's terms once, so every rule that ranks, supersedes, resolves or protects choices uses the same actionable predicate", async () => {
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replaceAll("**", "").replace(/\s+/g, " ");
    const start = text.indexOf("## Collapse to a chosen variant");
    const end = text.indexOf("## ", start + 3);
    const choose = text.slice(start, end === -1 ? undefined : end);
    // One definitions block comes before every rule, and each term is defined there once.
    const terms = ["Choice", "Winner", "Handled reply", "Deciding reply", "Choice time", "Withdrawn", "Declined", "Actionable", "Applied"];
    const rules = choose.indexOf("Finish your own interrupted collapses first");
    expect(choose).toContain("These terms mean the same everywhere in this section, and every rule below uses them as defined here");
    for (const term of terms) {
      const at = choose.indexOf(`- ${term}: `);
      expect(at, term).toBeGreaterThan(-1);
      expect(at, term).toBeLessThan(rules);
      expect(choose.indexOf(`- ${term}: `, at + 1), term).toBe(-1);
    }
    // A needs-info choice the user confirmed is actionable, so it ranks as newer, stops a stale restore and keeps its
    // variant from deletion; a declined or withdrawn one is not.
    expect(choose).toContain("Actionable: a choice that is neither withdrawn nor declined and whose status is open or working, or is needs-info with a deciding reply. A needs-info choice without one waits for the user: change nothing for it. The rules below act only on actionable choices, and only an actionable choice counts as newer, replaces another or keeps its variant from deletion");
    expect(choose).toContain("Only the newest actionable choice for a slot counts");
    expect(choose).toContain("end each declined one as Declined says, and take the actionable ones");
    expect(choose).toContain("only a newer actionable choice for the slot counts");
    expect(choose).toContain("Never delete a variant that an actionable choice for the slot names");
    // No rule ranks, claims, supersedes or protects by open or working status alone any more.
    expect(choose).not.toContain("whose status is open or working counts");
    expect(choose).not.toContain("open or working choice for the slot names");
    expect(choose).not.toContain("still lists it as open or working");
    expect(choose).not.toContain("they take only open and working items");
    expect(choose).not.toContain("it claims an open item");
    // Older choices are resolved as replaced only after the newest is applied, never after a decline, a withdrawal or
    // a needs-info end; those regroup from a new lookup without a "replaced" reply.
    expect(choose).toContain("Applied: a choice is applied when step 5 of applying a choice finishes it, on any path below, or when rule 3's last bullet finds its variant already the one the code keeps. A withdrawn, declined or needs-info choice is not applied. Older choices for a slot are resolved as replaced only as its newest is applied, before the newest is set done (rule 2), so a session that stops in between leaves the newest working and resumes it");
    expect(choose).toContain("5. reply with the variant that was kept and what was removed, then resolve the slot's older choices as rule 2 says, and only then set_status to done: the choice is applied");
    // An already-collapsed choice is claimed before its reply, so a confirmed needs-info item is never stranded.
    expect(choose).toContain("Change no code: claim the item as step 1 of the pre-edit check says (stop on it if that fails), reply with the variant that is kept, resolve the slot's older choices as rule 2 says, then set_status done: the item is applied");
    // Rule 3's three cases stay one nested list.
    const raw = await readFile(skill("SKILL.md"), "utf8");
    for (const bullet of ["The variant it keeps is not the chosen one", "A discarded variant's component", "Otherwise it is already collapsed"]) {
      expect(raw, bullet).toContain(`\n   - ${bullet}`);
    }
    expect(choose).toContain("If the newest ends any other way (withdrawn, declined or needs-info), it replaced nothing: never reply so, and group the slot's choices again from a new lookup");
    // A restart before the newest is set done resumes the newest, and an older item it replaces is never asked about;
    // no done item, which may be a declined one, ever resolves another choice.
    expect(choose).toContain("When the code keeps the variant of a newer actionable choice for the slot, you were applying that one: change nothing on this item and finish that one (its step 5 resolves this item as replaced)");
    expect(choose).not.toContain("lists an applied choice for the slot that is newer than every actionable one");
    // An applied choice keeps the time of the yes or correction it was applied on, so older ones stay older after it.
    expect(choose).toContain("once an agent handled it, the latest yes or correction the choice was taken up or applied on");
    // A regroup never deletes the variant a newer restore question waits on, and the reply that its code was removed
    // handles the yes, so the same needs-info branch does not repeat.
    expect(choose).toContain("nor one that a newer choice waiting for the user names (needs-info, neither withdrawn nor declined, such as rule 3's question whether they want it back)");
    expect(choose).toContain("tells them the chosen variant's code was removed (rule 3)");
    expect(choose).not.toContain("passed the pre-edit check (it is claimed and still working) or has ended with no code change");
    expect(choose).not.toContain("once the newest has passed the pre-edit check or ended with no code change");
  });

  it("requires the startup check over every status, the reopening of a resolved thread and attachment-free detail reads", () => {
    const without = (part: string) => deliveryContractProblems(`${SESSION_RULE.replace(part, "")} ${HANDLED_EVENT_RULE}`);
    expect(without("whatever its status, resolved and done ones included, ")).toEqual(["missing: a session starts by checking every item of every status"]);
    expect(without("Such a reply on a resolved or done thread reopens it: ")).toEqual(["missing: an unanswered reply reopens a resolved or done thread"]);
    expect(without(", with includeAttachments: false unless you need its screenshot or evidence")).toEqual(["missing: detail is read without attachments unless needed"]);
  });
});
