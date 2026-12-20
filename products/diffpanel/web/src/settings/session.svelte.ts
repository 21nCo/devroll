import type { EditorId, HostInfo } from "diffpanel";
import type { HostClient, RepositoryFolder } from "./api";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

type HostUpdate = () => Promise<{ host: HostInfo; editor: EditorId | null; warning?: string }>;

export class HostSession {
  host = $state<HostInfo | null>(null);
  preferredEditor = $state<EditorId | null>(null);
  repositories = $state<RepositoryFolder[] | null>(null);
  editorBusy = $state(false);

  #editorActionError = $state<string | null>(null);
  #editorReadError = $state<string | null>(null);
  #editorActionBusy = $state(false);
  #pendingEditorAction: (() => void) | null = null;
  #refreshEditors = false;
  #refreshRepositories = false;
  #loadingRepositories = false;

  constructor(private readonly client: HostClient) {}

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
      return { host, editor: (await this.client.setEditor(editor)).editor };
    });
  }

  private async readEditors(scan: HostInfo | Promise<HostInfo>) {
    const settings = this.client.getSettings().then(
      ({ editor }) => ({ editor }),
      (error: unknown) => ({
        editor: this.preferredEditor,
        warning: `Could not read the saved editor preference. ${message(error)}`,
      }),
    );
    const [host, preference] = await Promise.all([scan, settings]);
    return { host, ...preference };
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
      const saved = host.editors.find((entry) => entry.id === editor);
      this.preferredEditor = editor;
      this.host = { ...host, currentEditor: (saved ?? host.editors[0])?.id ?? null };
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
    try {
      this.repositories = (await this.client.getRepositories()).repositories;
    } catch {
      // Keep the last known checkouts. Without a mapping, Open in offers the copy action.
    } finally {
      this.#loadingRepositories = false;
      if (this.#refreshRepositories) {
        this.#refreshRepositories = false;
        void this.refreshFolders();
      }
    }
  }
}
