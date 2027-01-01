import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { decodeUtf8, mediaType, readBody } from "@devroll/local-daemon";
import type { z } from "zod";
import { postMessageRequestSchema, type PostMessageRequest } from "../protocol.js";
import { iterationError } from "./errors.js";

const MIB = 1024 * 1024;

/** Largest JSON request body. */
export const MAX_JSON_BODY_BYTES = MIB;
/** Largest screenshot, as the attachment schema has it. */
export const MAX_SCREENSHOT_BYTES = 10 * MIB;
export const MAX_SCREENSHOTS = 8;
/** Largest `postMessage` body: a few screenshots at their cap plus the message and the multipart framing. */
export const MAX_MESSAGE_BODY_BYTES = 40 * MIB;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Validates a value against a protocol schema, answering `invalid_request` with the first problem. */
export function parseWith<Schema extends z.ZodType>(schema: Schema, value: unknown, label: string): z.infer<Schema> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  const where = issue && issue.path.length > 0 ? ` at ${issue.path.map(String).join(".")}` : "";
  throw iterationError("invalid_request", `Invalid ${label}${where}: ${issue?.message ?? "it does not match the protocol"}`);
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw iterationError("invalid_request", `The ${label} is not valid JSON`);
  }
}

/** Reads and validates an `application/json` request body. */
export async function readJson<Schema extends z.ZodType>(request: IncomingMessage, schema: Schema, label: string): Promise<z.infer<Schema>> {
  if (mediaType(request) !== "application/json") throw iterationError("invalid_request", "The request body must be application/json");
  const body = await readBody(request, MAX_JSON_BODY_BYTES);
  return parseWith(schema, parseJson(decodeUtf8(body, label), label), label);
}

export interface Screenshot {
  readonly data: Buffer;
  readonly sha256: string;
}

export interface MessageForm {
  readonly message: PostMessageRequest;
  readonly screenshots: Screenshot[];
}

/** Reads the multipart `postMessage` body: one `message` part of JSON and up to eight `screenshot` PNG parts. */
export async function readMessageForm(request: IncomingMessage): Promise<MessageForm> {
  if (mediaType(request) !== "multipart/form-data") throw iterationError("invalid_request", "The request body must be multipart/form-data");
  const body = await readBody(request, MAX_MESSAGE_BODY_BYTES);
  let form: FormData;
  try {
    // A view of the same bytes; Node never backs a Buffer with a SharedArrayBuffer.
    const bytes = new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength);
    form = await new Response(bytes, { headers: { "content-type": request.headers["content-type"] ?? "" } }).formData();
  } catch {
    throw iterationError("invalid_request", "The multipart body is malformed");
  }
  for (const name of new Set(form.keys())) {
    if (name !== "message" && name !== "screenshot") throw iterationError("invalid_request", `Unknown multipart part ${JSON.stringify(name.slice(0, 64))}`);
  }

  const parts = form.getAll("message");
  const [part] = parts;
  if (part === undefined || parts.length !== 1) throw iterationError("invalid_request", "Exactly one message part is required");
  const text = typeof part === "string" ? part : decodeUtf8(new Uint8Array(await part.arrayBuffer()), "message");
  const message = parseWith(postMessageRequestSchema, parseJson(text, "message"), "message");

  const files = form.getAll("screenshot");
  if (files.length > MAX_SCREENSHOTS) throw iterationError("invalid_request", `At most ${MAX_SCREENSHOTS} screenshots can be attached`);
  const screenshots: Screenshot[] = [];
  for (const file of files) {
    if (typeof file === "string") throw iterationError("invalid_request", "A screenshot part must be a file");
    if (file.size === 0 || file.size > MAX_SCREENSHOT_BYTES) {
      throw iterationError("invalid_request", `A screenshot must be between 1 and ${MAX_SCREENSHOT_BYTES} bytes`);
    }
    const data = Buffer.from(await file.arrayBuffer());
    if (!data.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE)) throw iterationError("invalid_request", "A screenshot must be a PNG image");
    screenshots.push({ data, sha256: createHash("sha256").update(data).digest("hex") });
  }
  return { message, screenshots };
}
