import type { EditorId, HostInfo } from "diffpanel";
import { ApiError } from "../lib/api";
import type { HostClient, RepositoryFolder } from "./api";
import { AppearanceSetting } from "./appearance.svelte";
import { AutoArchiveSetting } from "./auto-archive.svelte";

/** Collapses repeated slashes and dot segments the way the daemon stores an absolute folder. */
function normalizedFolder(folder: string) {
  const parts: string[] = [];
  for (const part of folder.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

type HostUpdate = () => Promise<{ host: HostInfo; editor?: EditorId | null; warning?: string }>;

export class HostSession {
  host = $state<HostInfo | null>(null);
  preferredEditor = $state<EditorId | null>(null);
  repositories = $state<RepositoryFolder[] | null>(null);
  editorBusy = $state(false);
  folderLoading = $state(false);
  folderError = $state<string | null>(null);
  /** True from the moment a folder save starts until it is resolved, including a reconciliation after a lost reply. */
  folderSaving = $state(false);
  readonly appearance: AppearanceSetting;
  readonly autoArchive: AutoArchiveSetting;

  #editorActionError = $state<string | null>(null);
  #editorReadError = $state<string | null>(null);
  #editorActionBusy = $state(false);
  #preferenceKnown = false;
  #preferenceVersion = 0;
  #pendingEditorAction: (() => void) | null = null;
  #refreshEditors = false;
  #refreshRepositories = false;
  #loadingRepositories = false;
  // A list read that started before a save can finish after it. Only the newest folder state may show.
  #folderVersion = 0;

  /** `onFolderChanged` runs once the daemon may have committed a new checkout, so open reviews check their basis again. */
  constructor(private readonly client: HostClient, private readonly onFolderChanged: () => void = () => undefined) {
    this.appearance = new AppearanceSetting(client);
    this.autoArchive = new AutoArchiveSetting(client);
  }

  get canSetFolder() {
    return this.client.setFolder !== undefined;
  }

  get editorError() {
    // A background refresh must not erase the result of a Settings action.
    return this.#editorActionError ?? this.#editorReadError;
  }

  get editorControlsBusy() {
    return this.#editorActionBusy || (this.editorBusy && !this.host);
  }

  refreshHost() {
    if (this.editorBusy) {
      this.#refreshEditors = true;
      return;
    }
    return this.updateHost(() => this.readEditors(this.client.getHost()));
  }

  rescan() {
    // Read the preference after the scan so it includes saves made while scanning.
    return this.startEditorAction(async () => this.readEditors(await this.client.rescan()));
  }

  setEditor(editor: EditorId) {
    return this.startEditorAction(async () => {
      const host = this.host;
      if (!host?.editors.some((entry) => entry.id === editor)) throw new Error("The selected editor is no longer detected.");
      this.#preferenceVersion += 1;
      return { host, editor: (await this.client.setEditor(editor)).editor ?? null };
    });
  }

  private async readEditors(scan: HostInfo | Promise<HostInfo>) {
    const version = ++this.#preferenceVersion;
    let scanFailed = false;
    let readEditor: EditorId | null | undefined;
    const settings = this.client.getSettings().then(
      ({ editor }) => {
        readEditor = editor ?? null;
        if (scanFailed) this.applyPreference(readEditor, version);
        return { editor: readEditor };
      },
      (error: unknown) => ({
        warning: `Could not read the saved editor preference. ${message(error)}`,
      }),
    );
    try {
      const [host, preference] = await Promise.all([scan, settings]);
      return { host, ...preference };
    } catch (error) {
      scanFailed = true;
      if (readEditor !== undefined) this.applyPreference(readEditor, version);
      throw error;
    }
  }

  private applyPreference(editor: EditorId | null, version: number) {
    if (version !== this.#preferenceVersion) return;
    this.preferredEditor = editor;
    this.#preferenceKnown = true;
    if (this.host) this.host = this.resolveHost(this.host);
  }

  private resolveHost(host: HostInfo): HostInfo {
    // Before the first preference read succeeds, honor the scan's daemon-resolved default when it is in that scan.
    const effective = this.#preferenceKnown ? this.preferredEditor : host.currentEditor;
    const chosen = host.editors.find((entry) => entry.id === effective);
    return { ...host, currentEditor: (chosen ?? host.editors[0])?.id ?? null };
  }

  private startEditorAction(load: HostUpdate) {
    if (this.editorControlsBusy) return;
    this.#editorActionBusy = true;
    this.#editorActionError = null;
    if (!this.editorBusy) return this.updateHost(load, true);
    // Focusing the window can start this refresh just before the Settings click arrives.
    return new Promise<void>((resolve) => {
      this.#pendingEditorAction = () => { void this.updateHost(load, true).then(resolve); };
    });
  }

  private async updateHost(load: HostUpdate, fromSettings = false) {
    this.editorBusy = true;
    try {
      const { host, editor, warning } = await load();
      // The daemon can rescan between requests. Use one editor list for both the picker and Open in.
      if (editor !== undefined) {
        this.preferredEditor = editor;
        this.#preferenceKnown = true;
      }
      this.host = this.resolveHost(host);
      this.#editorReadError = warning ?? null;
    } catch (error) {
      const failure = `Could not update editors. ${message(error)}`;
      if (fromSettings) this.#editorActionError = failure;
      else this.#editorReadError = failure;
    } finally {
      this.editorBusy = false;
      if (fromSettings) this.#editorActionBusy = false;
      const pending = this.#pendingEditorAction;
      if (pending) {
        this.#pendingEditorAction = null;
        pending();
      } else if (this.#refreshEditors) {
        this.#refreshEditors = false;
        void this.refreshHost();
      }
    }
  }

  async refreshFolders() {
    if (this.#loadingRepositories) {
      this.#refreshRepositories = true;
      return;
    }
    this.#loadingRepositories = true;
    this.folderLoading = true;
    const version = this.#folderVersion;
    try {
      const { repositories } = await this.client.getRepositories();
      if (version === this.#folderVersion) {
        this.repositories = repositories;
        this.folderError = null;
      }
    } catch (error) {
      // Keep the last known checkouts. Without a mapping, Open in offers the copy action.
      if (version === this.#folderVersion) this.folderError = message(error);
    } finally {
      this.#loadingRepositories = false;
      this.folderLoading = false;
      if (this.#refreshRepositories) {
        this.#refreshRepositories = false;
        void this.refreshFolders();
      }
    }
  }

  /**
   * Saves the checkout for a repository. Returns true once the daemon has it, and throws when it refused the folder
   * or when the answer was lost and the saved checkout could not be confirmed. Reviews check their basis again
   * whenever the daemon may have committed, so a lost answer never leaves decisions on the old checkout.
   */
  async setFolder(repository: string, folder: string): Promise<boolean> {
    const save = this.client.setFolder?.bind(this.client);
    if (!save) throw new Error("This host cannot change repository folders.");
    if (this.folderSaving) return false;
    folder = folder.trim();
    this.folderSaving = true;
    this.#folderVersion += 1;
    try {
      let saved: RepositoryFolder[];
      let warning: string | undefined;
      try {
        ({ repositories: saved, warning } = await save(repository, folder));
      } catch (error) {
        // An answer from the daemon that refuses the folder changed nothing. Anything else may have been committed.
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) throw error;
        this.onFolderChanged();
        saved = await this.confirmFolder(repository, folder, error);
        this.#folderVersion += 1;
        this.repositories = saved;
        this.folderError = null;
        return true;
      }
      this.#folderVersion += 1;
      this.repositories = warning === undefined ? saved : this.keepFound(saved);
      this.folderError = warning ?? null;
      this.onFolderChanged();
      return true;
    } finally {
      this.folderSaving = false;
    }
  }

  /** A save can succeed while discovery does not. Checkouts found earlier then stay in the list. */
  private keepFound(saved: RepositoryFolder[]) {
    const entries = new Map(saved.map((entry) => [entry.repository.toLowerCase(), entry]));
    for (const entry of this.repositories ?? []) {
      const key = entry.repository.toLowerCase();
      if (entry.source === "found" && !entries.get(key)?.folder) entries.set(key, entry);
    }
    return [...entries.values()].sort((a, b) => a.repository.localeCompare(b.repository));
  }

  private async confirmFolder(repository: string, folder: string, failure: unknown) {
    const unconfirmed = new Error(`The reply was lost, so the saved folder could not be confirmed. ${message(failure)}`);
    let current: RepositoryFolder[];
    try {
      current = (await this.client.getRepositories()).repositories;
    } catch {
      throw unconfirmed;
    }
    this.#folderVersion += 1;
    this.repositories = current;
    // The daemon rejects relative folders and dot-dot segments, so such an input can't have been the one it stored.
    if (!folder.startsWith("/") || folder.split("/").includes("..")) throw new Error("The folder was not saved. Try again.");
    const entry = current.find((candidate) => candidate.repository.toLowerCase() === repository.toLowerCase());
    if (entry?.source !== "set" || entry.folder === null || normalizedFolder(entry.folder) !== normalizedFolder(folder)) {
      throw new Error("The folder was not saved. Try again.");
    }
    return current;
  }
}
