import type { Action, Decision, ReportReceipt, ReviewDecisions, ReviewItem, ReviewRequest } from "./schema";

export type Scenario = "undecided" | "partial" | "stale" | "submitted";

/** Owner input preset for each mockup state. Items and evidence are always the real fixture. */
const PRESETS: Record<string, Record<"partial", Record<string, { action: string; comment?: string }>>> = {
  "audit-v6-2026-12-08": {
    partial: {
      "draft-01": { action: "file" },
      "draft-02": { action: "edits", comment: "Confirm upstream ownership with Pager before filing." },
      "draft-03": { action: "file" },
      "draft-04": { action: "file" },
      "draft-06": { action: "file" },
      "draft-13": { action: "later" },
    },
  },
  "monday-2026-12-14": {
    partial: {
      "rerun-loop-review": { action: "run" },
    },
  },
  "roadmap-2026-12-07-r3": {
    partial: {
      docsfn: { action: "accept" },
      plugfn: { action: "accept" },
      "hostfn-routes": { action: "accept" },
      "iterbar-v1": { action: "accept" },
      "nucleum-files": { action: "accept" },
      "nucleum-migration": { action: "later" },
    },
  },
};

/** Agent progress shown on decided items in the partly decided state (from mark_working / mark_applied). */
const AGENT_STATUS: Record<string, Record<string, "working" | "applied">> = {
  "audit-v6-2026-12-08": { "draft-01": "working", "draft-03": "working" },
  "roadmap-2026-12-07-r3": { docsfn: "applied", plugfn: "working" },
  "monday-2026-12-14": { "rerun-loop-review": "working" },
};

/** Reports already opened in the partly decided state. */
const READ_PRESET: Record<string, string[]> = { "monday-2026-12-14": ["pulse", "loop-review"] };

let T0 = Date.parse("2026-12-09T07:40:00Z");
const stamp = (n: number) => new Date(T0 + n * 47_000).toISOString();

export class Review {
  request: ReviewRequest;
  scenario = $state<Scenario>("undecided");
  decisions = $state<Record<string, Decision>>({});
  comments = $state<Record<string, string>>({});
  selected = $state<string>("");
  submittedAt = $state<string | null>(null);
  agentStatus = $state<Record<string, "working" | "applied">>({});
  snapshot = $state("computing…");
  confirmRest = $state(false);
  confirmSubmit = $state(false);
  refreshAsked = $state<Record<string, boolean>>({});
  flash = $state<string | null>(null);
  /** Report items: when opened and acknowledged, and attention lines the owner asked to have decided. */
  readAt = $state<Record<string, string>>({});
  ackAt = $state<Record<string, string>>({});
  asked = $state<Record<string, { text: string; comment?: string; at: string }>>({});
  /** The report a link was followed from, for Back. Cleared when the owner picks from the list. */
  cameFrom = $state<string | null>(null);
  /** Export and backup status, per scope (`bundle` or a report id). */
  exports = $state<Record<string, { exportedAt?: string; backup?: "running" | "done" | "failed"; backedUpAt?: string; step?: number }>>({});
  initialised = false;

  constructor(request: ReviewRequest) {
    this.request = request;
    this.selected = request.items[0]!.id;
    void this.hash();
  }

