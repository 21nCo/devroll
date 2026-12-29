import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { GeneratedReview } from "diffpanel";
import { SegmentGroup } from "@uifn/react/segment-group";
import { screenshotRefsInGeneratedReview, type ScreenshotsBlock } from "../../../storage/src/screenshot-refs.js";
// The rules and words of the web viewer, so both show the same modes, defaults and summary.
import { areaBoxes, COMPARE_MODES, compareSummary, defaultMode, isChanged, type CompareMode, type PairDiff, type PairImage } from "../../../web/src/evidence/screenshots/compare/pair.js";
import { rememberedMode, rememberMode, shotDetails, shotKey } from "../../../web/src/evidence/screenshots/library.js";
import type { ScreenshotDiff } from "../screenshot-diff.js";

export type { ScreenshotsBlock };

/** The addresses of library images by ref, and their comparisons. `settled` is false while an answer is on its way. */
export interface LibraryImages {
  uris: Readonly<Record<string, string>>;
  /** Refs the library has already reported missing in the current request. */
  missing?: Pick<ReadonlySet<string>, "has">;
  settled: boolean;
  generation?: number;
  /** The library's comparison of two refs, or null when the pair has none. */
  compare: (before: string, after: string) => Promise<ScreenshotDiff | null>;
}

export const LibraryImagesContext = createContext<LibraryImages>({ uris: {}, settled: false, compare: async () => null });

/** Each image a review shows, once. */
export function imageRefs(review: GeneratedReview): string[] {
  return [...new Set(screenshotRefsInGeneratedReview(review).map(({ ref }) => ref))];
}

type LibraryAnswer =
  /** Each image by ref: itself, or its file address on Windows. `done` with the last ones of a request. */
  | { type: "images"; request: number; images: Record<string, string | ArrayBuffer>; missing?: string[]; done: boolean }
  /** Images given earlier that the library no longer has. */
  | { type: "imagesGone"; refs: string[] }
  | { type: "libraryChanged" }
  | { type: "comparison"; request: number; before: string; after: string; diff: ScreenshotDiff | null };

/** Finished comparisons kept for a view that is shown again. Each has the picture of its changed pixels. */
const KEPT_COMPARISONS = 20;

/**
 * Asks the extension for the images of a review, and each time the review is sent again for those still missing. An image
 * that arrives gets a `blob:` address, released once the review shown no longer has it or the view goes.
 */
