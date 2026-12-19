import type { EditorId, HostInfo } from "diffpanel";
import type { HostClient, RepositoryFolder } from "./api";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export class HostSession {
  host = $state<HostInfo | null>(null);
  preferredEditor = $state<EditorId | null>(null);
  repositories = $state<RepositoryFolder[] | null>(null);
  editorError = $state<string | null>(null);
  folderError = $state<string | null>(null);
  editorBusy = $state(false);
  folderBusy = $state(false);

  #refreshEditors = false;
  #refreshRepositories = false;

  constructor(private readonly client: HostClient) {}

  refreshHost() {
    if (this.editorBusy) {
      this.#refreshEditors = true;
      return;
    }
    return this.updateHost(() => this.readEditors(this.client.getHost()));
  }

  rescan() {
    return this.updateHost(() => this.readEditors(this.client.rescan()));
  }

  setEditor(editor: EditorId) {
    const host = this.host;
    if (host) return this.updateHost(async () => ({ host, editor: (await this.client.setEditor(editor)).editor }));
  }

  private async readEditors(scan: Promise<HostInfo>) {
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

  private async updateHost(load: () => Promise<{ host: HostInfo; editor: EditorId | null; warning?: string }>) {
    if (this.editorBusy) return;
    this.editorBusy = true;
    this.editorError = null;
    try {
      const { host, editor, warning } = await load();
      // The daemon can rescan between requests. Use one editor list for both the picker and Open in.
      const saved = host.editors.find((entry) => entry.id === editor);
      this.preferredEditor = editor;
      this.host = { ...host, currentEditor: (saved ?? host.editors[0])?.id ?? null };
      this.editorError = warning ?? null;
    } catch (error) {
      this.editorError = `Could not update editors. ${message(error)}`;
    } finally {
      this.editorBusy = false;
      if (this.#refreshEditors) {
        this.#refreshEditors = false;
        void this.refreshHost();
      }
    }
  }

  async refreshFolders() {
    if (this.folderBusy) {
      this.#refreshRepositories = true;
      return;
    }
    this.folderError = null;
    try {
      await this.updateFolders(() => this.client.getRepositories());
    } catch (error) {
      this.folderError = message(error);
    }
  }

  async setFolder(repository: string, folder: string) {
    if (this.folderBusy) return false;
    await this.updateFolders(() => this.client.setFolder(repository, folder));
    return true;
  }

  private async updateFolders(load: () => Promise<{ repositories: RepositoryFolder[] }>) {
    this.folderBusy = true;
    try {
      this.repositories = (await load()).repositories;
      this.folderError = null;
    } finally {
      this.folderBusy = false;
      if (this.#refreshRepositories) {
        this.#refreshRepositories = false;
        void this.refreshFolders();
      }
    }
  }
}
