import { designplaneEventSchema, type DesignplaneEvent, type Frame, type LayoutFile, type PlacesInfo, type ProjectInfo } from "@designplane/core";
import { ApiError, type DesignplaneApi } from "../lib/api";
import { NO_PLACES } from "../places/tiles";

/** The project, its frames and the canvas layout, as the daemon last reported them. */
export class ProjectState {
  info = $state.raw<ProjectInfo | null>(null);
  frames = $state.raw<readonly Frame[]>([]);
  layout = $state.raw<LayoutFile | null>(null);
  /** What the plugins that are on add to the canvas. */
  places = $state.raw<PlacesInfo>(NO_PLACES);
  placesReady = $state(false);
  /** `loading` until the first answer; `error` when the daemon could not be read. */
  status = $state<"loading" | "ready" | "error">("loading");
  error = $state<string | null>(null);

  readonly #api: DesignplaneApi;
  #loads = 0;
  /** How often an event or a save said something newer than an answer that is still on its way. */
  readonly #news = { info: 0, frames: 0, layout: 0, places: 0 };

  constructor(api: DesignplaneApi, private readonly onPlacesChanged: () => void) {
    this.#api = api;
  }

  async load(): Promise<void> {
    this.#loads += 1;
    const load = this.#loads;
    const before = { ...this.#news };
    void this.#loadPlaces(load, before.places);
    try {
      const [info, frames, layout] = await Promise.all([this.#api.info(), this.#api.frames(), this.#api.layout()]);
      if (load !== this.#loads) return;
      if (this.#news.info === before.info) this.info = info;
      if (this.#news.frames === before.frames) this.frames = frames;
      if (this.#news.layout === before.layout) this.layout = layout;
      this.status = "ready";
      this.error = null;
    } catch (error) {
      if (load !== this.#loads) return;
      this.error = error instanceof Error ? error.message : "The project could not be read.";
      if (this.info === null) this.status = "error";
    }
  }

  /** Load beside the frames so the initial canvas can fit them together. */
  async #loadPlaces(load: number, before: number): Promise<void> {
    let places: PlacesInfo;
    try {
      places = await this.#api.places();
    } catch (error) {
      // An older daemon knows no places.
      places = error instanceof ApiError && error.status === 404 ? NO_PLACES
        : { ...this.places, problems: [{ plugin: null, message: error instanceof Error ? error.message : "The places could not be read." }] };
    }
    if (load === this.#loads && this.#news.places === before) {
      this.#setPlaces(places);
    }
  }

  #setPlaces(places: PlacesInfo): void {
    this.places = places;
    this.placesReady = true;
    this.onPlacesChanged();
  }

  /** Applies one socket event. Returns false for anything that is not a Designplane event. */
  receive(raw: unknown): boolean {
    const parsed = designplaneEventSchema.safeParse(raw);
    if (!parsed.success) return false;
    this.apply(parsed.data);
    return true;
  }

  apply(event: DesignplaneEvent): void {
    switch (event.type) {
      case "frames.changed":
        this.#news.frames += 1;
        this.frames = event.frames;
        break;
      case "layout.changed":
        this.#news.layout += 1;
        this.layout = event.layout;
        break;
      case "places.changed":
        this.#news.places += 1;
        this.#setPlaces(event.places);
        break;
      case "project.changed":
        this.#news.info += 1;
        this.info = event.project;
        break;
      case "selection.changed":
        break;
    }
  }

  async saveLayout(layout: LayoutFile): Promise<void> {
    const before = this.#news.layout;
    const saved = await this.#api.setLayout(layout);
    // The daemon also announces each save, in order: an event that came first says the same or something newer.
    if (this.#news.layout !== before) return;
    this.#news.layout += 1;
    this.layout = saved;
  }
}
