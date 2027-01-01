import {
  activeVariantsSchema,
  parseSourceLocation,
  readPageApi,
  registrySnapshotSchema,
  safeParseMessage,
  type ActiveVariant,
  type FeedbackTarget,
  type SourceLocation,
} from "@iterbar/core";
import { describeTarget as describe, labelElement as label, nearestStampedLocation, type TargetLabel } from "@devroll/capture";

/** The location stamped on the element or its nearest ancestor with a well-formed `data-iterbar-src`. */
export function nearestSourceLocation(element: Element): SourceLocation | null {
  return nearestStampedLocation(element, parseSourceLocation);
}

/** What a comment about `element` says it is about, or `null` when no selector can name it. */
export function describeTarget(element: Element): FeedbackTarget | null {
  return describe(element, nearestSourceLocation);
}

/** A readable label for a picked element. */
export function labelElement(element: Element, target: FeedbackTarget | null = describeTarget(element)): TargetLabel {
  return label(element, nearestSourceLocation, target);
}

/** The variant each slot on the page shows, from the page API; empty without a registry or with an unreadable one. */
export function readActiveVariants(): ActiveVariant[] {
  try {
    const api = readPageApi();
    if (!api) return [];
    // Read as a protocol message, so a registry from protocol version 1 (`activeVersion`) is upgraded first.
    const snapshot = safeParseMessage(registrySnapshotSchema, api.getSnapshot(), "registry snapshot");
    if (!snapshot.success) return [];
    const variants = snapshot.data.slots.map((slot) => ({ slot: slot.slot, variant: slot.activeVariant }));
    const parsed = activeVariantsSchema.safeParse(variants);
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}