export function useLibraryImages(review: GeneratedReview | null | undefined, post: (message: object) => void): LibraryImages {
  const [generation, setGeneration] = useState(0);
  const [images, setImages] = useState<Omit<LibraryImages, "compare"> & { review: typeof review }>({ uris: {}, settled: false, review: undefined });
  const comparisons = useRef(new Map<string, { request: number; answer: ReturnType<LibraryImages["compare"]>; settle: (diff: ScreenshotDiff | null) => void }>());
  // The last ones used, oldest first. A ref names the content of its image, so an answer stays right.
  const finished = useRef(new Map<string, ReturnType<LibraryImages["compare"]>>());
  const keep = (key: string, answer: ReturnType<LibraryImages["compare"]>) => {
    finished.current.delete(key);
    finished.current.set(key, answer);
    if (finished.current.size > KEPT_COMPARISONS) finished.current.delete(finished.current.keys().next().value!);
  };
  const compare = useCallback((before: string, after: string) => {
    const key = `${before} ${after}`;
    const known = finished.current.get(key);
    if (known) {
      keep(key, known);
      return known;
    }
    const asked = comparisons.current.get(key);
    if (asked) return asked.answer;
    let settle!: (diff: ScreenshotDiff | null) => void;
    const answer = new Promise<ScreenshotDiff | null>((resolve) => { settle = resolve; });
    const request = Math.random();
    comparisons.current.set(key, { request, answer, settle });
    post({ type: "compareImages", request, before, after });
    return answer;
    // `post` only posts a message, so any version of it will do.
  }, []);
  const held = useRef<Readonly<Record<string, string>>>({});
  // Only the answers to the last request are for the review shown.
  const request = useRef<{ id: number | null; review: typeof review; missing: Map<string, number> }>({
    id: null, review: undefined, missing: new Map(),
  });
  const hold = (uris: Readonly<Record<string, string>>, settled: boolean) => {
    held.current = uris;
    const { review, missing } = request.current;
    // Entries only append. Each render sees the entries reported by the time of its snapshot.
    const count = missing.size;
    setImages({ uris, settled, review, missing: { has: (ref) => (missing.get(ref) ?? count) < count } });
  };
  const receiveImages = (data: Extract<LibraryAnswer, { type: "images" }>) => {
    const { missing } = request.current;
    for (const ref of data.missing ?? []) {
      if (!missing.has(ref)) missing.set(ref, missing.size);
    }
    const added = Object.entries(data.images).map(([ref, image]) => [
      ref, typeof image === "string" ? image : URL.createObjectURL(new Blob([image])),
    ]);
    hold(added.length > 0 ? { ...held.current, ...Object.fromEntries(added) } : held.current, data.done);
  };
  useEffect(() => {
    const listener = ({ data }: MessageEvent<LibraryAnswer>) => {
      if (data.type === "libraryChanged") {
        request.current = { ...request.current, id: null, missing: new Map() };
        for (const { settle } of comparisons.current.values()) settle(null);
        comparisons.current.clear();
        finished.current.clear();
        Object.values(held.current).forEach(release);
        hold({}, false);
        setGeneration((current) => current + 1);
        return;
      }
      if (data.type === "comparison") {
        const key = `${data.before} ${data.after}`;
        const asked = comparisons.current.get(key);
        // The answer to a request from before an image of the pair was gone does not count for one made since.
        if (asked?.request !== data.request) return;
        comparisons.current.delete(key);
        asked.settle(data.diff);
        // A pair without a comparison is asked for again: its image may have been added by then.
        if (data.diff) keep(key, asked.answer);
        return;
      }
      if (data.type === "imagesGone") {
        const uris = { ...held.current };
        for (const ref of data.refs) {
          if (uris[ref]) release(uris[ref]);
          delete uris[ref];
          for (const pairs of [comparisons.current, finished.current]) {
            for (const key of pairs.keys()) if (key.split(" ").includes(ref)) pairs.delete(key);
          }
        }
        held.current = uris;
        setImages((current) => ({ ...current, uris }));
        return;
      }
      if (data.type === "images" && data.request === request.current.id) receiveImages(data);
    };
    window.addEventListener("message", listener);
    return () => {
      window.removeEventListener("message", listener);
      Object.values(held.current).forEach(release);
      held.current = {};
    };
  }, []);
  useEffect(() => {
    const refs = review ? imageRefs(review) : [];
    const uris: Record<string, string> = {};
    for (const [ref, uri] of Object.entries(held.current)) {
      if (refs.includes(ref)) uris[ref] = uri; else release(uri);
    }
    const wanted = refs.filter((ref) => !uris[ref]);
    // Random, so that an answer to this page's predecessor is not taken for one to this page.
    request.current = { id: Math.random(), review, missing: new Map() };
    hold(uris, wanted.length === 0);
    if (wanted.length > 0) post({ type: "resolveImages", request: request.current.id, refs: wanted });
    // `post` only posts a message; a new function for it is no reason to ask again.
  }, [review, generation]);
  // A review that was just opened has no answer yet, whatever was known about the one before it.
  const currentReview = images.review === review;
  return { uris: images.uris, settled: images.settled && currentReview, missing: currentReview ? images.missing : undefined, compare, generation };
}

/** Frees an image's bytes. A file address has none. */
function release(uri: string): void {
  if (uri.startsWith("blob:")) URL.revokeObjectURL(uri);
}

/** Each block by the change it goes under: the first of its changes in the list, so it shows once. */
export function screenshotsByItem<Block extends ScreenshotsBlock>(visuals: readonly Block[], itemIds: readonly string[]): Map<string, Block[]> {
  const byItem = new Map<string, Block[]>();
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
  mask: ImageBitmap | null;
}

