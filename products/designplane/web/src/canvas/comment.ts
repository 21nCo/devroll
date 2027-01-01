/** Turns a pick inside a tile into the context of a comment thread, and into the daemon's selection record. */
import type { CaptureChildMessage, Selection, SlotState } from "@designplane/core";
import type { MessageContext, Thread } from "@devroll/iteration";
import type { TileSpec } from "./layout";

export type PickedMessage = Extract<CaptureChildMessage, { type: "picked" }>;

const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

/** The variant each slot shows in a tile: what the page reported, else what the tile asked for. */
export function activeVariantsOf(spec: TileSpec, slots: readonly SlotState[]): Record<string, string> {
  const active: Record<string, string> = { ...spec.variants };
  for (const slot of slots) active[slot.slot] = slot.activeVariant;
  return active;
}

export function buildMessageContext(spec: TileSpec, picked: PickedMessage, slots: readonly SlotState[], subject: Readonly<Record<string, unknown>> = {}): MessageContext {
  const { target } = picked;
  const location = target.sourceLocation;
  return {
    pageUrl: clip(picked.pageUrl, 4096),
    target: {
      selector: clip(target.selector, 2048),
      textExcerpt: clip(target.textExcerpt, 200),
      boundingBox: { x: target.boundingBox.x, y: target.boundingBox.y, width: Math.max(0, target.boundingBox.width), height: Math.max(0, target.boundingBox.height) },
      // The thread protocol takes whole, one-based positions; anything else is dropped rather than sent wrong.
      sourceLocation: location && Number.isInteger(location.line) && Number.isInteger(location.column) && location.line > 0 && location.column > 0 && location.path.length > 0
        ? { path: clip(location.path, 1024), line: location.line, column: location.column }
        : null,
    },
    activeVariants: activeVariantsOf(spec, slots),
    viewportWidth: spec.width,
    surface: { tileId: spec.id, frameId: spec.frameId, filePath: spec.filePath, ...subject },
  };
}

/** The record `POST /selection` takes, so an external agent can ask what the owner picked. */
export function buildSelection(spec: TileSpec, picked: PickedMessage, slots: readonly SlotState[], at: Date): Selection {
  return {
    tileId: spec.id,
    frameId: spec.frameId,
    filePath: spec.filePath,
    pageUrl: picked.pageUrl,
    viewportWidth: spec.width,
    activeVariants: activeVariantsOf(spec, slots),
    target: picked.target,
    at: at.toISOString(),
  };
}

/** The context of a thread about a tile without a picked element. */
export function buildTileContext(spec: TileSpec, activeVariants: Record<string, string>): MessageContext {
  return {
    pageUrl: null,
    target: null,
    activeVariants,
    viewportWidth: spec.width,
    surface: { tileId: spec.id, frameId: spec.frameId, filePath: spec.filePath },
  };
}

/** The context of a "choose winner" thread: the frame, with the winning variant active. */
export function buildChoiceContext(spec: TileSpec, slot: string, variant: string): MessageContext {
  return buildTileContext(spec, { ...spec.variants, [slot]: variant });
}

export function choiceMessage(slot: string, variant: string): string {
  return `Keep ${variant} for ${slot} and remove the other options.`;
}

function surfaceString(context: MessageContext | null, key: string): string | null {
  const value = context?.surface?.[key];
  return typeof value === "string" ? value : null;
}

/** The frame a thread is anchored to, if any. */
export function anchorFrameId(thread: Pick<Thread, "anchor">): string | null {
  return surfaceString(thread.anchor, "frameId");
}

/** The chat of the asset a comment on a place is about. */
export function anchorAsset(thread: Pick<Thread, "anchor">): string | null {
  return surfaceString(thread.anchor, "about");
}

export function anchorTileId(thread: Pick<Thread, "anchor">): string | null {
  return surfaceString(thread.anchor, "tileId");
}