  private async hash() {
    const bytes = new TextEncoder().encode(JSON.stringify(this.request));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    this.snapshot = "sha256:" + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  get items(): ReviewItem[] {
    return this.request.items;
  }

  item(id: string): ReviewItem {
    return this.request.items.find((i) => i.id === id)!;
  }

  get current(): ReviewItem {
    return this.item(this.selected);
  }

  isReport(id: string): boolean {
    return this.item(id).type === "report";
  }

  /** Items that need a decision. Totals, the meter, Open and Accept the rest count only these. */
  get decisionItems(): ReviewItem[] {
    return this.items.filter((i) => i.type !== "report");
  }

  get reportItems(): ReviewItem[] {
    return this.items.filter((i) => i.type === "report");
  }

  get readCount(): number {
    return this.reportItems.filter((i) => this.readAt[i.id]).length;
  }

  /** Opening a report counts as reading it; nothing else is needed. */
  markRead(id: string) {
    if (!this.isReport(id) || this.readAt[id]) return;
    this.readAt = { ...this.readAt, [id]: new Date().toISOString() };
  }

  acknowledge(id: string) {
    if (this.submitted) return;
    const next = { ...this.ackAt };
    if (next[id]) delete next[id];
    else next[id] = new Date().toISOString();
    this.ackAt = next;
  }

  askDecision(itemId: string, lineId: string, text: string) {
    if (this.submitted) return;
    const key = `${itemId}/${lineId}`;
    const next = { ...this.asked };
    if (next[key]) delete next[key];
    else next[key] = { text, at: new Date().toISOString() };
    this.asked = next;
  }

  askedOn(itemId: string): number {
    return Object.keys(this.asked).filter((k) => k.startsWith(itemId + "/")).length;
  }

  /** Decision items raised by a report in this review. */
  decisionsFrom(reportId: string): ReviewItem[] {
    return this.items.filter((i) => i.fromReport === reportId);
  }

  isStale(id: string): boolean {
    return this.scenario === "stale" && !!this.request.stale?.[id];
  }

  get staleIds(): string[] {
    return this.items.filter((i) => this.isStale(i.id)).map((i) => i.id);
  }

  get submitted(): boolean {
    return this.submittedAt !== null;
  }

  get decidedCount(): number {
    return Object.keys(this.decisions).length;
  }

  get openIds(): string[] {
    return this.decisionItems.filter((i) => !this.decisions[i.id]).map((i) => i.id);
  }

  /** Undecided items that "Accept the rest as recommended" would decide (stale items are left for the owner). */
  get restIds(): string[] {
    return this.openIds.filter((id) => !this.isStale(id));
  }

  counts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const d of Object.values(this.decisions)) out[d.label] = (out[d.label] ?? 0) + 1;
    return out;
  }

  action(item: ReviewItem, id: string): Action {
    return item.actions.find((a) => a.id === id)!;
  }

  needsComment(item: ReviewItem, actionId: string): boolean {
    return !!item.comment?.requiredFor?.includes(actionId);
  }

  decide(itemId: string, actionId: string, via: Decision["via"] = "item", at?: string) {
    if (this.submitted) return;
    const item = this.item(itemId);
    const current = this.decisions[itemId];
    if (current && current.actionId === actionId && via === "item") {
      // Picking the chosen action again clears it.
      const next = { ...this.decisions };
      delete next[itemId];
      this.decisions = next;
      return;
    }
    const action = this.action(item, actionId);
    let comment = this.comments[itemId]?.trim() || undefined;
    if (!comment && via === "accept-rest" && this.needsComment(item, actionId)) comment = item.recommendationReason;
    this.decisions = {
      ...this.decisions,
      [itemId]: {
        itemId, actionId, kind: action.kind, label: action.label, outcome: action.outcome,
        ...(comment ? { comment } : {}),
        decidedAt: at ?? new Date().toISOString(), via,
        basis: this.isStale(itemId) ? "stale" : "current",
      },
    };
  }

  setComment(itemId: string, text: string) {
    this.comments = { ...this.comments, [itemId]: text };
    const d = this.decisions[itemId];
    if (d) this.decisions = { ...this.decisions, [itemId]: { ...d, ...(text.trim() ? { comment: text.trim() } : { comment: undefined }) } };
  }

  acceptRest() {
    for (const id of this.restIds) this.decide(id, this.item(id).recommended, "accept-rest");
    this.confirmRest = false;
    this.flash = "Accepted the rest as recommended";
  }

  submit() {
    this.submittedAt = new Date().toISOString();
    this.confirmSubmit = false;
  }

  reopen() {
    this.submittedAt = null;
  }

  next(after = this.selected): string | undefined {
    const ids = this.items.map((i) => i.id);
    const start = ids.indexOf(after);
    return [...ids.slice(start + 1), ...ids.slice(0, start)].find((id) => !this.decisions[id] && !this.isReport(id));
  }

  setScenario(s: Scenario) {
    this.initialised = true;
    // Preset decisions land a few minutes after the review was sent (the first two reviews keep their Dec 9 times).
    T0 = this.reportItems.length ? Date.parse(this.request.createdAt) + 5 * 60_000 : Date.parse("2026-12-09T07:40:00Z");
    this.scenario = s;
    this.decisions = {};
    this.comments = {};
    this.submittedAt = null;
    this.agentStatus = {};
    this.refreshAsked = {};
    this.readAt = {};
    this.ackAt = {};
    this.asked = {};
    this.cameFrom = null;
    this.exports = {};
    this.confirmRest = false;
    this.confirmSubmit = false;
    const preset = PRESETS[this.request.reviewId]?.partial ?? {};
    if (s === "partial" || s === "stale" || s === "submitted") {
      let n = 0;
      for (const [id, p] of Object.entries(preset)) {
        if (p.comment) this.comments[id] = p.comment;
        this.decide(id, p.action, "item", stamp(n++));
      }
      this.agentStatus = { ...(AGENT_STATUS[this.request.reviewId] ?? {}) };
      for (const id of READ_PRESET[this.request.reviewId] ?? []) this.readAt[id] = stamp(1);
    }
    if (s === "submitted") {
      for (const id of this.openIds) this.decide(id, this.item(id).recommended, "accept-rest", stamp(20));
      this.submittedAt = stamp(22);
    }
    if (s === "stale") {
      const first = this.staleIds[0];
      if (first) this.selected = first;
    } else if (!this.selected || s === "undecided") {
      this.selected = this.items[0]!.id;
    }
    this.markRead(this.selected);
  }

  summaryLine(): string {
    const c = this.counts();
    const parts = Object.entries(c).map(([label, n]) => `${n} ${label.toLowerCase()}`);
    const open = this.openIds.length;
    const reports = this.reportItems.length;
    const asks = Object.keys(this.asked).length;
    const tail = reports ? ` ${this.readCount} of ${reports} reports read${asks ? `; ${asks} report line${asks > 1 ? "s" : ""} to turn into decisions` : ""}.` : "";
    return `${this.decidedCount} of ${this.decisionItems.length} decided${parts.length ? ": " + parts.join(", ") : ""}${open ? `; ${open} still open` : ""}.${tail}`;
  }

  decisionsJson(): ReviewDecisions {
    return {
      schema: "diffpanel.decisions/1",
      reviewId: this.request.reviewId,
      revision: this.request.revision,
      snapshot: this.snapshot,
      state: this.submitted ? "submitted" : "open",
      ...(this.submittedAt ? { submittedAt: this.submittedAt } : {}),
      decisions: this.items.map((i) => this.decisions[i.id]).filter((d): d is Decision => !!d),
      open: this.openIds,
      stale: this.staleIds,
      summary: this.summaryLine(),
      ...(this.reportItems.length ? { reports: this.receipts() } : {}),
    };
  }

  receipts(): ReportReceipt[] {
    return this.reportItems.map((i) => ({
      itemId: i.id,
      ...(this.readAt[i.id] ? { readAt: this.readAt[i.id] } : {}),
      ...(this.ackAt[i.id] ? { acknowledgedAt: this.ackAt[i.id] } : {}),
      decisionAsked: Object.entries(this.asked)
        .filter(([k]) => k.startsWith(i.id + "/"))
        .map(([k, v]) => ({ line: k.slice(i.id.length + 1), text: v.text, ...(v.comment ? { comment: v.comment } : {}), at: v.at })),
    }));
  }
}
