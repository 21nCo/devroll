import type { EditorId, HostInfo } from "diffpanel";
import type { HostClient, RepositoryFolder } from "./api";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export class HostSession {
  host = $state<HostInfo | null>(null);
  preferredEditor = $state<EditorId | null>(null);
  repositories = $state<RepositoryFolder[] | null>(null);
  editorBusy = $state(false);

  #editorActionError = $state<string | null>(null);
  #editorReadError = $state<string | null>(null);
  #refreshEditors = false;
  #refreshRepositories = false;
  #loadingRepositories = false;

  constructor(private readonly client: HostClient) {}

  get editorError() {
    // A background refresh must not erase the result of a Settings action.
    return this.#editorActionError ?? this.#editorReadError;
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
    return this.updateHost(async () => this.readEditors(await this.client.rescan()), true);
  }

  setEditor(editor: EditorId) {
    const host = this.host;
    if (host) return this.updateHost(async () => ({ host, editor: (await this.client.setEditor(editor)).editor }), true);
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

  private async updateHost(
    load: () => Promise<{ host: HostInfo; editor: EditorId | null; warning?: string }>,
    fromSettings = false,
  ) {
    if (this.editorBusy) return;
    this.editorBusy = true;
    if (fromSettings) this.#editorActionError = null;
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
      if (this.#refreshEditors) {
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
