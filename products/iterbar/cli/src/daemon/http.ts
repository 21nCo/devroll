import type { IncomingMessage } from "node:http";
import { DaemonHttpError, decodeUtf8, invalidRequest, mediaType, notFound, payloadTooLarge, readBody } from "@devroll/local-daemon";
import { isIterbarContractError, parseMessageJson } from "@iterbar/core";
import { isIterbarStoreError } from "../store/index.js";

/**
 * Largest JSON request body (origins, replies, status changes and slot reports), in bytes. A slot report the schema
 * accepts stays under it: 256 slots of 64 variants with 160-character descriptions, each character escaped to six
 * bytes at worst (`\u0001`), plus names, come to about 18 MiB.
 */
export const MAX_JSON_BODY_BYTES = 32 * 1024 * 1024;

/**
 * The HTTP error for a failure while handling an authorized request, or `null` for an unexpected failure.
 * Contract and store errors keep their codes; an unsafe path id is a resource that does not exist.
 */
export function toHttpError(error: unknown): DaemonHttpError | null {
  if (error instanceof DaemonHttpError) return error;
  if (isIterbarContractError(error)) {
    switch (error.code) {
      case "unsupported_schema_version":
        return new DaemonHttpError(400, "unsupported_schema_version", error.message);
      case "invalid_message":
        return invalidRequest(error.message);
      case "invalid_path_segment":
        return notFound();
      default:
        return null;
    }
  }
  if (isIterbarStoreError(error)) {
    switch (error.code) {
      case "not_found":
        return new DaemonHttpError(404, "not_found", error.message);
      case "invalid_request":
        return invalidRequest(error.message);
      case "payload_too_large":
        return payloadTooLarge(error.message);
      case "batch_changed":
        return new DaemonHttpError(409, "batch_changed", error.message);
      case "status_changed":
        return new DaemonHttpError(409, "status_changed", error.message);
      case "store_locked":
      case "lock_lost":
        return new DaemonHttpError(503, "store_locked", error.message);
      case "store_closed":
        return new DaemonHttpError(503, "internal", "The daemon is shutting down");
      default:
        return null;
    }
  }
  return null;
}

type ProtocolSchema = Parameters<typeof parseMessageJson>[0];

/** Reads and validates an `application/json` request body against a versioned protocol schema. */
export async function readJson<S extends ProtocolSchema>(
  request: IncomingMessage,
  schema: S,
  label: string,
): Promise<ReturnType<typeof parseMessageJson<S>>> {
  if (mediaType(request) !== "application/json") {
    throw invalidRequest("The request body must be application/json", 415);
  }
  const body = await readBody(request, MAX_JSON_BODY_BYTES);
  return parseMessageJson(schema, decodeUtf8(body, label), label);
}
