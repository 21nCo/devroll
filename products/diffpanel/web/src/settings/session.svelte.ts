import type { EditorId, HostInfo } from "diffpanel";
import type { HostClient, RepositoryFolder } from "./api";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export class HostSession {
  host = $state<HostInfo | null>(null);
  repositories = $state<RepositoryFolder[] | null>(null);
  editorError = $state<string | null>(null);
  folderError = $state<string | null>(null);
  editorBusy = $state(false);
  folderBusy = $state(false);

  constructor(private readonly client: HostClient) {}

  load() {
    if (!this.host) void this.updateHost(() => this.client.getHost());
    if (!this.repositories) void this.refreshFolders();
  }

  rescan() {
    return this.updateHost(() => this.client.rescan());
  }

  setEditor(editor: EditorId) {
    const host = this.host;
    if (host) return this.updateHost(async () => ({ ...host, ...await this.client.setEditor(editor) }));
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
    }
  }

  refreshFolders() {
    return this.updateFolders(() => this.client.getRepositories());
  }

  setFolder(repository: string, folder: string) {
    return this.updateFolders(() => this.client.setFolder(repository, folder));
  }

  private async updateFolders(load: () => Promise<{ repositories: RepositoryFolder[] }>): Promise<boolean> {
    if (this.folderBusy) return false;
    this.folderBusy = true;
    this.folderError = null;
    try {
      this.repositories = (await load()).repositories;
      return true;
    } catch (error) {
      this.folderError = message(error);
      return false;
    } finally {
      this.folderBusy = false;
    }
  }
}
