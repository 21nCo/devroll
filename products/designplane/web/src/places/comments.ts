/** Comments on a place: what each is about, in words an agent can use, and what is left of one whose place is gone. */
import { assetPicture, readPickedPicture, type PlacesInfo } from "@designplane/core";
import type { Thread } from "@devroll/iteration";
import { anchorTileId } from "../canvas/comment";
import type { TileSpec } from "../canvas/layout";
import { assetOfSource, assetSource } from "./ask";
import { shownVersion, type VersionChoice } from "./versions";

/** What a message about a place or an asset carries beside its tile. All of it reaches the agent. */
export interface CommentSubject extends Record<string, unknown> {
  /** The asset's chat, as `assetSource` names it. */
  about: string;
  brand: string;
  asset: string;
  /** Left out for a comment on the board, where the asset stands by itself. */
  place?: string;
  colors: "light" | "dark";
  /** Left out for an asset that has none. */
  version?: string;
}

/** The picked asset and its file. An element that shows no asset, or several, is about the one the place is about. */
export function commentSubject(info: PlacesInfo, { sourceId, place, asset, variantLabel }: TileSpec, picked: string | undefined, choice: VersionChoice): { filePath: string; subject: CommentSubject } | null {
  const brandId = place?.brand ?? asset?.brand;
  const plugin = place?.pluginName ?? asset?.plugin;
  if (brandId === undefined || plugin === undefined) return null;
  const placeId = place ? sourceId.split("/")[1] : undefined;
  const drawn = readPickedPicture(picked);
  const type = drawn?.type ?? place?.about ?? asset?.type;
  if (type === undefined) return null;
  const about = assetSource(info, brandId, type, plugin);
  const found = assetOfSource(info, about);
  if (about === null || found === null) return null;
  const light = info.plugins.find((entry) => entry.plugin.name === plugin)?.plugin.places.find(({ id }) => id === placeId)?.light;
  const theme = light?.includes(type) ? "light" : asset?.theme ?? (variantLabel === "Dark" ? "dark" : "light");
  const picture = drawn ?? assetPicture(found.brand, type, theme, shownVersion(found.brand, type, choice) ?? undefined);
  if (picture === null) return null;
  return {
    filePath: picture.path,
    subject: { about, brand: found.brand.name, asset: found.type.title, ...(place ? { place: place.title } : {}), colors: picture.theme, ...(picture.version === null ? {} : { version: picture.version }) },
  };
}

/** The message, with the sentence that says why it has no picture. */
export const withoutPicture = (text: string, reason: string): string => `${text}\n\n${noPicture(reason)}`;
export function noPicture(reason: string): string {
  const why = reason.replace(/^The screenshot failed: /, "").replace(/[.\s]+$/, "");
  return `There is no picture of the element: ${why}.`;
}

/** What a thread's tile shows: a place, or an asset by itself. Null for a thread about anything else. */
export function placeSourceOf(thread: Pick<Thread, "anchor">): string | null {
  const source = anchorTileId(thread)?.split("@", 1)[0] ?? "";
  return /^(?:place|asset):/.test(source) ? source : null;
}

export const GONE = "This place is gone. Its comments stay here.";
export interface GonePlace { source: string; name: string; threads: Thread[] }

/** The places that have comments and are not on the canvas any more. `shown` holds the sources that are. */
export function gonePlaces(threads: readonly Thread[], shown: ReadonlySet<string>): GonePlace[] {
  const gone = new Map<string, GonePlace>();
  for (const thread of threads) {
    const source = placeSourceOf(thread);
    if (thread.kind !== "comment" || thread.status === "archived" || !source?.startsWith("place:") || shown.has(source)) continue;
    const { brand, place } = thread.anchor?.surface ?? {};
    const name = [brand, place].filter((part) => typeof part === "string").join(" · ") || source;
    const entry = gone.get(source) ?? { source, name, threads: [] };
    entry.threads.push(thread);
    gone.set(source, entry);
  }
  return [...gone.values()];
}
