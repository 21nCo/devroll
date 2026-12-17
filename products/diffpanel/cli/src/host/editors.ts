import { constants } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { HOST_INFO_KIND, type DetectedEditor, type EditorId, type HostInfo } from "diffpanel";

interface EditorSpec {
  id: EditorId;
  name: string;
  command: string;
  bundles: string[];
}

// The closed set, in the order the host reports it.
const editors: readonly EditorSpec[] = [
  { id: "vscode", name: "VS Code", command: "code", bundles: ["Visual Studio Code.app"] },
  { id: "cursor", name: "Cursor", command: "cursor", bundles: ["Cursor.app"] },
  { id: "windsurf", name: "Windsurf", command: "windsurf", bundles: ["Windsurf.app"] },
  { id: "zed", name: "Zed", command: "zed", bundles: ["Zed.app"] },
  { id: "sublime", name: "Sublime Text", command: "subl", bundles: ["Sublime Text.app"] },
  { id: "idea", name: "IntelliJ IDEA", command: "idea", bundles: ["IntelliJ IDEA.app", "IntelliJ IDEA CE.app", "IntelliJ IDEA Ultimate.app"] },
];

export interface ScanOptions {
  path?: string;
  platform?: NodeJS.Platform;
  applicationsDirectories?: string[];
  now?: () => Date;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Some editors ship another editor's command name (Cursor bundles a `code` launcher).
async function belongsToOtherEditor(candidate: string, own: EditorSpec): Promise<boolean> {
  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch {
    return false;
  }
  const segments = resolved.split("/");
  return editors.some((other) => other.id !== own.id && other.bundles.some((bundle) => segments.includes(bundle)));
}

async function findCommand(spec: EditorSpec, directories: string[]): Promise<string | null> {
  for (const directory of directories) {
    const candidate = join(directory, spec.command);
    if (await isExecutable(candidate) && !await belongsToOtherEditor(candidate, spec)) return candidate;
  }
  return null;
}

// An interrupted install can leave an empty bundle folder.
async function isBundle(path: string): Promise<boolean> {
  try {
    return (await readdir(join(path, "Contents", "MacOS"))).length > 0;
  } catch {
    return false;
  }
}

export async function scanEditors(options: ScanOptions = {}): Promise<HostInfo> {
  const { platform = process.platform, now = () => new Date() } = options;
  const directories = (options.path ?? process.env.PATH ?? "").split(delimiter).filter((entry) => entry.startsWith("/"));
  const applications = platform === "darwin"
    ? options.applicationsDirectories ?? ["/Applications", join(homedir(), "Applications")]
    : [];
  const found: DetectedEditor[] = [];
  for (const spec of editors) {
    const { id, name, command } = spec;
    const onPath = await findCommand(spec, directories);
    if (onPath) {
      found.push({ id, name, command, found: { via: "path", path: onPath } });
      continue;
    }
    bundles: for (const directory of applications) {
      for (const bundle of spec.bundles) {
        const candidate = join(directory, bundle);
        if (await isBundle(candidate)) {
          found.push({ id, name, command, found: { via: "app", path: candidate } });
          break bundles;
        }
      }
    }
  }
  return { kind: HOST_INFO_KIND, currentEditor: found[0]?.id ?? null, scannedAt: now().toISOString(), editors: found };
}

/** Holds the last scan. The host scans on start and on rescan only. */
export class HostScanner {
  #info: Promise<HostInfo>;

  constructor(private readonly options: ScanOptions = {}) {
    this.#info = scanEditors(options);
    this.#info.catch(() => undefined);
  }

  get(): Promise<HostInfo> {
    return this.#info;
  }

  rescan(): Promise<HostInfo> {
    this.#info = scanEditors(this.options);
    this.#info.catch(() => undefined);
    return this.#info;
  }
}