async function comparedPair(label: string, before: string, after: string, comparison: ScreenshotDiff): Promise<ComparedPair> {
  const { beforeSize, afterSize, mask, ...diff } = comparison;
  return {
    label,
    before: { src: before, ...beforeSize },
    after: { src: after, ...afterSize },
    diff,
    mask: await createImageBitmap(new Blob([mask], { type: "image/png" })),
  };
}

function Choices<Id extends string>({ label, options, value, onPick, className = "shot-choices" }: {
  label: string; options: readonly { id: Id; label: string; content?: React.ReactNode }[]; value: Id; onPick: (id: Id) => void; className?: string;
}): React.JSX.Element {
  // An arrow key moves the group's tab stop to another choice, but this version leaves the focus behind.
  const followTabStop = ({ key, currentTarget }: React.KeyboardEvent<HTMLDivElement>) => {
    if (!/^(Arrow|Home$|End$)/.test(key)) return;
    requestAnimationFrame(() => currentTarget.querySelector<HTMLElement>('[role="radio"][tabindex="0"]')?.focus());
  };
  return <SegmentGroup.Root onKeyDown={followTabStop} className={className} aria-label={label} orientation="horizontal" items={options.map((option) => ({ id: option.id, textValue: option.label }))} value={value} onValueChange={(next) => {
    const picked = options.find(({ id }) => id === next);
    if (picked) onPick(picked.id);
  }}>
    {options.map((option) => <SegmentGroup.Item key={option.id} value={option.id}>{option.content ?? option.label}</SegmentGroup.Item>)}
  </SegmentGroup.Root>;
}

/** One image on the canvas of the pair, so the mask, the boxes and the other image line up with it. */
function Frame({ image, alt, diff, mask, boxes = false }: { image: PairImage; alt: string; diff: PairDiff; mask?: ImageBitmap | null; boxes?: boolean }): React.JSX.Element {
  return <div className="shot-frame" style={{ aspectRatio: `${diff.width} / ${diff.height}` }}>
    <img className={mask === undefined ? undefined : "shot-back"} src={image.src} alt={alt} style={{ width: `${(image.width * 100) / diff.width}%`, aspectRatio: `${image.width} / ${image.height}` }} />
    {mask !== undefined && <canvas width={diff.width} height={diff.height} data-mask="" ref={(canvas) => { if (mask) canvas?.getContext("2d")?.drawImage(mask, 0, 0); }} />}
    {boxes && <svg viewBox={`0 0 ${diff.width} ${diff.height}`} preserveAspectRatio="none" aria-hidden="true" data-boxes=""><path d={areaBoxes(diff)} vectorEffect="non-scaling-stroke" /></svg>}
  </div>;
}

/** Room for the frame and the outlines of the changes around an image, which the slider must not cut off. */
const OUTLINE_ROOM = "calc(-1 * var(--uifn-border-width-strong))";

/** Where the slider's divider starts, in percent. */
const MIDDLE = 50;

