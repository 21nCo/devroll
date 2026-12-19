import type { EditorId, HostInfo } from "diffpanel";
import type { HostClient, RepositoryFolder } from "./api";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export class HostSession {
  host = $state<HostInfo | null>(null);
  preferredEditor = $state<EditorId | null>(null);
  repositories = $state<RepositoryFolder[] | null>(null);
  editorError = $state<string | null>(null);
  folderReadError = $state<string | null>(null);
  folderSaveError = $state<string | null>(null);
  folderError = $derived(this.folderSaveError ?? this.folderReadError);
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
    return this.updateHost(async () => {
      const [host, settings] = await Promise.all([this.client.getHost(), this.client.getSettings()]);
      this.preferredEditor = settings.editor;
      return { ...host, currentEditor: settings.currentEditor };
    });
  }

  rescan() {
    return this.updateHost(() => this.client.rescan());
  }

  setEditor(editor: EditorId) {
    const host = this.host;
    if (host) return this.updateHost(async () => {
      const saved = await this.client.setEditor(editor);
      this.preferredEditor = saved.editor;
      return { ...host, currentEditor: saved.currentEditor };
    });
  }

  private async updateHost(load: () => Promise<HostInfo>) {
    if (this.editorBusy) return;
    this.editorBusy = true;
    this.editorError = null;
    try {
      this.host = await load();
    } catch (error) {
      this.editorError = message(error);
    } finally {
      this.editorBusy = false;
      if (this.#refreshEditors) {
        this.#refreshEditors = false;
        void this.refreshHost();
      }
    }
  }

  refreshFolders() {
    if (this.folderBusy) {
      this.#refreshRepositories = true;
      return;
    }
    return this.updateFolders(() => this.client.getRepositories());
  }

  setFolder(repository: string, folder: string) {
    return this.updateFolders(() => this.client.setFolder(repository, folder), "folderSaveError");
  }

  private async updateFolders(
    load: () => Promise<{ repositories: RepositoryFolder[] }>,
    errorField: "folderReadError" | "folderSaveError" = "folderReadError",
  ): Promise<boolean> {
    if (this.folderBusy) return false;
    this.folderBusy = true;
    this[errorField] = null;
    try {
      this.repositories = (await load()).repositories;
      // A successful write also returns a fresh repository report.
      this.folderReadError = null;
      return true;
    } catch (error) {
      this[errorField] = message(error);
      return false;
    } finally {
      this.folderBusy = false;
      if (this.#refreshRepositories) {
        this.#refreshRepositories = false;
        void this.refreshFolders();
      }
    }
  }
}
