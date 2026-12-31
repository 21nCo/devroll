import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { editorIds, type EditorId, type HostInfo } from "diffpanel";
import { invalidRequest } from "@devroll/local-daemon";
import { AUTO_ARCHIVE_DAYS, type AutoArchiveDays } from "@diffpanel/storage/reviews";

export const SETTINGS_KIND = "diffpanel.settings/1";

/** The web app's colour scheme. `system` follows the computer's light or dark setting. */
export const APPEARANCES = ["system", "light", "dark"] as const;
export type Appearance = (typeof APPEARANCES)[number];

export function isAppearance(value: unknown): value is Appearance {
  return (APPEARANCES as readonly unknown[]).includes(value);
}

export interface HostSettings {
  kind: typeof SETTINGS_KIND;
  /** The owner's default editor, saved by id. */
  editor: EditorId | null;
  /** Extra parent folders the host scans one level deep for repositories. */
  roots: string[];
  /** Folders the owner chose with Change, keyed by lower-case `owner/name`. They win over found ones. */
  folders: Record<string, string>;
  /** Repositories the host has found or been given a folder for, so a missing one shows as "Not found". */
  known: string[];
  /** Archive finished reviews and reports after this many days; null is Never. */
  autoArchiveDays: AutoArchiveDays | null;
  appearance: Appearance;
  /** What the review app keeps in the browser under its own names, because its address changes at each start. */
  page?: Record<string, string>;
}

const pageEntry = ([name, value]: [string, unknown]) =>
  /^diffpanel:(screenshot-compare-mode$|roadmap-open:)/.test(name) && name.length <= 9_000 && typeof value === "string" && value.length <= 100;
const MAX_PAGE_ENTRIES = 200;

export const DEFAULT_AUTO_ARCHIVE_DAYS: AutoArchiveDays = 30;

/** One of Never (null), 14, 30 or 90 days. */
export function isAutoArchiveDays(value: unknown): value is AutoArchiveDays | null {
  return value === null || (AUTO_ARCHIVE_DAYS as readonly unknown[]).includes(value);
}

export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsError";
  }
}

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function emptySettings(): HostSettings {
  return {
    kind: SETTINGS_KIND, editor: null, roots: [], folders: {}, known: [],
    autoArchiveDays: DEFAULT_AUTO_ARCHIVE_DAYS, appearance: "system",
  };
}

export function isRepositoryName(value: unknown): value is string {
  return typeof value === "string" && repositoryPattern.test(value) && !value.split("/").some((part) => part === "." || part === "..");
}

export function absoluteFolder(value: unknown, what: string): string {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) {
    throw new SettingsError(`Expected an absolute folder path for ${what}`);
  }
  // Collapsing `..` would change the folder when an earlier segment is a symlink.
  if (value.split(/[\\/]/).includes("..")) throw new SettingsError(`Expected a folder path without ".." for ${what}`);
  return normalize(value).replace(/(.)\/+$/, "$1");
}

/** Reads what is usable from a stored value. Unknown or malformed entries are dropped. */
function sanitize(value: unknown): HostSettings {
  const settings = emptySettings();
  if (typeof value !== "object" || value === null) return settings;
  const stored = value as Record<string, unknown>;
  if (typeof stored.editor === "string" && (editorIds as readonly string[]).includes(stored.editor)) {
    settings.editor = stored.editor as EditorId;
  }
  // A missing or unknown value keeps the default; only an explicit null means Never.
  if (isAutoArchiveDays(stored.autoArchiveDays)) settings.autoArchiveDays = stored.autoArchiveDays;
  if (isAppearance(stored.appearance)) settings.appearance = stored.appearance;
  if (typeof stored.page === "object" && stored.page !== null) {
    settings.page = Object.fromEntries(Object.entries(stored.page).filter(pageEntry)) as Record<string, string>;
  }
  if (Array.isArray(stored.roots)) {
    for (const root of stored.roots) {
      try {
        const folder = absoluteFolder(root, "root");
        if (!settings.roots.includes(folder)) settings.roots.push(folder);
      } catch { /* drop */ }
    }
  }
  if (Array.isArray(stored.known)) {
    for (const name of stored.known) {
      if (isRepositoryName(name) && !settings.known.some((other) => other.toLowerCase() === name.toLowerCase())) {
        settings.known.push(name);
      }
    }
  }
  if (typeof stored.folders === "object" && stored.folders !== null) {
    for (const [name, folder] of Object.entries(stored.folders)) {
      if (!isRepositoryName(name)) continue;
      try {
        settings.folders[name.toLowerCase()] = absoluteFolder(folder, name);
      } catch { /* drop */ }
    }
  }
  return settings;
}

