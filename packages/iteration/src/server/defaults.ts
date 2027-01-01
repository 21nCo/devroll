import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { agentChoiceSchema, ITERATION_SCHEMA_VERSION, recipientSchema, type IterationDefaults } from "../protocol.js";
import { KeyedQueue, readJsonFile, replaceFile } from "./files.js";

export interface DefaultsStore {
  read(): Promise<IterationDefaults>;
  /** Writes the fields given and keeps the rest of the file, also what this version does not know. */
  merge(changes: Partial<IterationDefaults>): Promise<{ readonly before: IterationDefaults; readonly after: IterationDefaults }>;
}

/** The project's defaults, in `<dataDirectory>/defaults.json`. */
export function createDefaultsStore(dataDirectory: string): DefaultsStore {
  const file = join(dataDirectory, "defaults.json");
  const queue = new KeyedQueue();

  async function readRaw(): Promise<Record<string, unknown>> {
    const json = await readJsonFile(file).catch(() => undefined);
    return typeof json === "object" && json !== null && !Array.isArray(json) ? json as Record<string, unknown> : {};
  }

  /** Each field by itself: one that cannot be read does not take the other with it. */
  function parse(raw: Record<string, unknown>): IterationDefaults {
    const recipient = recipientSchema.safeParse(raw.recipient).data;
    return { agent: agentChoiceSchema.safeParse(raw.agent).data ?? null, ...(recipient ? { recipient } : {}) };
  }

  return {
    read: async () => parse(await readRaw()),
    merge: (changes) => queue.run(file, async () => {
      const raw = await readRaw();
      const next = {
        ...raw,
        schemaVersion: ITERATION_SCHEMA_VERSION,
        agent: changes.agent === undefined ? parse(raw).agent : changes.agent,
        ...(changes.recipient === undefined ? {} : { recipient: changes.recipient }),
      };
      await mkdir(dataDirectory, { recursive: true });
      await replaceFile(file, `${JSON.stringify(next, null, 2)}\n`);
      return { before: parse(raw), after: parse(next) };
    }),
  };
}
