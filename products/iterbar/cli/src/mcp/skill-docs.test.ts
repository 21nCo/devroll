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
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replace(/\s+/g, " ");
    const start = text.indexOf("## Collapse to a chosen variant");
    expect(start).toBeGreaterThan(-1);
    const end = text.indexOf("## ", start + 3);
    const choose = text.slice(start, end === -1 ? undefined : end);
    // Several open choices for one slot: the newest wins and the older ones are resolved as replaced, never applied.
    expect(choose).toContain("list_feedback and kind: \"choose_variant\"");
    expect(choose).toContain("apply only the newest: the latest time (its createdAt, or its deciding reply's, as above, for either kind), and on a tie the one list_feedback lists later");
    // A slot is a page's Variants element: the same slot name on another page is a different slot, applied on its own.
    expect(choose).toContain("Group them by slot: by pageUrl and choice.slot together");
    expect(choose).toContain("render the same Variants element");
    expect(choose).toContain("Choices for different elements are independent, even with the same slot name: apply each of them");
    expect(choose).toContain("replaced it, then set_status resolved");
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
    expect(choose).toContain("take each of your own working items whose slot no longer renders through Variants");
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
    expect(choose).toContain("Run the pre-edit check below on the item (it claims an open item), then step 3 of applying a choice (delete those leftovers) and step 4's checks, npx iterbar check included, before step 5's reply and set_status done");
    expect(choose).toContain("1. Run the pre-edit check on the item: it claims the item and looks up the slot's choices again just before you edit. 2. Replace the Variants element");
    expect(check).toBeLessThan(choose.indexOf("Replace the Variants element"));
    // The check claims only an actionable item, then looks again just before the first edit: a withdrawn choice stops
    // with no code change and keeps the status the user gave it.
    expect(choose).toContain("Claim the item: set_status working only while the latest lookup of its own kind still lists it as open or working. If it no longer does (the user archived, resolved or deleted it), change no code and stop on it");
    expect(choose).toContain("Immediately before the first edit or deletion, look up the slot's choices again with list_feedback and kind: \"choose_variant\", and kind: \"comment\" as well (lookups only; keep your cursor), then read this item again with get_feedback");
    // A winner chosen in a comment goes through the same rules: a kind: "choose_variant" lookup never lists it, so its
    // status comes from a lookup of its own kind, and it is grouped and ordered with the slot's other choices.
    expect(choose).toContain("A winner chosen in a comment is a choice too, and every rule below applies to it");
    expect(choose).toContain("If the comment does not name one slot and one variant without doubt, change no code: reply asking which slot and variant they mean, and set_status needs-info");
    expect(choose).toContain("Wherever these rules look up the choices waiting with list_feedback and kind: \"choose_variant\", also look up kind: \"comment\" (a lookup only; keep your cursor) and count each comment that chooses a winner as a choice for its slot: it is grouped with the slot's other choices and ordered with them by its time");
    // One definition of the deciding reply: an unhandled user reply that names or corrects the winner of a comment
    // choice, or that answers the agent's outstanding question about an already explicit winner (rule 3's restore
    // question, which rule 1 asks too). It decides the choice and its order, never the variant the comment first named.
    expect(choose).toContain("A user reply decides a choice that waits in needs-info when no later agent reply (yours or another client's) has handled it, judged by what the replies say, not by their order or author");
    expect(choose).toContain("it names or corrects the slot or variant of a comment choice, or it says yes without doubt to the agent's outstanding question about applying a winner already explicit in the choice or its thread (rule 3's question whether they want the chosen variant back, which rule 1 asks too, or any later question about that winner). The slot and variant carry forward unless that reply changes them");
    // A correction keeps deciding a comment choice's winner after an agent handled it, so a resumed item keeps it.
    expect(choose).toContain("The user's latest reply in a comment choice's thread (read it with get_feedback) that names or corrects the slot or variant decides that choice's slot and variant, whether or not an agent reply has handled it, never the variant the comment first named; when that reply still leaves doubt, ask again as above. A choose_variant item always keeps its choice");
    // What counts is the winner decision itself: an answer to a side question leaves it pending.
    // A reply that closes a no handles it, so a restart only finishes the status write and never replies twice.
    expect(choose).toContain("An agent reply handles a user reply when it applies the choice, asks the user something further about it or answers their no that the code stays as it is (then only a pending set_status done is left to finish); one that only answers another question in the user's reply or acknowledges it does not");
    expect(choose).toContain("A user may also reply after an agent read the thread and before its question or needs-info reply, which leaves that reply unhandled");
    // A bare acknowledgement, a decision another client already handled (no replay after rule 3's needs-info) and a no
    // to any pending winner question never reopen the item; only the latest answer counts, and a no ends it unchanged.
    expect(choose).toContain("None of these decides a choice: a bare acknowledgement that answers no outstanding question about the winner; a reply a later agent reply already handled (one an agent applied before rule 3 set the item needs-info, for example), even when it names a slot and variant; a no, or any answer that declines the pending winner action. When the user answered the agent's question more than once, only their latest answer counts: a later yes decides, and a later no takes back an earlier yes");
    expect(choose).toContain("When the user's latest answer to the agent's question is a no, change no code: reply that the code stays as it is unless an agent reply already answered that no, then set_status done");
    // set_status cannot set open, so a decided needs-info choice is taken up as working, unless withdrawn.
    expect(choose).toContain("A choice that the lookup of its own kind lists as needs-info waits for the user. Take it up again only when a reply decides it as above: set_status working on it so the rules below take it up (they take only open and working items)");
    expect(choose).not.toContain("later reply of yours");
    expect(choose).not.toContain("sent after your latest reply");
    expect(choose).not.toContain("When such a reply decides a comment choice");
    expect(choose).not.toContain("that names or corrects the slot or variant decides the comment's choice");
    expect(choose).toContain("One the user archived, resolved or deleted stays withdrawn");
    // A reply that changes a claimed comment choice just before the edit stops it: the agent applies what it names now.
    // Just before the edit, the item is read again: a withdrawal seen in that read stops it, and a later no takes back
    // the user's yes, so nothing is restored or deleted.
    expect(choose).toContain("then read this item again with get_feedback. If either read no longer lists it or shows it archived, resolved, deleted or no longer working, the choice was withdrawn: change no code, do not reply or set its status again, and stop on it. If a user reply since you last read the thread changes a comment choice's slot or variant, change no code and take it up again from rule 2 with the choice it names now; if the user's latest answer to the agent's question is now a no, change no code and end the item as above (reply that the code stays as it is, then set_status done); if it leaves the choice in doubt, change no code and ask as above");
    expect(choose).not.toContain("For a comment choice, also read its thread again");
    expect(choose).not.toContain("For either kind, also read its thread again");
    expect(choose).toContain("A choice's time is its createdAt, except that a choice decided by a reply (a comment choice's latest correction, or the yes that took it up again) takes that reply's createdAt; wherever these rules order choices (newest, newer, older, latest), they use this time");
    expect(choose.indexOf("The user's latest reply in a comment choice's thread")).toBeLessThan(choose.indexOf("Finish your own interrupted collapses first"));
    expect(choose).toContain("An item's own status is always read from the lookup of its own kind: kind: \"comment\" for a comment choice, kind: \"choose_variant\" for the others");
    expect(choose.indexOf("A winner chosen in a comment")).toBeLessThan(choose.indexOf("Finish your own interrupted collapses first"));
    // Only a newer actionable choice counts. After the element was replaced, one naming another variant stops the
    // cleanup and asks, and this item is never resolved as replaced.
    expect(choose).toContain("only a newer choice for the slot whose status is open or working counts. A newer choice that is archived, resolved or deleted replaces nothing: ignore it");
    // Before any edit a newer one takes this item's place, but the item is left as it is: it is resolved as replaced
    // only by rule 2's order, so a newest choice withdrawn during its own check leaves it waiting.
    expect(choose).toContain("While the slot still renders through Variants (nothing edited yet), a newer one takes this item's place: change no code, leave this item as it is (no reply and no status write yet), and apply the newest choice instead, from step 1 of applying a choice");
    expect(choose).toContain("This item is resolved as replaced only as rule 2 says, once the newest has passed the pre-edit check or ended with no code change. If the newest is withdrawn instead, group the slot's choices again from a new lookup");
    expect(choose).not.toContain("a newer one replaces this item");
    expect(choose).toContain("a newer one that names this item's variant changes nothing: go on. One that names another variant stops the cleanup: delete nothing, reply with the variant the code keeps and that a newer choice for that variant waits, then set_status needs-info. Never resolve this item as replaced");
    // Older choices are resolved as replaced only once the newest has passed the check or ended without an edit.
    expect(choose).toContain("Leave the older ones as they are until the newest has passed the pre-edit check (it is claimed and still working) or has ended with no code change; then, on each older one, reply that a later choice (name its variant) replaced it, then set_status resolved");
    expect(choose).toContain("If the newest was withdrawn instead, group the slot's choices again from a new lookup");
    // Cleanup deletes only code nothing else in the app still uses, and never a variant a waiting choice names.
    expect(choose).toContain("Delete only code used nowhere else in the app");
    expect(choose).toContain("Never delete a variant that an open or working choice for the slot names");
    expect(choose).toContain("Otherwise it is already collapsed: nothing of a discarded variant remains. Change no code");
    // The rules come before the collapse steps, so the agent groups choices before deleting any variant.
    expect(choose.indexOf("apply only the newest")).toBeLessThan(choose.indexOf("Delete the other variants"));
  });

  it("requires the startup check over every status, the reopening of a resolved thread and attachment-free detail reads", () => {
    const without = (part: string) => deliveryContractProblems(`${SESSION_RULE.replace(part, "")} ${HANDLED_EVENT_RULE}`);
    expect(without("whatever its status, resolved and done ones included, ")).toEqual(["missing: a session starts by checking every item of every status"]);
    expect(without("Such a reply on a resolved or done thread reopens it: ")).toEqual(["missing: an unanswered reply reopens a resolved or done thread"]);
    expect(without(", with includeAttachments: false unless you need its screenshot or evidence")).toEqual(["missing: detail is read without attachments unless needed"]);
  });
});
