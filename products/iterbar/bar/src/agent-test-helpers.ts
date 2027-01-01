// Fixtures shared by the tests of the built-in agent. Not part of the package.
import type { Thread } from "@devroll/iteration";
import { feedbackSchema, SCHEMA_VERSION, type Feedback } from "@iterbar/core";

export const AT = "2026-03-01T10:00:00.000Z";

export function feedback(changes: Record<string, unknown> = {}): Feedback {
  return feedbackSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    id: "fb_0123456789",
    kind: "comment",
    text: "Make the heading bigger",
    pageUrl: "http://localhost:5173/pricing",
    target: {
      selector: "main > h1", textExcerpt: "Simple pricing", boundingBox: { x: 16, y: 40, width: 320, height: 48 },
      sourceLocation: { path: "src/routes/Pricing.tsx", line: 12, column: 5 },
    },
    activeVariants: [{ slot: "hero", variant: "bold" }],
    screenshotUnavailableReason: null,
    screenshot: { id: "att_0123456789", kind: "screenshot", mediaType: "image/png", byteLength: 2048, sha256: "a".repeat(64) },
    evidence: null,
    replies: [],
    status: "open",
    createdAt: AT,
    updatedAt: AT,
    ...changes,
  });
}

export function thread(id: string, feedbackId: string | null, answers: readonly string[] = []): Thread {
  return {
    schemaVersion: 1, id, kind: feedbackId === null ? "chat" : "comment", title: "", status: "open",
    anchor: feedbackId === null ? null : { pageUrl: null, target: null, activeVariants: {}, viewportWidth: null, surface: { feedbackId } },
    choice: null, agent: null, claim: null, lastTurnId: null, createdAt: AT, updatedAt: AT,
    messages: answers.map((text, index) => ({
      id: `message-${index}`, author: { kind: "agent", name: null }, text, createdAt: AT, context: null, attachments: [], turnId: `turn-${index}`,
    })),
  };
}
