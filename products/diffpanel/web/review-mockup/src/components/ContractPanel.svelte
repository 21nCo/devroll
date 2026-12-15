<script lang="ts">
  import type { Review } from "../lib/review.svelte";
  import type { SequenceDiagram as Seq } from "../lib/schema";
  import { preview } from "../lib/json";
  import SequenceDiagram from "./SequenceDiagram.svelte";
  let { review }: { review: Review } = $props();

  const protocol: Seq = {
    kind: "sequence",
    title: "A decision review, end to end",
    participants: [
      { id: "agent", label: "Agent (any harness)" },
      { id: "dp", label: "Diffpanel (local web)" },
      { id: "owner", label: "Owner" },
      { id: "orca", label: "Where the ask lives" },
    ],
    messages: [
      { from: "agent", to: "dp", text: "publish_review(request) → reviewId, url", ref: "validates diffpanel.review/1, stores the snapshot" },
      { from: "agent", to: "orca", text: "posts the “Review in Diffpanel” link", ref: "an Orca item, Linear issue, PR or chat: the agent's own tools" },
      { from: "agent", to: "dp", text: "wait_for_decisions(reviewId, cursor)", ref: "blocks like Iterbar's wait_for_feedback" },
      { from: "owner", to: "dp", text: "opens the link; Diffpanel re-reads every basis", ref: "git ref heads, Linear updatedAt → stale flags" },
      { from: "owner", to: "dp", text: "decides an item (button + optional comment)" },
      { from: "dp", to: "agent", text: "decided event: item, action, outcome, comment", tone: "ok" },
      { from: "agent", to: "dp", text: "mark_working / mark_applied(itemId)", ref: "the owner sees progress on decided items" },
      { from: "owner", to: "dp", text: "Accept the rest as recommended, then Submit" },
      { from: "dp", to: "agent", text: "submitted event + ReviewDecisions", tone: "ok" },
      { from: "agent", to: "orca", text: "posts the summary line, resolves the ask", ref: "Diffpanel never writes there" },
    ],
  };

  const tools = [
    ["publish_review", "request", "Validate and store a review; returns reviewId, revision and the local URL. Resending with the same reviewId and a higher revision supersedes the open one and carries decisions over for unchanged items."],
    ["wait_for_decisions", "reviewId, cursor?, timeoutSeconds?", "Block until the owner decides, changes or clears an item, asks for a refresh, or submits. Returns events, the current ReviewDecisions and a cursor (same cursor rules as Iterbar's wait_for_feedback)."],
    ["get_decisions", "reviewId", "Read the current ReviewDecisions without waiting."],
    ["mark_working / mark_applied", "reviewId, itemId, note?", "Report progress on a decided item; shown on the item and in the list. Fails if the owner changed that decision since the agent read it."],
    ["reply", "reviewId, itemId, text", "Answer a comment or a refresh request in the item's thread."],
    ["export_ready (event)", "reviewId, scope, files {html, json}", "Diffpanel wrote a self-contained HTML export and its source JSON; the agent uploads both to its archive."],
    ["backup_status", "reviewId, scope, step (exported | uploaded | summary_written | failed), note?", "The agent reports each backup step; Diffpanel shows it in the Export sheet."],
    ["list_reviews", "state?", "Open and submitted reviews in this Diffpanel library."],
  ];

  const oi = $derived(review.request.origin);
  const sampleItem = $derived(review.items.find((i) => i.evidence.some((e) => e.type === "diagram")) ?? review.items[0]);
</script>