/** The saved editor when it is still detected, otherwise the first detected editor. */
export function resolveEditor(settings: HostSettings, host: Pick<HostInfo, "editors">): EditorId | null {
  const saved = settings.editor;
  if (saved && host.editors.some((editor) => editor.id === saved)) return saved;
  return host.editors[0]?.id ?? null;
}

export interface SettingsPatch {
  editor?: EditorId | null;
  roots?: string[];
  autoArchiveDays?: AutoArchiveDays | null;
  appearance?: Appearance;
}

/** `settings.json` in the Diffpanel data directory. Reads the file on every call, so a restart changes nothing. */
export class SettingsStore {
  readonly path: string;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(home: string) {
    this.path = join(home, "settings.json");
  }

  async read(): Promise<HostSettings> {
    let contents: string;
    try {
      contents = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptySettings();
      throw error;
    }
    try {
      return sanitize(JSON.parse(contents));
    } catch (error) {
      if (error instanceof SyntaxError) return emptySettings();
      throw error;
    }
  }

  /** Applies an update to the current settings. Updates run one at a time. */
  update(change: (settings: HostSettings) => void): Promise<HostSettings> {
    const run = this.#queue.then(async () => {
      const settings = await this.read();
      await this.#keepDamagedFile();
      change(settings);
      await this.#write(settings);
      return settings;
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  patch(patch: SettingsPatch): Promise<HostSettings> {
    const editor = patch.editor;
    if (editor !== undefined && editor !== null && !(editorIds as readonly string[]).includes(editor)) {
      throw new SettingsError("Unknown editor");
    }
    const days = patch.autoArchiveDays;
    if (days !== undefined && !isAutoArchiveDays(days)) throw new SettingsError("Auto-archive must be 14, 30 or 90 days, or never");
    const appearance = patch.appearance;
    if (appearance !== undefined && !isAppearance(appearance)) throw new SettingsError("Appearance must be system, light or dark");
    const roots = patch.roots?.map((root) => absoluteFolder(root, "root"));
    return this.update((settings) => {
      if (editor !== undefined) settings.editor = editor;
      if (roots) settings.roots = [...new Set(roots)];
      if (days !== undefined) settings.autoArchiveDays = days;
      if (appearance !== undefined) settings.appearance = appearance;
    });
  }

  /** Keeps one thing the review app remembers, and forgets the ones that changed longest ago. */
  keepPage(name: string, value: string): Promise<HostSettings> {
    if (!pageEntry([name, value])) throw invalidRequest("Unknown page setting");
    return this.update((settings) => {
      const others = Object.entries(settings.page ?? {}).filter(([other]) => other !== name);
      settings.page = Object.fromEntries([...others, [name, value]].slice(-MAX_PAGE_ENTRIES));
    });
  }

  setFolder(repository: string, folder: string | null): Promise<HostSettings> {
    if (!isRepositoryName(repository)) throw new SettingsError("Expected a repository as owner/name");
    const resolved = folder === null ? null : absoluteFolder(folder, "folder");
    const key = repository.toLowerCase();
    return this.update((settings) => {
      if (resolved === null) {
        if (settings.folders[key] === undefined) return;
        delete settings.folders[key];
      } else settings.folders[key] = resolved;
      if (!settings.known.some((other) => other.toLowerCase() === key)) settings.known.push(repository);
    });
  }

  /** Remembers repositories the host found, so one that later goes missing shows as "Not found". */
  async remember(repositories: string[]): Promise<void> {
    const current = await this.read();
    const missing = repositories.filter((name) => !current.known.some((other) => other.toLowerCase() === name.toLowerCase()));
    if (missing.length === 0) return;
    await this.update((settings) => {
      for (const name of missing) {
        if (!settings.known.some((other) => other.toLowerCase() === name.toLowerCase())) settings.known.push(name);
      }
    });
  }

  /** A file that does not parse is moved aside, so a write never destroys what the owner typed. */
  async #keepDamagedFile(): Promise<void> {
    try {
      JSON.parse(await readFile(this.path, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) await rename(this.path, `${this.path}.damaged-${Date.now()}`);
      else if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async #write(settings: HostSettings): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, this.path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
}
