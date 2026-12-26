import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import type { GeneratedReview } from "diffpanel";
import { comparePixels, MAX_DIFF_PIXELS, pixelAreas, type PixelImage } from "../../../storage/src/assets/pixels.js";
// The rules and words of the web viewer, so both show the same modes, defaults and summary.
import { areaBoxes, COMPARE_MODES, compareSummary, defaultMode, isChanged, type CompareMode, type PairDiff, type PairImage } from "../../../web/src/evidence/screenshots/compare/pair.js";
import { rememberedMode, rememberMode, shotDetails, shotKey } from "../../../web/src/evidence/screenshots/library.js";

export type ScreenshotsBlock = NonNullable<GeneratedReview["chapters"][number]["visuals"]>[number];

/** The webview addresses of library images by ref. `settled` is false while an answer is on its way. */
export interface LibraryImages {
  uris: Readonly<Record<string, string>>;
  settled: boolean;
}

export const LibraryImagesContext = createContext<LibraryImages>({ uris: {}, settled: false });

/** Asks the extension for the address of every image in a review, again each time the review is sent. */
export function useLibraryImages(review: GeneratedReview | null | undefined, resolve: (refs: string[]) => void): LibraryImages {
  const [images, setImages] = useState<LibraryImages>({ uris: {}, settled: false });
  // The extension answers in order, so only the last answer covers the review shown.
  const waiting = useRef(0);
  useEffect(() => {
    const listener = (event: MessageEvent<{ type?: string; images?: Record<string, string> }>) => {
      if (event.data.type !== "images") return;
      waiting.current = Math.max(0, waiting.current - 1);
      const settled = waiting.current === 0;
      setImages(({ uris }) => ({ uris: { ...uris, ...event.data.images }, settled }));
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, []);
  useEffect(() => {
    const refs = new Set(review?.chapters.flatMap(({ visuals }) => visuals ?? []).flatMap(({ shots }) => shots)
      .flatMap(({ before, after }) => [before, after]).filter((ref) => ref !== null));
    if (refs.size === 0) return;
    waiting.current += 1;
    setImages(({ uris }) => ({ uris, settled: false }));
    resolve([...refs]);
    // `resolve` only posts a message; a new function for it is no reason to ask again.
  }, [review]);
  return images;
}

/** Each block by the change it goes under: the first of its changes in the list, so it shows once. */
export function screenshotsByItem(visuals: readonly ScreenshotsBlock[], itemIds: readonly string[]): Map<string, ScreenshotsBlock[]> {
  const byItem = new Map<string, ScreenshotsBlock[]>();
  for (const block of visuals) {
    const id = itemIds.find((candidate) => block.for.items.includes(candidate));
    if (id) byItem.set(id, [...byItem.get(id) ?? [], block]);
  }
  return byItem;
}

export interface ComparedPair {
  label: string;
  before: PairImage;
  after: PairImage;
  diff: PairDiff;
  /** The changed pixels, drawn on a canvas the size of the pair's. */
  mask: HTMLCanvasElement | null;
}

async function readPixels(src: string): Promise<PixelImage> {
  const image = new Image();
  // The editor serves library files from another origin and allows reading them; without this the pixels are locked.
  image.crossOrigin = "anonymous";
  image.src = src;
  await image.decode();
  if (image.naturalWidth * image.naturalHeight > MAX_DIFF_PIXELS) throw new Error("The image is too large to compare");
  // The pixels as the file stores them, which is what the library compares: not turned or recoloured by its metadata.
  const bitmap = await createImageBitmap(image, { imageOrientation: "none", colorSpaceConversion: "none", premultiplyAlpha: "none" });
  const { width, height } = bitmap;
  const context = canvasOf(width, height).getContext("2d", { willReadFrequently: true })!;
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  return context.getImageData(0, 0, width, height);
}

function canvasOf(width: number, height: number): HTMLCanvasElement {
  return Object.assign(document.createElement("canvas"), { width, height });
}

async function comparePair(label: string, before: string, after: string): Promise<ComparedPair> {
  const [first, second] = await Promise.all([readPixels(before), readPixels(after)]);
  if (Math.max(first.width, second.width) * Math.max(first.height, second.height) > MAX_DIFF_PIXELS) throw new Error("The pair is too large to compare");
  const { mask: data, ...diff } = comparePixels(first, second);
  const mask = canvasOf(diff.width, diff.height);
  mask.getContext("2d")!.putImageData(new ImageData(data, diff.width, diff.height), 0, 0);
  return {
    label,
    before: { src: before, width: first.width, height: first.height },
    after: { src: after, width: second.width, height: second.height },
    diff: { ...diff, areas: pixelAreas({ ...diff, data }) },
    mask,
  };
}

function Choices<Id extends string>({ label, options, value, onPick }: {
  label: string; options: readonly { id: Id; label: string }[]; value: Id; onPick: (id: Id) => void;
}): React.JSX.Element {
  return <div className="shot-choices" role="group" aria-label={label}>
    {options.map((option) => <button key={option.id} type="button" aria-pressed={value === option.id} onClick={() => onPick(option.id)}>{option.label}</button>)}
  </div>;
}

/** One image on the canvas of the pair, so the mask, the boxes and the other image line up with it. */
function Frame({ image, alt, diff, mask, boxes = false }: { image: PairImage; alt: string; diff: PairDiff; mask?: HTMLCanvasElement | null; boxes?: boolean }): React.JSX.Element {
  return <div className="shot-frame" style={{ aspectRatio: `${diff.width} / ${diff.height}` }}>
    <img className={mask === undefined ? undefined : "shot-back"} src={image.src} alt={alt} style={{ width: `${(image.width * 100) / diff.width}%`, aspectRatio: `${image.width} / ${image.height}` }} />
    {mask !== undefined && <canvas width={diff.width} height={diff.height} data-mask="" ref={(canvas) => { if (mask) canvas?.getContext("2d")?.drawImage(mask, 0, 0); }} />}
    {boxes && <svg viewBox={`0 0 ${diff.width} ${diff.height}`} preserveAspectRatio="none" aria-hidden="true" data-boxes=""><path d={areaBoxes(diff)} vectorEffect="non-scaling-stroke" /></svg>}
  </div>;
}

/** One before/after pair in one compare mode, under its summary line. */
export function Comparison({ pair, mode, threshold, marked, onMark }: {
  pair: ComparedPair; mode: CompareMode; threshold?: number; marked: boolean; onMark: (marked: boolean) => void;
}): React.JSX.Element {
  const [position, setPosition] = useState(50);
  const [strength, setStrength] = useState(50);
  const [side, setSide] = useState<"before" | "after">("before");
  const { label, before, after, diff } = pair;
  const changed = isChanged(diff, threshold);
  const boxes = marked && changed;
  const beforeFrame = <Frame image={before} alt={`${label}, before`} diff={diff} boxes={boxes} />;
  const afterFrame = <Frame image={after} alt={`${label}, after`} diff={diff} boxes={boxes} />;
  return <div className="shot-compare" data-compare={mode}>
    <div className="shot-bar">
      <span className={changed ? "shot-changed" : undefined} data-compare-summary="">{compareSummary(diff, threshold)}</span>
      {mode !== "diff" && <button type="button" aria-pressed={boxes} disabled={!changed} onClick={() => onMark(!marked)}>Mark changes</button>}
    </div>
    {mode === "side" && <div className="shot-sides">
      <figure><figcaption>Before</figcaption>{beforeFrame}</figure>
      <figure><figcaption>After</figcaption>{afterFrame}</figure>
    </div>}
    {mode === "slider" && <>
      <div className="shot-ends" aria-hidden="true"><span>Before</span><span>After</span></div>
      <div className="shot-stack">
        <div>{beforeFrame}</div>
        <div style={{ clipPath: `inset(-2px -2px -2px ${position}%)` }}>{afterFrame}</div>
        <div className="shot-divider">
          <span style={{ left: `${position}%` }} />
          <input type="range" min="0" max="100" step="0.5" value={position} onChange={(event) => setPosition(Number(event.target.value))} aria-label="Divider between before and after" aria-valuetext={`${Math.round(position)}% before`} />
        </div>
      </div>
    </>}
    {mode === "toggle" && <>
      <Choices label="Image shown" options={[{ id: "before", label: "Before" }, { id: "after", label: "After" }]} value={side} onPick={setSide} />
      <div className="shot-stack">
        <div style={{ visibility: side === "before" ? undefined : "hidden" }}>{beforeFrame}</div>
        <div style={{ visibility: side === "after" ? undefined : "hidden" }}>{afterFrame}</div>
      </div>
    </>}
    {mode === "onion" && <>
      <div className="shot-fade">
        <span aria-hidden="true">Before</span>
        <input type="range" min="0" max="100" value={strength} onChange={(event) => setStrength(Number(event.target.value))} aria-label="Opacity of the after image" aria-valuetext={`${strength}%`} />
        <span aria-hidden="true">After</span>
      </div>
      <div className="shot-stack"><div>{beforeFrame}</div><div style={{ opacity: strength / 100 }}>{afterFrame}</div></div>
    </>}
    {mode === "diff" && <Frame image={after} alt={changed ? `${label}, after, with the changes highlighted` : `${label}, after`} diff={diff} mask={changed ? pair.mask : undefined} boxes={changed} />}
  </div>;
}

/** One side by itself: an image with nothing to compare it to, a missing one, or a screen that is new or gone. */
function SingleSide({ side, label, imageRef, uri, missing, onFailure }: {
  side: "Before" | "After"; label: string; imageRef: string | null; uri?: string; missing: boolean; onFailure: () => void;
}): React.JSX.Element {
  return <figure>
    <figcaption>{side}</figcaption>
    <div className={missing ? "shot-side shot-missing" : "shot-side"}>
      {missing ? <>
        <strong>The {side.toLowerCase()} image is missing from the library</strong>
        <code>{imageRef}</code>
        <span>Add the image with <code>diffpanel assets add &lt;file&gt;</code>, then open the review again.</span>
      </> : uri ? <img src={uri} alt={`${label}, ${side.toLowerCase()}`} onError={onFailure} /> : <>
        <strong>{side === "Before" ? "New screen" : "Screen removed"}</strong>
        <span>{side === "Before" ? "This screen didn't exist before the change." : "This screen is gone after the change."}</span>
      </>}
    </div>
  </figure>;
}

/** The before/after screenshots of a change, one viewport or theme at a time. */
export function Screenshots({ block }: { block: ScreenshotsBlock }): React.JSX.Element {
  const { uris, settled } = useContext(LibraryImagesContext);
  const place = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  const [selectedId, setSelectedId] = useState(block.shots[0]!.id);
  const [pickedMode, setPickedMode] = useState<CompareMode>();
  const [marked, setMarked] = useState(false);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const [result, setResult] = useState<{ key: string; pair: ComparedPair | null }>();
  const [compared, setCompared] = useState<Readonly<Record<string, PairDiff>>>({});
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(place.current!);
    return () => observer.disconnect();
  }, []);

  const shot = block.shots.find(({ id }) => id === selectedId) ?? block.shots[0]!;
  const { before, after, label } = shot;
  const uriOf = (ref: string | null) => (ref && !failed.has(ref) ? uris[ref] : undefined);
  const isMissing = (ref: string | null) => !!ref && (failed.has(ref) || (settled && !uris[ref]));
  const fail = (ref: string | null) => { if (ref) setFailed((refs) => new Set(refs).add(ref)); };
  const beforeUri = uriOf(before);
  const afterUri = uriOf(after);
  const key = shotKey(shot);
  // A closed section has no width. Its images are compared once it opens.
  const visible = width > 0;
  useEffect(() => {
    if (!visible || !beforeUri || !afterUri) return;
    let cancelled = false;
    void comparePair(label, beforeUri, afterUri).then((pair) => {
      if (cancelled) return;
      setResult({ key, pair });
      setCompared((diffs) => ({ ...diffs, [key]: pair.diff }));
    }, () => { if (!cancelled) setResult({ key, pair: null }); });
    return () => { cancelled = true; };
  }, [visible, key, label, beforeUri, afterUri]);

  const pair = result?.key === key && beforeUri && afterUri ? result.pair : undefined;
  const missing = isMissing(before) || isMissing(after);
  const loading = !missing && (before && after ? pair === undefined : !beforeUri && !afterUri);
  const mode = pickedMode ?? block.mode ?? rememberedMode() ?? defaultMode(visible ? width : undefined);
  return <section className="screenshots" aria-label={`Screenshots: ${block.title}`} ref={place}>
    <div className="shot-heading"><strong>{block.title}</strong><span>{block.shots.length} {block.shots.length === 1 ? "view" : "views"}</span></div>
    {block.caption && <p>{block.caption}</p>}
    <p><strong>{label}</strong> · {shotDetails(shot)}</p>
    {loading ? <p role="status">Loading screenshots…</p> : pair ? <>
      <Choices label="Compare mode" options={COMPARE_MODES} value={mode} onPick={(next) => { setPickedMode(next); rememberMode(next); }} />
      <Comparison key={key} pair={pair} mode={mode} threshold={block.threshold} marked={marked} onMark={setMarked} />
    </> : <>
      {!missing && before && after && <p>Comparison unavailable</p>}
      <div className="shot-sides" key={key}>
        <SingleSide side="Before" label={label} imageRef={before} uri={beforeUri} missing={isMissing(before)} onFailure={() => fail(before)} />
        <SingleSide side="After" label={label} imageRef={after} uri={afterUri} missing={isMissing(after)} onFailure={() => fail(after)} />
      </div>
    </>}
    {block.shots.length > 1 && <div className="shot-strip" role="group" aria-label="Viewports and themes">
      {block.shots.map((view) => {
        const lost = isMissing(view.before) || isMissing(view.after);
        const diff = compared[shotKey(view)];
        const status = lost ? "Missing" : !view.before ? "New" : !view.after ? "Removed" : diff && (isChanged(diff, block.threshold) ? "Changed" : "Same");
        const thumbnail = [view.after, view.before].find((ref) => uriOf(ref)) ?? null;
        return <button key={view.id} type="button" aria-pressed={view.id === shot.id} onClick={() => setSelectedId(view.id)}>
          <span className="shot-thumbnail" aria-hidden="true">{thumbnail && <img key={thumbnail} src={uriOf(thumbnail)} alt="" loading="lazy" onError={() => fail(thumbnail)} />}</span>
          <span className="shot-name"><strong>{view.label}</strong>{status && <small className={lost ? "shot-missing" : undefined}>{status}</small>}</span>
          <span>{shotDetails(view)}</span>
        </button>;
      })}
    </div>}
  </section>;
}
