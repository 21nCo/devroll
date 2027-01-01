import type { Thread, TurnState } from "@devroll/iteration";
import type { UndoTurnResult } from "@devroll/iteration/client";
import { anchorFrameId } from "./comment";

export function hasCanvasResult(thread: Thread, turn: TurnState | undefined): boolean {
  return thread.lastTurnId !== null && thread.lastTurnChanged !== false && anchorFrameId(thread) !== null
    && thread.status !== "done" && thread.status !== "archived" && thread.status !== "working"
    && turn?.status !== "running" && turn?.status !== "awaiting-approval";
}

export function canvasUndoMessage(result: UndoTurnResult): string {
  const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;
  const { restored, skipped, ambiguous } = result;
  if (result.needsConfirmation) return "This turn needs confirmation in chat. No files were undone.";
  const start = restored.length === 0
    ? result.undone ? "The files were already as they were before the turn." : "No files were undone."
    : `Undid ${files(restored.length)}.`;
  return [
    start,
    ...(skipped.length ? [`${files(skipped.length)} changed again and ${skipped.length === 1 ? "was" : "were"} left alone.`] : []),
    ...(ambiguous.length ? [`${files(ambiguous.length)} may hold changes that are not the agent's.`] : []),
  ].join(" ");
}
