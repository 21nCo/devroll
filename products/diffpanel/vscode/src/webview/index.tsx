import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Chapter, GeneratedReview, ReviewFile, ReviewItem } from "diffpanel";
import type { StoredRun } from "@diffpanel/storage";
import {
  chapterItemRefs,
  chapterLabels,
  childChapters,
  uniqueFileCount,
} from "@diffpanel/presentation";
import {
  ChapterFileViewsContext, FileList, ReviewEvidence, SaveScreenshotStateContext, ScreenshotStateContext,
  restoreScreenshotState, saveScreenshotState, type SavedScreenshotState, type ScreenshotState,
} from "./review-evidence.js";
import { CaptureCoverage, DiagramDirectory } from "./review-overview.js";
import { LibraryImagesContext, useLibraryImages } from "./screenshots.js";
import "./styles.css";

interface DetailsSelection {
  run: StoredRun;
  chapter?: Chapter;
}

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState?(): SavedView | undefined;
  setState?(state: SavedView): void;
}

interface SavedView {
  selectionId: string;
  chapterId: string | null;
  allFiles: boolean;
  chapterFiles?: string[];
  screenshots: SavedScreenshotState;
}

interface PaneView {
  selection: DetailsSelection | null;
  selectionId?: string;
  allFiles: boolean;
  chapterFiles: ReadonlySet<string>;
  screenshots: ScreenshotState;
}

function receiveSelection(
  previous: PaneView,
  selection: DetailsSelection | null,
  selectionId: string | undefined,
  saved: SavedView | undefined,
): PaneView {
  // Changing resource roots can replace the iframe. Restore only for the same selection from the extension.
  if (selection && saved && saved.selectionId === selectionId) {
    const { run } = selection;
    const chapter = run.review?.chapters.find(({ id }) => id === saved.chapterId);
    return {
      selection: { run, chapter }, selectionId, allFiles: saved.allFiles,
      chapterFiles: new Set(saved.chapterFiles), screenshots: restoreScreenshotState(saved.screenshots),
    };
  }
  const sameReview = previous.selection?.run.summary.runId === selection?.run.summary.runId;
  const sameChapter = previous.selection?.chapter?.id === selection?.chapter?.id;
  return {
    selection, selectionId, allFiles: false,
    chapterFiles: sameReview && sameChapter ? previous.chapterFiles : new Set(),
    screenshots: sameReview ? previous.screenshots : new Map(),
  };
}

declare function acquireVsCodeApi(): VsCodeApi;

const vscodeApi = acquireVsCodeApi();

interface ItemMatch {
  file: ReviewFile;
  item: ReviewItem;
}

const Navigation = createContext<{ chapters: Chapter[]; onChapter: (chapter: Chapter) => void }>({ chapters: [], onChapter: () => {} });

function usePaneView() {
  const [pane, setPane] = useState<PaneView>(() => ({ selection: null, allFiles: false, chapterFiles: new Set(), screenshots: new Map() }));
  useEffect(() => {
    let saved = vscodeApi.getState?.();
    const listener = ({ data }: MessageEvent<{ type?: string; payload?: DetailsSelection | null; selectionId?: string }>) => {
      if (data.type !== "selection") return;
      const restore = saved;
      if (data.selectionId) saved = undefined;
      setPane((previous) => receiveSelection(previous, data.payload ?? null, data.selectionId, restore));
    };
    window.addEventListener("message", listener);
    vscodeApi.postMessage({ type: "ready", refreshImagesInPlace: true });
    return () => window.removeEventListener("message", listener);
  }, []);
  const { selection, selectionId, allFiles, chapterFiles, screenshots } = pane;
  const save = useCallback(() => {
    if (!selectionId || !selection) return;
    vscodeApi.setState?.({
      selectionId, chapterId: selection.chapter?.id ?? null, allFiles,
      chapterFiles: [...chapterFiles], screenshots: saveScreenshotState(screenshots),
    });
  }, [selectionId, selection, allFiles, chapterFiles, screenshots]);
  useLayoutEffect(save, [save]);
  return { pane, setPane, save };
}

