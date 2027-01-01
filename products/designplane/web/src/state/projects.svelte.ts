import type { KnownProject } from "@designplane/core";
import type { ProjectsApi } from "../lib/projects";

const message = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/** Every Designplane project on this machine, as this project's daemon last listed them. */
export class ProjectsState {
  /** Whether the "All projects" dialog shows. */
  open = $state(false);
  list = $state.raw<readonly KnownProject[]>([]);
  /** `loading` until the first answer; `error` when the list could not be read at all. */
  status = $state<"loading" | "ready" | "error">("loading");
  error = $state<string | null>(null);
  /** Folders of projects that are being started. */
  starting = $state.raw<ReadonlySet<string>>(new Set());
  /** Folders of projects that are being stopped. */
  stopping = $state.raw<ReadonlySet<string>>(new Set());
  /** Why the last start, stop or forget of a project failed, by folder. */
  failures = $state.raw<ReadonlyMap<string, string>>(new Map());

  readonly current: KnownProject | null = $derived(this.list.find((project) => project.current) ?? null);
  readonly others: readonly KnownProject[] = $derived(this.list.filter((project) => !project.current));

  readonly #api: ProjectsApi;

  constructor(api: ProjectsApi) {
    this.#api = api;
  }

  async refresh(): Promise<void> {
    try {
      this.list = await this.#api.list();
      this.status = "ready";
      this.error = null;
    } catch (error) {
      this.error = message(error, "The projects could not be listed.");
      if (this.status === "loading") this.status = "error";
    }
  }

  #fail(root: string, reason: string | null): void {
    const next = new Map(this.failures);
    if (reason === null) next.delete(root);
    else next.set(root, reason);
    this.failures = next;
  }

  /** Starts a stopped project. Resolves with it once its canvas answers, or null when it did not start. */
  async start(root: string): Promise<KnownProject | null> {
    if (this.starting.has(root)) return null;
    this.starting = new Set([...this.starting, root]);
    this.#fail(root, null);
    try {
      const started = await this.#api.start(root);
      this.list = this.list.map((project) => (project.root === root ? started : project));
      return started;
    } catch (error) {
      this.#fail(root, message(error, "The project did not start."));
      return null;
    } finally {
      this.starting = new Set([...this.starting].filter((other) => other !== root));
    }
  }

  /** Stops a project that was started from here. Resolves with it once it has stopped, or null when it did not. */
  async stop(root: string): Promise<KnownProject | null> {
    if (this.stopping.has(root)) return null;
    this.stopping = new Set([...this.stopping, root]);
    this.#fail(root, null);
    try {
      const stopped = await this.#api.stop(root);
      this.list = this.list.map((project) => (project.root === root ? stopped : project));
      return stopped;
    } catch (error) {
      this.#fail(root, message(error, "The project did not stop."));
      return null;
    } finally {
      this.stopping = new Set([...this.stopping].filter((other) => other !== root));
    }
  }

  /** An address that opens a running project's canvas, once; null, with the reason shown, when there is none. */
  async address(root: string): Promise<string | null> {
    this.#fail(root, null);
    try {
      return await this.#api.address(root);
    } catch (error) {
      this.#fail(root, message(error, "The project could not be opened."));
      return null;
    }
  }

  /** Takes a project off the list; its folder stays. */
  async forget(root: string): Promise<void> {
    try {
      await this.#api.forget(root);
      this.list = this.list.filter((project) => project.root !== root);
      this.#fail(root, null);
    } catch (error) {
      this.#fail(root, message(error, "The project could not be forgotten."));
    }
  }
}
