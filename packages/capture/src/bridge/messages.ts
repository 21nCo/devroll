import type { TargetDescription } from "../target.js";

/** The version every bridge message carries as `dp`. */
export const BRIDGE_VERSION = 1;

/** One variants slot on the page and the variant it shows. */
export interface SlotState {
  slot: string;
  variants: string[];
  defaultVariant: string;
  activeVariant: string;
  descriptions?: Record<string, string> | undefined;
}

/** What the framed page tells the page that frames it. */
export type CaptureChildMessage =
  | { type: "ready"; slots: SlotState[]; documentHeight: number; title: string }
  | { type: "resized"; documentHeight: number }
  | { type: "slots"; slots: SlotState[] }
  | { type: "hover"; target: TargetDescription | null }
  /** `about` is what the page itself says of the element, such as the kind of picture it shows. */
  | { type: "picked"; target: TargetDescription; pageUrl: string; about?: string | undefined }
  | { type: "pick-cancelled" }
  /** Escape was pressed in the page and the page did not use it. */
  | { type: "escape" }
  /** The answer to `capture`. `pngBase64` is null, with a reason, when the element could not be drawn. */
  | { type: "captured"; requestId: string; pngBase64: string | null; reason: string | null }
  | { type: "error"; message: string };

/** What the framing page asks of the framed page. */
export type CaptureParentMessage =
  | { type: "hello" }
  | { type: "pick-start" }
  | { type: "pick-stop" }
  | { type: "clear-pick" }
  /** Capture the picked element, or the one `selector` names. */
  | { type: "capture"; requestId: string; selector: string | null };

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

function isSlot(value: unknown): value is SlotState {
  if (!isFields(value)) return false;
  const { descriptions } = value;
  return isText(value.slot) && isTexts(value.variants) && isText(value.defaultVariant) && isText(value.activeVariant)
    && (descriptions === undefined || (isFields(descriptions) && Object.values(descriptions).every(isText)));
}

const isSlots = (value: unknown): value is SlotState[] => Array.isArray(value) && value.every(isSlot);

function isTarget(value: unknown): value is TargetDescription {
  if (!isFields(value) || !isFields(value.boundingBox)) return false;
  const { boundingBox: box, sourceLocation: source } = value;
  return isText(value.selector) && isText(value.textExcerpt)
    && [box.x, box.y, box.width, box.height].every(isNumber)
    && (source === null || (isFields(source) && isText(source.path) && isNumber(source.line) && isNumber(source.column)));
}

/** The message's own fields when it is a bridge message for `nonce`; `null` for anything else a window receives. */
function body(data: unknown, nonce: string): Fields | null {
  return isFields(data) && data.dp === BRIDGE_VERSION && data.nonce === nonce && isText(data.type) ? data : null;
}

/** Wraps a message for sending: `{ dp: 1, nonce, ...message }`. */
export function envelope(nonce: string, message: CaptureChildMessage | CaptureParentMessage): Fields {
  return { dp: BRIDGE_VERSION, nonce, ...message };
}

/** Reads what a framed page posted. `null` unless it carries the nonce and has the shape of a child message. */
export function parseChildMessage(data: unknown, nonce: string): CaptureChildMessage | null {
  const fields = body(data, nonce);
  if (!fields) return null;
  switch (fields.type) {
    case "ready":
      return isSlots(fields.slots) && isNumber(fields.documentHeight) && isText(fields.title)
        ? { type: "ready", slots: fields.slots, documentHeight: fields.documentHeight, title: fields.title } : null;
    case "resized":
      return isNumber(fields.documentHeight) ? { type: "resized", documentHeight: fields.documentHeight } : null;
    case "slots":
      return isSlots(fields.slots) ? { type: "slots", slots: fields.slots } : null;
    case "hover":
      return fields.target === null || isTarget(fields.target) ? { type: "hover", target: fields.target } : null;
    case "picked":
      return isTarget(fields.target) && isText(fields.pageUrl) && (fields.about === undefined || isText(fields.about))
        ? { type: "picked", target: fields.target, pageUrl: fields.pageUrl, ...(fields.about === undefined ? {} : { about: fields.about }) } : null;
    case "pick-cancelled":
      return { type: "pick-cancelled" };
    case "escape":
      return { type: "escape" };
    case "captured":
      return isText(fields.requestId) && isTextOrNull(fields.pngBase64) && isTextOrNull(fields.reason)
        ? { type: "captured", requestId: fields.requestId, pngBase64: fields.pngBase64, reason: fields.reason } : null;
    case "error":
      return isText(fields.message) ? { type: "error", message: fields.message } : null;
    default:
      return null;
  }
}

/** Reads what a framing page posted. `null` unless it carries the nonce and has the shape of a parent message. */
export function parseParentMessage(data: unknown, nonce: string): CaptureParentMessage | null {
  const fields = body(data, nonce);
  if (!fields) return null;
  switch (fields.type) {
    case "hello":
    case "pick-start":
    case "pick-stop":
    case "clear-pick":
      return { type: fields.type };
    case "capture":
      return isText(fields.requestId) && isTextOrNull(fields.selector)
        ? { type: "capture", requestId: fields.requestId, selector: fields.selector } : null;
    default:
      return null;
  }
}