export function App(): React.JSX.Element {
  const { pane, setPane, save } = usePaneView();
  const { selection, allFiles, chapterFiles, screenshots } = pane;
  // The extension checks the images when it opens a chapter. One opened here is news to it.
  const checkImages = () => vscodeApi.postMessage({ type: "checkImages" });
  const open = (next: DetailsSelection) => {
    checkImages();
    setPane((current) => ({
      ...current, selection: next, allFiles: false,
      chapterFiles: !current.allFiles && current.selection?.chapter?.id === next.chapter?.id ? current.chapterFiles : new Set(),
    }));
  };
  const toggleAllFiles = () => {
    if (allFiles) checkImages();
    setPane((current) => ({ ...current, allFiles: !current.allFiles, chapterFiles: new Set() }));
  };
  const toggleChapterFiles = (chapterId: string) => {
    setPane((current) => {
      const chapterFiles = new Set(current.chapterFiles);
      if (chapterFiles.has(chapterId)) {
        chapterFiles.delete(chapterId);
      } else {
        chapterFiles.add(chapterId);
      }
      return { ...current, chapterFiles };
    });
  };

  const images = useLibraryImages(selection?.run.review, (message) => vscodeApi.postMessage(message));

  if (!selection) {
    return <main className="empty"><div className="mark">◇</div><h2>Select a review</h2><p>Generated reviews appear here after an agent publishes them.</p></main>;
  }

  const { run, chapter } = selection;
  const review = run.review;
  const chapters = chapter ? [chapter] : review?.chapters ?? [];
  const items = new Map(run.manifest.files.flatMap((file) => file.items.map((item) => [item.id, { file, item }] as const)));
  const selectedChildren = chapter && review ? childChapters(review.chapters, chapter.id) : [];
  const labels = review ? chapterLabels(review.chapters) : new Map<string, string>();
  return (
    <Navigation.Provider value={{ chapters: review?.chapters ?? [], onChapter: (next) => open({ run, chapter: next }) }}>
    <LibraryImagesContext.Provider value={images}>
    <ScreenshotStateContext.Provider value={screenshots}>
    <SaveScreenshotStateContext.Provider value={save}>
    <ChapterFileViewsContext.Provider value={{ open: chapterFiles, toggle: toggleChapterFiles }}>
    <main key={`${run.summary.runId}:${chapter?.id ?? "overview"}`}>
      <ReviewHeader run={run} chapter={allFiles ? undefined : chapter} allFiles={allFiles} />

      <nav className="review-navigation" aria-label="Review views">
        <button onClick={() => open({ run })}>Review overview</button>
        <button aria-pressed={allFiles} onClick={toggleAllFiles}>{allFiles ? "Return to chapters" : "All review files"}</button>
      </nav>

      <CaptureCoverage manifest={run.manifest} />
      {!allFiles && chapter?.diagram?.trim() && <button onClick={() => vscodeApi.postMessage({ type: "openDiagram", runId: run.summary.runId, chapterId: chapter.id })}>Open chapter diagram</button>}
      {!chapter && !allFiles && review && <DiagramDirectory review={review} onOpen={(chapterId) => vscodeApi.postMessage({ type: "openDiagram", runId: run.summary.runId, ...(chapterId ? { chapterId } : {}) })} />}

      {allFiles ? <FileList matches={[...items.values()]} chapters={review?.chapters ?? []} onChapter={(next) => open({ run, chapter: next })} onOpen={(itemId) => vscodeApi.postMessage({ type: "openItem", runId: run.summary.runId, itemId })} /> : <>

      {!chapter && review && <ReviewPrologue prologue={review.prologue} />}

      {run.summary.status !== "ready" && (
        <section className="waiting"><h3>Awaiting chapter generation</h3><p>Run the <code>$diffpanel-chapters</code> skill and publish its output for this snapshot.</p></section>
      )}

      {chapter && review ? (
        <section className="chapter">
          <p>{chapter.summary}</p>
          <Questions chapter={chapter} />
          {chapter.itemRefs.length > 0 && (
            <ItemList chapterId={chapter.id} itemRefs={chapter.itemRefs} items={items} runId={run.summary.runId} />
          )}
          {selectedChildren.length > 0 && (
            <div className="review-guide">
              <h3>Review guide</h3>
              {selectedChildren.map((child) => (
                <ChapterGuide
                  key={child.id}
                  chapter={child}
                  review={review}
                  labels={labels}
                  items={items}
                  runId={run.summary.runId}
                />
              ))}
            </div>
          )}
        </section>
      ) : chapters.map((current) => (
        <section className="chapter" key={current.id}>
          <div className="chapter-number">Chapter {current.order}</div>
          <h2>{current.title}</h2>
          <p>{current.summary}</p>
          <Questions chapter={current} />
          <ItemList chapterId={current.id} itemRefs={current.itemRefs} items={items} runId={run.summary.runId} />
        </section>
      ))}
      </>}
    </main>
    </ChapterFileViewsContext.Provider>
    </SaveScreenshotStateContext.Provider>
    </ScreenshotStateContext.Provider>
    </LibraryImagesContext.Provider>
    </Navigation.Provider>
  );
}

