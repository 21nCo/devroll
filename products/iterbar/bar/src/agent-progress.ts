import { feedbackEventKey, type Feedback, type FeedbackStatus } from "@iterbar/core";
import { agentLabel } from "./dev/agent-runs.js";
import type { IconName } from "./icons.js";

/** Badge labels for a daemon that does not report delivery. */
export const STATUS_LABELS: Readonly<Record<FeedbackStatus, string>> = {
  open: "Open",
  working: "In progress",
  "needs-info": "Needs info",
  done: "Done",
  resolved: "Done",
  archived: "Archived",
};

const STATES = {
  sent: { label: "Sent", glyph: "comment" },
  seen: { label: "Seen", glyph: "check" },
  working: { label: "Working", glyph: "clock" },
  "needs-info": { label: "Needs info", glyph: "help" },
  done: { label: "Done", glyph: "check" },
} satisfies Record<string, { label: string; glyph: IconName }>;

function age(timestamp: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(timestamp)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

/** The shared presentation of the original comment's delivery on a pin and its inbox row. */
export function agentProgress(feedback: Feedback, supportsDelivery: boolean, now = Date.now()) {
  if (feedback.status === "archived" || (!supportsDelivery && feedback.delivery === undefined)) return null;
  const receipt = feedback.delivery?.[feedbackEventKey(feedback.id)];
  const seenAt = receipt?.deliveredAt;
  const acknowledged = receipt?.acknowledgedAt !== undefined;
  const kind = feedback.status === "open" ? (seenAt || acknowledged ? "seen" : "sent")
    : feedback.status === "resolved" ? "done" : feedback.status;
  const detail = seenAt
    ? `Seen by ${agentLabel(receipt?.deliveredTo ?? null)} (latest). First seen ${age(seenAt, now)}`
    : acknowledged ? "Acknowledged"
      : kind === "sent" ? `Not seen yet, sent ${age(feedback.createdAt, now)}`
        : `Sent ${age(feedback.createdAt, now)}`;
  return { kind, ...STATES[kind], detail };
}