/** One before/after pair in one compare mode, under its summary line. */
export function Comparison({ pair, mode, threshold, marked, onMark, position = MIDDLE, onPosition }: Readonly<{
  pair: ComparedPair; mode: CompareMode; threshold?: number; marked: boolean; onMark: (marked: boolean) => void;
  /** Where the slider's divider is, in percent. The block keeps it, so it stays when another view is picked. */
  position?: number; onPosition?: (position: number) => void;
}>): React.JSX.Element {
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
        <div style={{ clipPath: `inset(${OUTLINE_ROOM} ${OUTLINE_ROOM} ${OUTLINE_ROOM} ${position}%)` }}>{afterFrame}</div>
        <div className="shot-divider">
          <span style={{ left: `${position}%` }} />
          <input type="range" min="0" max="100" step="0.5" value={position} onChange={(event) => onPosition?.(Number(event.target.value))} aria-label="Divider between before and after" aria-valuetext={`${Math.round(position)}% before`} />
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

/** One side by itself: an image with nothing to compare it to, one still on its way, a missing one, or a screen that is new or gone. */
function SingleSide({ side, label, imageRef, uri, missing, onFailure }: Readonly<{
  side: "Before" | "After"; label: string; imageRef: string | null; uri?: string; missing: boolean; onFailure: () => void;
}>): React.JSX.Element {
  let content;
  if (missing) {
    content = <>
      <strong>The {side.toLowerCase()} image is missing from the library</strong>
      <code>{imageRef}</code>
      <span>Add the image with <code>diffpanel assets add &lt;file&gt;</code>, then open the review again.</span>
    </>;
  } else if (uri) {
    content = <img src={uri} alt={`${label}, ${side.toLowerCase()}`} onError={onFailure} />;
  } else if (imageRef) {
    content = <output role="status">Loading screenshots…</output>;
  } else {
    content = <>
      <strong>{side === "Before" ? "New screen" : "Screen removed"}</strong>
      <span>{side === "Before" ? "This screen didn't exist before the change." : "This screen is gone after the change."}</span>
    </>;
  }
  return <figure>
    <figcaption>{side}</figcaption>
    <div className={missing ? "shot-side shot-missing" : "shot-side"}>{content}</div>
  </figure>;
}

function FilmstripContent({ shot, address, status, onFailure }: Readonly<{
  shot: ScreenshotsBlock["shots"][number];
  address?: string;
  status?: string;
  onFailure: () => void;
}>): React.JSX.Element {
  const [loaded, setLoaded] = useState(false);
  const waitsForThumbnail = status === "New" || status === "Removed";
  return <>
    <span className="shot-thumbnail" aria-hidden="true">{address && <img src={address} alt="" loading="lazy" onLoad={() => setLoaded(true)} onError={onFailure} />}</span>
    <span className="shot-name">
      <strong>{shot.label}</strong>
      {status && <span hidden={waitsForThumbnail && !loaded}>
        <small className={status === "Missing" ? "shot-missing" : undefined}>{status}</small>
      </span>}
    </span>
    <span>{shotDetails(shot)}</span>
  </>;
}

export interface ScreenshotView {
  viewport?: string;
  position?: number;
}

/** The before/after screenshots of a change, one viewport or theme at a time. */
export function Screenshots({ block, view, onViewChange }: Readonly<{
  block: ScreenshotsBlock; view?: ScreenshotView; onViewChange?: () => void;
}>): React.JSX.Element {
  const { uris, settled, missing: missingRefs, compare, generation } = useContext(LibraryImagesContext);
  const place = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  const [selectedId, setSelectedId] = useState(view?.viewport ?? block.shots[0]!.id);
  const [pickedMode, setPickedMode] = useState<CompareMode>();
  const [marked, setMarked] = useState(false);
  const [position, setPosition] = useState(view?.position ?? MIDDLE);
  const [failures, setFailures] = useState<{ generation: typeof generation; refs: ReadonlySet<string> }>();
  const [result, setResult] = useState<{ key: string; pair: ComparedPair | null }>();
  const [compared, setCompared] = useState<Readonly<Record<string, PairDiff>>>({});
  useEffect(() => {
    setResult(undefined);
    setCompared({});
  }, [generation]);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(place.current!);
    return () => observer.disconnect();
  }, []);

  const shot = block.shots.find(({ id }) => id === selectedId) ?? block.shots[0]!;
  const { before, after, label } = shot;
  const failed = failures?.generation === generation ? failures?.refs : undefined;
  const uriOf = (ref: string | null) => (ref && !failed?.has(ref) ? uris[ref] : undefined);
  const isMissing = (ref: string | null) => !!ref && (failed?.has(ref) || (!uris[ref] && (missingRefs?.has(ref) || settled)));
  const fail = (ref: string | null) => {
    if (ref) setFailures((current) => ({ generation, refs: new Set(current?.generation === generation ? current?.refs : undefined).add(ref) }));
  };
  const moveDivider = (value: number) => {
    if (view) view.position = value;
    setPosition(value);
    onViewChange?.();
  };
  const pickViewport = (id: string) => {
    if (view) view.viewport = id;
    setSelectedId(id);
    onViewChange?.();
  };
  const beforeUri = uriOf(before);
  const afterUri = uriOf(after);
  const key = shotKey(shot);
  // An image that was gone and came back has a new address, and what was compared before still has the old one.
  const resultKeyOf = (view: ScreenshotsBlock["shots"][number]) => `${generation} ${shotKey(view)} ${uriOf(view.before)} ${uriOf(view.after)}`;
  const resultKey = resultKeyOf(shot);
  // A closed section has no width. Its images are compared once it opens.
  const visible = width > 0;
  useEffect(() => {
    if (!visible || !before || !after || !beforeUri || !afterUri) return;
    let cancelled = false;
    void compare(before, after).then((diff) => diff && comparedPair(label, beforeUri, afterUri, diff)).then((pair) => {
      if (cancelled) return;
      setResult({ key: resultKey, pair });
      if (pair) setCompared((diffs) => ({ ...diffs, [resultKey]: pair.diff }));
    }, () => { if (!cancelled) setResult({ key: resultKey, pair: null }); });
    return () => { cancelled = true; };
  }, [visible, resultKey, label, before, after, beforeUri, afterUri, compare]);

  const pair = result?.key === resultKey && beforeUri && afterUri ? result.pair : undefined;
  const missing = isMissing(before) || isMissing(after);
  const loading = !missing && (before && after ? pair === undefined : !beforeUri && !afterUri);
  const mode = pickedMode ?? block.mode ?? rememberedMode() ?? defaultMode(visible ? width : undefined);
  return <section className="screenshots" aria-label={`Screenshots: ${block.title}`} ref={place}>
    <div className="shot-heading"><strong>{block.title}</strong><span>{block.shots.length} {block.shots.length === 1 ? "view" : "views"}</span></div>
    {block.caption && <p>{block.caption}</p>}
    <p><strong>{label}</strong> · {shotDetails(shot)}</p>
    {loading ? <p role="status">Loading screenshots…</p> : pair ? <>
      <Choices label="Compare mode" options={COMPARE_MODES} value={mode} onPick={(next) => { setPickedMode(next); rememberMode(next); }} />
      <Comparison key={key} pair={pair} mode={mode} threshold={block.threshold} marked={marked} onMark={setMarked} position={position} onPosition={moveDivider} />
    </> : <>
      {!missing && before && after && <p>Comparison unavailable</p>}
      <div className="shot-sides" key={key}>
        <SingleSide side="Before" label={label} imageRef={before} uri={beforeUri} missing={isMissing(before)} onFailure={() => fail(before)} />
        <SingleSide side="After" label={label} imageRef={after} uri={afterUri} missing={isMissing(after)} onFailure={() => fail(after)} />
      </div>
    </>}
    {block.shots.length > 1 && <Choices className="shot-strip" label="Viewports and themes" value={shot.id} onPick={pickViewport}
      options={block.shots.map((view) => {
        const lost = isMissing(view.before) || isMissing(view.after);
        const diff = compared[resultKeyOf(view)];
        const thumbnail = [view.after, view.before].find((ref) => ref && !isMissing(ref)) ?? null;
        const address = uriOf(thumbnail);
        let status: string | undefined;
        if (lost) {
          status = "Missing";
        } else if (!view.before && address) {
          status = "New";
        } else if (!view.after && address) {
          status = "Removed";
        } else if (diff) {
          status = isChanged(diff, block.threshold) ? "Changed" : "Same";
        }
        return {
          id: view.id, label: view.label,
          content: <FilmstripContent key={`${generation} ${thumbnail} ${address}`} shot={view} address={address} status={status} onFailure={() => fail(thumbnail)} />,
        };
      })} />}
  </section>;
}