function ReviewPrologue({ prologue }: Readonly<{ prologue: GeneratedReview["prologue"] }>): React.JSX.Element {
  return <section className="prologue">
    {prologue.motivation && <><h3>Why</h3><p>{prologue.motivation}</p></>}
    {prologue.outcome && <><h3>Outcome</h3><p>{prologue.outcome}</p></>}
    <div className={`complexity complexity-${prologue.complexity.level}`}>
      <strong>{prologue.complexity.level} complexity</strong>
      <span>{prologue.complexity.reasoning}</span>
    </div>
    <h3>Review focus</h3>
    {prologue.focusAreas.map((area) => (
      <article className="focus" key={`${area.type}-${area.title}`}>
        <span className={`severity severity-${area.severity}`}>{area.severity}</span>
        <strong>{area.title}</strong>
        <p>{area.description}</p>
      </article>
    ))}
  </section>;
}

function ReviewHeader({ run, chapter, allFiles }: Readonly<DetailsSelection & { allFiles: boolean }>): React.JSX.Element {
  const title = chapter?.title ?? run.summary.reviewTitle;
  return <header>
    <div className="eyebrow">{run.summary.repositoryName}</div>
    <h1>{allFiles ? "All review files" : title}</h1>
    <div className="metrics">
      {chapter ? <ChapterMetrics run={run} chapter={chapter} /> : <>
        <span>{run.summary.fileCount} files</span>
        <span>{run.summary.itemCount} items</span>
        <span>{run.summary.chapterCount} chapters</span>
        {run.summary.archivedAt && <span>archived</span>}
      </>}
    </div>
  </header>;
}

function ChapterMetrics({ run, chapter }: Readonly<{ run: StoredRun; chapter: Chapter }>): React.JSX.Element {
  const itemRefs = run.review ? chapterItemRefs(run.review.chapters, chapter.id) : [];
  const fileCount = uniqueFileCount(run.manifest.files, itemRefs);
  const subtopicCount = run.review?.chapters.filter(({ parentId }) => parentId === chapter.id).length ?? 0;
  return <>
    <span>{fileCount} {fileCount === 1 ? "file" : "files"}</span>
    <span>{itemRefs.length} {itemRefs.length === 1 ? "item" : "items"}</span>
    {subtopicCount > 0 && <span>{subtopicCount} {subtopicCount === 1 ? "subtopic" : "subtopics"}</span>}
  </>;
}

function ChapterGuide({
  chapter,
  review,
  labels,
  items,
  runId,
}: {
  chapter: Chapter;
  review: GeneratedReview;
  labels: Map<string, string>;
  items: Map<string, ItemMatch>;
  runId: string;
}): React.JSX.Element {
  const children = childChapters(review.chapters, chapter.id);
  const itemRefs = chapterItemRefs(review.chapters, chapter.id);
  return (
    <article className="subtopic">
      <div className="subtopic-heading">
        <div>
          <div className="chapter-number">Step {labels.get(chapter.id) ?? chapter.order}</div>
          <h2>{chapter.title}</h2>
        </div>
        <span className="subtopic-count">{itemRefs.length} {itemRefs.length === 1 ? "item" : "items"}</span>
      </div>
      <p>{chapter.summary}</p>
      <Questions chapter={chapter} />
      {chapter.itemRefs.length > 0 && (
        <details className="review-items">
          <summary>Show {chapter.itemRefs.length} review {chapter.itemRefs.length === 1 ? "item" : "items"}</summary>
          <ItemList chapterId={chapter.id} itemRefs={chapter.itemRefs} items={items} runId={runId} />
        </details>
      )}
      {children.map((child) => (
        <ChapterGuide
          key={child.id}
          chapter={child}
          review={review}
          labels={labels}
          items={items}
          runId={runId}
        />
      ))}
    </article>
  );
}

function Questions({ chapter }: { chapter: Chapter }): React.JSX.Element | null {
  if (chapter.keyChanges.length === 0) return null;
  return (
    <div className="questions">
      <h3>Questions</h3>
      {chapter.keyChanges.map((change) => <p key={change.content}>{change.content}</p>)}
    </div>
  );
}

function ItemList({
  chapterId,
  itemRefs,
  items,
  runId,
}: {
  chapterId?: string;
  itemRefs: string[];
  items: Map<string, ItemMatch>;
  runId: string;
}): React.JSX.Element | null {
  const navigation = useContext(Navigation);
  if (itemRefs.length === 0) return null;
  return <ReviewEvidence visuals={navigation.chapters.find(({ id }) => id === chapterId)?.visuals} key={`${runId}:${chapterId ?? "all"}:${itemRefs.join(",")}`} matches={itemRefs.flatMap((ref) => { const match = items.get(ref); return match ? [match] : []; })} chapters={navigation.chapters} chapterId={chapterId} onChapter={navigation.onChapter} onOpen={(itemId) => vscodeApi.postMessage({ type: "openItem", runId, itemId })} />;
}

const container = document.getElementById("root");
if (container) createRoot(container).render(<App />);
