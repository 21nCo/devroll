import { constants } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { viewSettingsSchema, type ViewSettings } from "../contract.js";
import { dataDirectoryPath } from "./daemon-info.js";
import { writeFileAtomic } from "./paths.js";

const viewFilePath = (projectRoot: string) => join(dataDirectoryPath(projectRoot), "view.json");

/** The stored view settings; none when the file is missing, damaged or a link. */
export async function readView(projectRoot: string): Promise<ViewSettings> {
  try {
    return viewSettingsSchema.parse(JSON.parse(await readFile(viewFilePath(projectRoot), { encoding: "utf8", flag: constants.O_RDONLY | constants.O_NOFOLLOW })));
  } catch {
    return {};
  }
}

/** Stores the settings a change names and keeps the others. The rename replaces a link instead of following it. */
export async function changeView(projectRoot: string, change: ViewSettings): Promise<ViewSettings> {
  const next = { ...(await readView(projectRoot)), ...change };
  await writeFileAtomic(viewFilePath(projectRoot), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}