<div class="contract">
  <section class="intro">
    <h1>Agent contract</h1>
    <p class="sm muted">How an agent sends a review to Diffpanel and gets the owner's decisions back. The two screens in this mockup are built only from requests in this shape; the right-hand panels show live decisions as you click.</p>
  </section>

  <section class="card">
    <h2>Protocol</h2>
    <SequenceDiagram diagram={protocol} />
  </section>

  <section class="grid2">
    <div class="card">
      <h2>Request: <code>diffpanel.review/1</code></h2>
      <ul class="fields sm">
        <li><code>reviewId</code>, <code>revision</code>: stable id; the agent bumps the revision when it resends.</li>
        <li><code>title</code>, <code>ask</code>, <code>requestedBy</code> (agent name), <code>context</code> (scope, sources).</li>
        <li><code>origin</code> (optional): where the ask lives, <code>{"{"}kind, label, url{"}"}</code>: an Orca item, Linear issue, GitHub PR or any URL. Diffpanel only links to it.</li>
        <li><code>items[]</code>: <code>title</code>, <code>summary</code>, optional <code>proposal</code>, <code>badges</code>, <code>evidence[]</code> (code at a commit, diff, link, sequence diagram, Linear issues).</li>
        <li><code>actions[]</code>: 2–5 per item, each <code>{"{"}id, kind, label, outcome{"}"}</code>. <code>kind</code> is accept, reject, later or custom; <code>outcome</code> says what happens.</li>
        <li><code>recommended</code> (an action id) and <code>recommendationReason</code>.</li>
        <li><code>comment.requiredFor</code>: actions that need a comment. A comment box is always there.</li>
        <li><code>basis[]</code>: what the item was written against: a git ref and commit, or a Linear issue and its <code>updatedAt</code>.</li>
        <li><code>visuals[]</code> and <code>releases[]</code>: graph and timeline data that reference item ids, so nodes link to items.</li>
        <li><code>type: "report"</code> items: no actions. <code>report</code> holds <code>source</code>, <code>run?</code>, <code>parent?</code>, <code>glance?</code> and generic <code>blocks[]</code> (see Report schema). <code>bundle</code> on the request makes the reports one linked set. A decision raised by a report names it in <code>fromReport</code>.</li>
      </ul>
    </div>
    <div class="card">
      <h2>Decisions: <code>diffpanel.decisions/1</code></h2>
      <ul class="fields sm">
        <li><code>reviewId</code>, <code>revision</code>, <code>snapshot</code> (sha256 of the request as shown).</li>
        <li><code>state</code>: open while the owner works, submitted after Submit.</li>
        <li><code>decisions[]</code>: <code>itemId</code>, <code>actionId</code>, <code>kind</code>, <code>label</code>, <code>outcome</code>, <code>comment</code>, <code>decidedAt</code>, <code>via</code> (item or accept-rest), <code>basis</code> (current or stale).</li>
        <li><code>open[]</code>, <code>stale[]</code>: item ids still undecided or stale.</li>
        <li><code>summary</code>: the one line the agent posts where the ask lives.</li>
        <li><code>reports[]</code> (only when the review has report items): per report <code>readAt</code>, optional <code>acknowledgedAt</code>, and <code>decisionAsked[]</code>, attention lines the owner wants back as decision items in the next revision. Reports never appear in <code>open</code>.</li>
      </ul>
      <p class="xs muted">Events from <code>wait_for_decisions</code>: <code>decided</code>, <code>changed</code>, <code>cleared</code>, <code>refresh_requested</code>, <code>submitted</code>, <code>reopened</code>.</p>
    </div>
  </section>

  <section class="card">
    <h2>MCP tools</h2>
    <table class="sm">
      <thead><tr><th>Tool</th><th>Input</th><th>What it does</th></tr></thead>
      <tbody>{#each tools as [n, i, d]}<tr><td><code>{n}</code></td><td class="muted"><code>{i}</code></td><td>{d}</td></tr>{/each}</tbody>
    </table>
  </section>

  <section class="grid2">
    <div class="card">
      <h2>Stale detection</h2>
      <ul class="fields sm">
        <li>On open and before Submit, Diffpanel re-reads each item's <code>basis</code>: the git ref's head (and a compare of the evidence paths), or the Linear issue's <code>updatedAt</code>.</li>
        <li>Changed means stale. The item says what moved and offers “Ask the agent to re-check” (a <code>refresh_requested</code> event) or deciding anyway (the decision is marked stale).</li>
        <li>“Accept the rest as recommended” skips stale items.</li>
      </ul>
    </div>
    <div class="card">
      <h2>Where the ask lives</h2>
      <div class="orca">
        <div class="row xs"><span class="chip {review.submitted ? 'ok' : 'danger'}">{review.submitted ? "In progress" : "Needs you"}</span><span class="muted">{oi?.label} · from {review.request.requestedBy.agent}</span></div>
        <div class="sm strong">{oi?.title}</div>
        {#if review.submitted}
          <p class="xs">Owner submitted in Diffpanel: {review.summaryLine()}</p>
        {:else}
          <p class="xs muted">{review.items.length} items to decide. {review.decidedCount ? `${review.decidedCount} decided so far.` : ""}</p>
          <div class="row"><span class="btn sm primary">Review in Diffpanel</span><span class="xs faint">opens http://127.0.0.1:…/r/{review.request.reviewId}</span></div>
        {/if}
      </div>
      <p class="xs muted" style="margin-top:8px">Diffpanel is harness-agnostic: <code>origin</code> is optional, and Diffpanel only links to it. Whatever runs the agent (Orca, Claude Code, Codex, an editor) posts the link and, after Submit, the one line, with its own tools. Here the origin is an Orca item; switch the review to Submitted to see the after view.</p>
    </div>
    <div class="card">
      <h2>Surface and privacy</h2>
      <ul class="fields sm">
        <li>Diffpanel's web surface runs locally (<code>diffpanel serve</code>) on the same library the extension reads. Agents reach it over MCP from any harness.</li>
        <li>Reviews carry private data: they stay in the local library; a hosted version comes later. Nothing Serro goes in.</li>
        <li>The host (the CLI or the VS Code / Cursor extension) tells the page which editors it found, as <code>diffpanel.host/1</code>: <code>kind</code>, <code>currentEditor</code> in the extension, and <code>editors[]</code> with how each was found (its command on PATH or its app). It stays on this machine and never goes to the agent.</li>
      </ul>
    </div>
  </section>

  <section class="grid2">
    <div class="card">
      <h2>Example request item</h2>
      <pre>{preview(sampleItem)}</pre>
    </div>
    <div class="card">
      <h2>Decisions now ({review.request.reviewId})</h2>
      <pre>{JSON.stringify(review.decisionsJson(), null, 2)}</pre>
    </div>
  </section>
</div>

<style>
  .contract { display: grid; gap: 16px; padding: 20px; max-width: 1240px; margin: 0 auto; }
  .intro { display: grid; gap: 4px; }
  h1 { font-size: 21px; }
  h2 { font-size: 15px; margin-bottom: 10px; }
  .card { padding: 14px 16px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); min-width: 0; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  .grid2:has(> :nth-child(3)) { grid-template-columns: 1fr 1fr 1fr; }
  .orca { display: grid; gap: 6px; padding: 10px 12px; border: 1px solid var(--dp-border); border-radius: 8px; background: var(--dp-surface); }
  .strong { color: var(--dp-strong); font-weight: 500; }
  .fields { margin: 0; padding-left: 18px; display: grid; gap: 5px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 7px 8px; border-top: 1px solid var(--dp-border); vertical-align: top; }
  th { font-weight: 500; color: var(--dp-muted); font-size: var(--dp-text-xs); border-top: 0; }
  td:first-child { white-space: nowrap; }
  pre { margin: 0; max-height: 420px; overflow: auto; font-size: 11.5px; line-height: 1.5; background: var(--dp-surface); padding: 10px; border-radius: 6px; }
  code { background: var(--dp-sunken); padding: 0 4px; border-radius: 4px; }
</style>
