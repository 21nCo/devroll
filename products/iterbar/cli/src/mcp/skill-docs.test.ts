import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { deliveryContractProblems } from "./test-support/delivery.js";
import { ITERBAR_MCP_INSTRUCTIONS } from "./server.js";
import { ANNOUNCE_RULE, HANDLED_EVENT_RULE, SESSION_RULE } from "./tools.js";

const skill = (path: string) => fileURLToPath(new URL(`../../../skills/iterbar/${path}`, import.meta.url));
const stopRule = "Before you stop, list_unacknowledged_feedback must return an empty items list";

describe("the shipped Iterbar skill", () => {
  it("explains automatic progress and reserves skill replies for substance", async () => {
    const text = await readFile(skill("SKILL.md"), "utf8");
    expect(text).toContain("Iterbar shows seen and working automatically.");
    expect(text).toContain("Use replies for substantive updates");
  });

  it("explains automatic progress and reserves MCP replies for substance", () => {
    expect(ITERBAR_MCP_INSTRUCTIONS).toContain("Iterbar shows seen and working automatically.");
    expect(ITERBAR_MCP_INSTRUCTIONS).toContain("Use replies for substantive updates");
  });

  it.each(["SKILL.md", "references/tools.md"])("%s states at-least-once delivery and how to skip a handled event", async (path) => {
    expect(deliveryContractProblems(await readFile(skill(path), "utf8"))).toEqual([]);
  });

  it.each(["SKILL.md", "references/tools.md"])("%s requires an empty unacknowledged list before stopping", async (path) => {
    const text = (await readFile(skill(path), "utf8")).replaceAll("`", "").replace(/\s+/g, " ");
    expect(text).toContain(stopRule);
  });

  it("requires an empty unacknowledged list in the MCP session rule", () => {
    expect(SESSION_RULE).toContain(stopRule);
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
    expect(text).toContain("Claim it with set_status working, with expectedStatus the status you last read (open, needs-info, or working for your own). If it fails with status_changed, change no code");
  });

  it("applies winner picks only through one ordered history per slot", async () => {
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replaceAll("**", "").replace(/\s+/g, " ");
    const start = text.indexOf("## Collapse to a chosen variant");
    expect(start).toBeGreaterThan(-1);
    const choose = text.slice(start);
    expect(choose).toContain("Every pick for a slot belongs to one ordered history, which get_slot_picks reads: apply picks only through it, one slot at a time");
    // Applied is the agent's record, not a status alone: a pick marked Done in the bar is closed, and an archive after the record only puts it away.
    expect(choose).toContain("Rendering variant <variant> of slot <slot>. right before you change the slot's render for it, with a second line Before: naming what the slot rendered");
    // Unread user replies are judged by the agent's Read lines, never by who wrote last.
    expect(choose).toContain("Every reply that answers a user reply on a pick also has the line Read up to reply <replyId>., naming the newest user reply you read in that thread");
    expect(choose).toContain("until such a line names it or a later reply; who wrote last does not count");
    expect(choose).toContain("A comment pick that has none of these lines yet gets one before you set it resolved or needs-info, so a stop never leaves it without its slot and variant");
    expect(choose).toContain("Applied variant <variant> of slot <slot>. once it is recorded done");
    expect(choose).toContain("A pick counts as applied only once your Applied line follows its done with no unread user reply before it");
    // The render always matches the history first: an unrecorded edit is put back from code that is still there.
    expect(choose).toContain("First put back each render edit it lists in unrecorded, newest first, unless that pick is next and the action is apply or read");
    expect(choose).toContain("When a session starts, run step 3 for every slot with a pick whose newest such line is Rendering or Applied, whatever its status");
    expect(choose).toContain("first set_status needs-info with expectedStatus the status you read: it then waits in front of the older picks, so none of them is applied or cleaned up until the user answers");
    // Deleting discarded variants' code waits for the user's explicit yes, and a put-back restores the quoted code exactly.
    expect(choose).toContain("Unless it says yes without doubt, delete nothing");
    expect(choose).toContain("delete it only while appliedBy is still this pick, the action is still none or close, and cleanup is still answered with the same cleanupReply");
    expect(choose).toContain("A reply to your Clean up the other variants? question (cleanup is answered) is handled by step 4's clean-up first, including after a restart");
    expect(choose).toContain("If that place still holds the quoted code exactly (the session stopped before the edit), there is nothing to put back");
    expect(choose).toContain("then the file and line of the code you are about to replace and that code exactly as it is, in a fenced block");
    expect(choose).toContain("If that place holds neither, someone changed it since: change nothing");
    expect(choose).toContain("Leave a render your replies do not explain as it is, such as an earlier collapse or an edit the user made");
    expect(choose).toContain("read: read each unread comment with get_feedback, and add it to commentPicks or readComments as step 1 says");
    // A comment counts only when it names one slot and variant, and the agent then passes it on every call.
    expect(choose).toContain("pass it to get_slot_picks in commentPicks, with that variant, every time you call it for that slot");
    expect(choose).toContain("For a comment that chooses a winner but is not a clear pick, change no code");
    expect(choose).toContain("If more than one Variants element named choice.slot can render under the item's pageUrl");
    // The tool's action decides; a decline leaves the fallback picks in order, and a waiting pick changes no code.
    expect(choose).toContain("clarify: next waits for the user. Change no code for this slot");
    // A correction waits for the user's new pick, and the fallback picks wait behind it.
    expect(choose).toContain("the pick waits, and the fallback picks wait behind it");
    expect(choose).toContain("If it declines the pick, set_status resolved, then reply with the Not applying line: the fallback picks stay in order");
    const apply = choose.slice(choose.indexOf("4. To apply next"));
    const order = [
      "Claim it with set_status working",
      "It renders next's variant directly already",
      "Immediately before the render edit, call get_slot_picks again, and only after it read next again with get_feedback as the last read",
      "Then reply with the Rendering line and the Before: line",
      "Render edit: replace the Variants element (or the variant it renders directly) with next's variant rendered directly from its own code, and change no other file",
      "Verify: run the build and the tests, and run npx iterbar check",
      "Otherwise set_status done with expectedStatus working",
      "Then reply with the Applied line and the files you changed",
      "Clean up, only after the pick is applied and only once the user says yes",
      "ask: reply with the Clean up the other variants? line",
      "Delete only discarded code used nowhere else in the app",
    ];
    const at = order.map((step) => apply.indexOf(step));
    expect(at.every((index) => index > -1), JSON.stringify(at)).toBe(true);
    expect(at).toEqual([...at].sort((left, right) => left - right));
    // A withdrawal before the record never marks the pick applied, and the other variants' code is still there.
    expect(apply).toContain("If that fails with status_changed, never post the Applied line: go back to step 3, which puts the render back and asks or applies the next pick through this same step (the other variants' code is all still there)");
    expect(apply).toContain("if this pick is not appliedBy (a user reply arrived before your Applied line, so it does not count), go back to step 3");
    expect(apply).toContain("next's variant's code is gone, or the slot cannot be found: change no code");
    expect(apply).toContain("unless appliedBy is this pick and the action is none or close, delete nothing and go back to step 3");
    expect(apply).toContain("keep the applied variant's code at its own path and under its own name; never move or rename it");
    expect(choose).toContain("An applied pick is never applied again: a repeated event for it changes nothing");
    expect(choose).toContain("A user reply after the Applied line of an applied pick, or on a closed or withdrawn pick, never reopens it");
    expect(choose).toContain("Never collapse a slot without an explicit pick from the user");
  });

  it("sends every pick to the collapse section: the per-item loop and batches never claim, finish or reopen one", async () => {
    const text = (await readFile(skill("SKILL.md"), "utf8")).replaceAll("`", "").replaceAll("**", "").replace(/\s+/g, " ");
    const section = (heading: string, next: string) => {
      const start = text.indexOf(heading);
      expect(start, heading).toBeGreaterThan(-1);
      return text.slice(start, text.indexOf(next, start));
    };
    const iterate = section("## Iterate on comments", "1. At the start of a session");
    expect(iterate).toContain("is a pick: handle it only under \"Collapse to a chosen variant\" below, replies in its thread included");
    expect(iterate).toContain("The steps here and under Batches never claim a pick, change code for it, set its status, or reopen it on a reply");
    const batches = section("### Batches", "When nothing new is left");
    const aside = "2. First set aside every pick in the batch (see \"Collapse to a chosen variant\"), before any set_status";
    expect(batches).toContain(aside);
    expect(batches).toContain("when the entry with the link is itself a pick, leave it to that section");
    expect(batches).toContain("An entry that is not a pick and has such a link is an earlier copy, even when the copy it names is a pick");
    expect(batches.indexOf(aside)).toBeLessThan(batches.indexOf("set_status working on every other unfinished item"));
  });

  it("requires the startup check over every status, the reopening of a resolved thread and attachment-free detail reads", () => {
    const without = (part: string) => deliveryContractProblems(`${SESSION_RULE.replace(part, "")} ${HANDLED_EVENT_RULE}`);
    expect(without("whatever its status, resolved and done ones included, ")).toEqual(["missing: a session starts by checking every item of every status"]);
    expect(without("Such a reply on a resolved or done thread reopens it: ")).toEqual(["missing: an unanswered reply reopens a resolved or done thread"]);
    expect(without(", with includeAttachments: false unless you need its screenshot or evidence")).toEqual(["missing: detail is read without attachments unless needed"]);
  });

  it("lists announce_update and tells agents to announce a preview update instead of replying", async () => {
    const plain = (text: string) => text.replaceAll("`", "").replace(/\s+/g, " ");
    const guide = plain(await readFile(skill("SKILL.md"), "utf8"));
    expect(guide.slice(0, guide.indexOf("## Create N variants"))).toContain("announce_update");
    expect(ITERBAR_MCP_INSTRUCTIONS).toContain(ANNOUNCE_RULE);
    for (const text of [guide, ANNOUNCE_RULE]) {
      expect(text).toContain("Before a change that interrupts the running preview");
      expect(text).toContain("Announce instead of replying: never post a reply in a feedback thread only to say that the preview is about to change");
      expect(text).toContain("Once the preview is ready again, call announce_update with clear: true");
      expect(text).toContain("so do not count on the user having seen one");
    }
    expect(guide).toContain("If it fails with daemon_outdated, nothing was announced. Go on with the change without announcing it, do not reply in a thread instead");
    // An MCP server older than the skill lacks only this tool, which must not stop the feedback loop.
    expect(guide).toContain("If only announce_update is missing, the project's Iterbar MCP server is older than this skill: work through feedback as usual, without announcing");
    expect(guide).toContain("If you have no announce_update tool while the other Iterbar tools are there, do the same, but ask the user to update Iterbar in the project and restart the MCP server");
    expect(guide).toContain("If another agent's announcement has replaced yours, the clear leaves it in place and returns it");
    const reference = plain(await readFile(skill("references/tools.md"), "utf8"));
    expect(reference).toContain("## announce_update");
    expect(reference).toContain("When another agent has replaced the announcement you made, clear: true leaves theirs in place and returns it.");
    expect(reference).toContain("so do not count on the user having seen one");
    expect(reference).toContain("lacks what the call needs (expectedStatus on set_status, or announce_update). Nothing was sent.");
  });
});
