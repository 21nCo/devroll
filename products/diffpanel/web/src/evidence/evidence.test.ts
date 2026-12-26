import { resolve } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/svelte";
import { compile } from "svelte/compiler";
import { afterEach, describe, expect, it } from "vitest";
import codeSource from "./CodeBlock.svelte?raw";
import diffSource from "./DiffBlock.svelte?raw";
import EvidenceList from "./EvidenceList.svelte";
import { codeLink, diffView, MAX_DIFF_LINES, parseSequence, safeHref, sequenceTranscript, stateTone, type CodeEvidence, type Evidence } from "./model";
import diagramSource from "./SequenceDiagram.svelte?raw";

// Synthetic evidence only: the repository is public.
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const HOSTILE = `<img src=x onerror="alert(1)"><script>alert("x")</script>`;

const code = (extra: Partial<CodeEvidence> = {}): CodeEvidence => ({
  type: "code", repo: "sample-org/sample-repo", path: "src/sample/flag.ts", commit: COMMIT,
  startLine: 10, endLine: 13, excerpt: "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n", focusLines: [11, 12],
  ...extra,
});

const PATCH = [
  "diff --git a/src/sample.ts b/src/sample.ts",
  "--- a/src/sample.ts",
  "+++ b/src/sample.ts",
  "@@ -1,3 +1,3 @@",
  " keep();",
  "-oldCall();",
  "--- a decremented line",
  "+newCall();",
].join("\n");

const DIAGRAM = [
  "sequenceDiagram",
  "title Sample flow",
  "participant Web as Sample web",
  "participant Api",
  "Web->>Api: save decision",
  "Note over Api: src/sample.ts:42",
  "Api--xWeb: conflict",
  "loop retry",
  "Web-->>Api: reload",
  "end",
].join("\n");

function show(evidence: Evidence[]) {
  return render(EvidenceList, { evidence });
}

afterEach(cleanup);

describe("evidence blocks", () => {
  it("renders code at a commit with the line range, the focused lines and a GitHub link", () => {
    const { container } = show([code()]);
    const block = container.querySelector<HTMLElement>('[data-evidence="code"]')!;
    expect(within(block).getByText("src/sample/flag.ts")).toBeTruthy();
    expect(within(block).getByText("L10–L13")).toBeTruthy();
    expect(within(block).getByText("@ 012345678")).toBeTruthy();
    const lines = [...block.querySelectorAll<HTMLElement>(".ln")];
    expect(lines.map((line) => line.querySelector(".num")!.textContent)).toEqual(["10", "11", "12", "13"]);
    expect(lines.map((line) => line.classList.contains("focus"))).toEqual([false, true, true, false]);
    const link = within(block).getByRole("link", { name: /GitHub/ });
    expect(link.getAttribute("href")).toBe(`https://github.com/sample-org/sample-repo/blob/${COMMIT}/src/sample/flag.ts#L10-L13`);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("prefers the code's own URL, names its host, and leaves the link out when there is no GitHub repo", () => {
    expect(codeLink(code({ url: "https://example.test/blob" }))).toEqual({ href: "https://example.test/blob", label: "Source" });
    expect(codeLink(code({ url: "https://github.com/sample-org/sample-repo/blob/x" }))?.label).toBe("GitHub");
    expect(codeLink(code({ repo: "not a repo" }))).toBeUndefined();
    expect(codeLink(code({ repo: undefined }))).toBeUndefined();
    expect(codeLink(code({ path: "src/\ud800.ts" }))).toBeUndefined();
    const { container } = show([code({ repo: undefined })]);
    expect(container.querySelector('[data-evidence="code"] a')).toBeNull();
  });

  it("renders a diff with added, removed, hunk and header lines and their counts", () => {
    const { container } = show([{ type: "diff", path: "src/sample.ts", patch: PATCH, url: "https://example.test/pull/1" }]);
    const block = container.querySelector<HTMLElement>('[data-evidence="diff"]')!;
    expect(within(block).getByText("+1")).toBeTruthy();
    expect(within(block).getByText("−2")).toBeTruthy();
    const kinds = [...block.querySelectorAll<HTMLElement>("pre .ln")].map((line) => [...line.classList].find((name) => name !== "ln"));
    expect(kinds).toEqual(["meta", "meta", "meta", "hunk", "context", "remove", "remove", "add"]);
    expect(within(block).getByRole("link", { name: /Source/ }).getAttribute("href")).toBe("https://example.test/pull/1");
  });

  it("renders a link with its note", () => {
    show([{ type: "link", label: "Sample spec", url: "https://example.test/spec", note: "Section 2" }]);
    expect(screen.getByRole("link", { name: "Sample spec" }).getAttribute("href")).toBe("https://example.test/spec");
    expect(screen.getByText("Section 2")).toBeTruthy();
  });

  it("draws a sequence diagram as SVG with participants, messages, tones, refs and blocks", () => {
    const { container } = show([{ type: "diagram", kind: "sequence", source: DIAGRAM }]);
    const block = container.querySelector<HTMLElement>('[data-evidence="diagram"]')!;
    const svg = block.querySelector("svg")!;
    expect(svg.getAttribute("aria-label")).toBe("Sequence diagram: Sample flow, 2 participants, 3 messages");
    const texts = [...svg.querySelectorAll("text")].map((node) => node.lastChild?.textContent);
    expect(texts).toEqual(["Sample web", "Api", "save decision", "src/sample.ts:42", "conflict", "loop: retry", "reload"]);
    const messages = [...svg.querySelectorAll("line:not(.life):not(.section)")];
    expect(messages.map((line) => line.getAttribute("stroke"))).toEqual(["var(--dp-fg)", "var(--dp-danger)", "var(--dp-muted)"]);
    expect(messages.map((line) => line.getAttribute("stroke-dasharray"))).toEqual([null, "4 3", "4 3"]);
    expect(messages.map((line) => /-(\w+)\)$/.exec(line.getAttribute("marker-end") ?? "")?.[1])).toEqual(["fn", "x", "fm"]);
    expect(svg.querySelectorAll("rect.note")).toHaveLength(1);
    expect(svg.querySelectorAll("line.section")).toHaveLength(2);
    const transcript = document.getElementById(svg.getAttribute("aria-describedby")!)!;
    expect([...transcript.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "Sample web to Api: save decision", "Note over Api: src/sample.ts:42", "Api to Sample web (failed): conflict",
      "loop: retry", "Sample web to Api (reply): reload", "End of block",
    ]);
  });

  it("draws Mermaid's arrow heads: none, open, filled and both ends", () => {
    const { container } = show([{ type: "diagram", kind: "sequence", source: "sequenceDiagram\nA->B: plain\nA-)B: async\nA<<->>B: sync\nB->>B: self" }]);
    const svg = container.querySelector("svg")!;
    const lines = [...svg.querySelectorAll("line:not(.life)")];
    expect(lines.map((line) => line.getAttribute("marker-end")?.replace(/^.*-(\w+)\)$/, "$1") ?? null)).toEqual([null, "on", "fn"]);
    expect(lines.map((line) => line.getAttribute("marker-start") !== null)).toEqual([false, false, true]);
    // The self-message on the last lifeline widens the drawing so its label is not cut off.
    expect(Number(svg.getAttribute("width"))).toBeGreaterThan(16 * 2 + 180 * 2);
  });

  it("shows a diagram it cannot draw as its source text", () => {
    const source = "graph TD\nA-->B";
    const { container } = show([{ type: "diagram", kind: "sequence", source }]);
    const block = container.querySelector<HTMLElement>('[data-evidence="diagram"]')!;
    expect(block.querySelector("svg")).toBeNull();
    expect(block.querySelector("pre")!.textContent).toBe(source);
  });

  it("lists Linear issues with key, title, state, team and project, each linking out", () => {
    const { container } = show([{ type: "issues", issues: [
      { identifier: "SAMPLE-1", title: "Sample first issue", url: "https://example.test/SAMPLE-1", state: "In Progress", team: "Sample team", project: "Sample project" },
      { identifier: "SAMPLE-2", title: "Sample second issue", url: "https://example.test/SAMPLE-2", state: "Done", team: "Sample team" },
    ] }]);
    const rows = [...container.querySelectorAll<HTMLElement>('[data-evidence="issues"] li')];
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByRole("link", { name: "SAMPLE-1" }).getAttribute("href")).toBe("https://example.test/SAMPLE-1");
    expect(within(rows[0]!).getByText("Sample first issue")).toBeTruthy();
    expect(rows[0]!.textContent).toContain("Sample team · Sample project");
    expect(within(rows[0]!).getByText("In Progress").className).toContain("info");
    expect(within(rows[1]!).getByText("Done").className).toContain("ok");
    expect(rows[1]!.textContent).not.toContain("·");
  });

  it("renders HTML and script in labels, lines and patches as text", () => {
    const { container } = show([
      code({ path: `src/${HOSTILE}.ts`, excerpt: `${HOSTILE}\nplain();`, startLine: 1, endLine: 2, focusLines: [1] }),
      { type: "diff", path: HOSTILE, patch: `@@ -1 +1 @@\n-${HOSTILE}\n+${HOSTILE}` },
      { type: "link", label: HOSTILE, url: "https://example.test/x", note: HOSTILE },
      { type: "diagram", kind: "sequence", source: `sequenceDiagram\nparticipant A as ${HOSTILE}\nA->>A: ${HOSTILE}` },
      { type: "issues", issues: [{ identifier: HOSTILE, title: HOSTILE, url: "https://example.test/i", state: HOSTILE, team: HOSTILE, project: HOSTILE }] },
    ]);
    expect(container.querySelector("img, script, iframe")).toBeNull();
    expect(container.querySelectorAll("[onerror]")).toHaveLength(0);
    for (const kind of ["code", "diff", "link", "issues"]) {
      expect(container.querySelector(`[data-evidence="${kind}"]`)!.textContent).toContain(HOSTILE);
    }
    expect(container.querySelector('[data-evidence="diagram"] svg title')!.textContent).toBe(HOSTILE);
  });

  it("drops links that are not http or https", () => {
    expect(safeHref("javascript:alert(1)")).toBeUndefined();
    expect(safeHref("data:text/html,hi")).toBeUndefined();
    expect(safeHref("not a url")).toBeUndefined();
    show([{ type: "link", label: "Sample unsafe", url: "javascript:alert(1)" }]);
    expect(screen.queryByRole("link", { name: "Sample unsafe" })).toBeNull();
    expect(screen.getByText("Sample unsafe")).toBeTruthy();
  });

  it("keeps long code and diffs inside a scrolling block and caps the drawn diff", () => {
    const long = `${"x".repeat(2000)}\n`;
    const patch = ["@@ -1,1 +1,600 @@", ...Array.from({ length: 600 }, (_, index) => `+line ${index}`)].join("\n");
    const { container } = show([
      code({ excerpt: long.repeat(4), startLine: 1, endLine: 4, focusLines: [] }),
      { type: "diff", path: "src/long.ts", patch, url: "https://example.test/pull/2" },
    ]);
    for (const kind of ["code", "diff"]) {
      const block = container.querySelector<HTMLElement>(`[data-evidence="${kind}"]`)!;
      expect(block.classList.contains("block")).toBe(true);
      expect(block.querySelector("pre.lines")).toBeTruthy();
    }
    const diff = container.querySelector<HTMLElement>('[data-evidence="diff"]')!;
    expect(diff.querySelectorAll("pre .ln:not(.more)")).toHaveLength(MAX_DIFF_LINES);
    expect(diff.querySelector(".more")!.textContent).toBe("… 201 more lines in the source");
    expect(within(diff).getByText("+600")).toBeTruthy();
  });

  it("renders nothing for an empty evidence list", () => {
    const { container } = show([]);
    expect(container.querySelector("section")).toBeNull();
  });
});

describe("evidence block edge cases", () => {
  it("decodes Mermaid message entities and exposes full labels in a native disclosure", () => {
    const tail = " with a label too long to fit between adjacent lifelines";
    const message = `Save#59; #quot;retry#quot; #infin; #lt;b#gt; #notreal;${tail}`;
    const decoded = `Save; "retry" ∞ <b> #notreal;${tail}`;
    const { container } = show([{ type: "diagram", kind: "sequence", source: `sequenceDiagram\nA->>B: ${message}` }]);
    const label = container.querySelector("svg .msg")!;
    expect(label.querySelector("title")?.textContent).toBe(decoded);
    expect(label.lastChild?.textContent).toMatch(/^Save; "retry" ∞ .*…$/);
    expect(container.querySelector("b")).toBeNull();
    const details = container.querySelector("details")!;
    const summary = within(details).getByText("Show as text");
    expect(summary.tagName).toBe("SUMMARY");
    summary.focus();
    expect(document.activeElement).toBe(summary);
    expect(details.open).toBe(false);
    summary.click();
    expect(details.open).toBe(true);
    expect(within(details).getByRole("listitem").textContent).toBe(`A to B: ${decoded}`);
    summary.click();
    expect(details.open).toBe(false);
  });

  it("draws bidirectional self-messages and positions notes on their declared side", () => {
    const wideNote = "確認待機応答処理完了";
    const { container } = show([{
      type: "diagram", kind: "sequence",
      source: `sequenceDiagram\nA<<->>A: exchange\nNote left of A: ${wideNote}\nNote right of A: after`,
    }]);
    const arrow = container.querySelector("svg > path")!;
    expect(arrow.getAttribute("marker-start")).toMatch(/-fn\)$/);
    expect(arrow.getAttribute("marker-end")).toMatch(/-fn\)$/);
    const actor = Number(container.querySelector(".actor-text")!.getAttribute("x"));
    const [left, right] = [...container.querySelectorAll(".side-note")]
      .map((note) => Number(note.getAttribute("x")) + Number(note.getAttribute("width")) / 2);
    expect(left).toBeLessThan(actor);
    expect(right).toBeGreaterThan(actor);
    const stylesheet = document.createElement("style");
    stylesheet.textContent = compile(diagramSource, { filename: resolve("src/evidence/SequenceDiagram.svelte") }).css?.code ?? "";
    container.append(stylesheet);
    const clipped = within(container.querySelector(".side-note")!).getByText(wideNote);
    const style = getComputedStyle(clipped);
    expect(style.overflow).toBe("hidden");
    expect(style.textOverflow).toBe("ellipsis");
    expect(clipped.getAttribute("title")).toBe(wideNote);
    expect(screen.getByText(`Note left of A: ${wideNote}`)).toBeTruthy();
    expect(screen.getByText("Note right of A: after")).toBeTruthy();
  });

  it("decodes entities in diagram titles, participant names, and transcript rows", () => {
    const source = [
      "sequenceDiagram", "title Save#59; retry", "accTitle: #quot;Sample#quot;", "accDescr: Check#59; retry",
      "participant A as UI #amp; app", "Note over A: First#59; next", "loop Step #35;1", "A->>B: ok", "end",
    ].join("\n");
    const { container } = show([{ type: "diagram", kind: "sequence", source }]);
    const svg = screen.getByRole("img", { name: /^Sequence diagram: "Sample",/ });
    expect(within(svg).getByText("UI & app", { selector: "text" })).toBeTruthy();
    expect(screen.getByText("Save; retry")).toBeTruthy();
    expect(container.querySelector("details li")?.textContent).toBe("Check; retry");
    expect(screen.getByText("Note over UI & app: First; next")).toBeTruthy();
    expect(screen.getByText("loop: Step #1", { selector: "li" })).toBeTruthy();
  });

  it("sizes the code and diff wrappers to their longest lines, including focused rows", () => {
    const long = "sample text ".repeat(100);
    const { container } = show([
      code({ excerpt: long, startLine: 11, endLine: 11, focusLines: [11] }),
      { type: "diff", path: "src/sample.ts", patch: `@@ -1 +1 @@\n-${long}\n+${long}!` },
    ]);
    // Vitest's jsdom runner doesn't load the components' CSS imports by default.
    const stylesheet = document.createElement("style");
    stylesheet.textContent = [
      compile(codeSource, { filename: resolve("src/evidence/CodeBlock.svelte") }).css?.code,
      compile(diffSource, { filename: resolve("src/evidence/DiffBlock.svelte") }).css?.code,
    ].join("\n");
    container.append(stylesheet);
    const wrappers = [...container.querySelectorAll("pre code")];
    expect(wrappers).toHaveLength(2);
    for (const wrapper of wrappers) {
      const style = getComputedStyle(wrapper);
      expect(style.display).toBe("block");
      expect(style.width).toBe("max-content");
      expect(style.minWidth).toBe("100%");
    }
    expect(wrappers[0]!.querySelector(".ln.focus")).toBeTruthy();
    const diff = container.querySelector('[data-evidence="diff"]')!;
    expect(getComputedStyle(diff.querySelector(".head .add")!).fontWeight).toBe("600");
    expect(getComputedStyle(diff.querySelector(".ln.add")!).fontWeight).not.toBe("600");
  });

  it("renders code rows whose line numbers are outside the safe integer range", () => {
    const { container } = show([code({
      excerpt: "first\nsecond\nthird", startLine: Number.MAX_SAFE_INTEGER, endLine: Number.MAX_SAFE_INTEGER + 1,
    })]);
    expect([...container.querySelectorAll(".ln")].map((line) => line.lastChild?.textContent?.trim()))
      .toEqual(["first", "second", "third"]);
  });

  it("gives the issue list a named keyboard scroll region", () => {
    show([{ type: "issues", issues: [{
      identifier: "SAMPLE-1", title: "Sample issue", url: "https://example.test/i", state: "Done", team: "Sample team",
    }] }]);
    const region = screen.getByRole("region", { name: "Linear issues" });
    expect(region.tabIndex).toBe(0);
    expect(within(region).getByRole("list")).toBeTruthy();
  });

  it.each([
    ["only GitHub links", ["https://github.com/sample/repo/issues/1", "https://github.com/sample/repo/issues/2"], "GitHub issues"],
    ["one link elsewhere", ["https://github.com/sample/repo/issues/1", "https://example.test/SAMPLE-1"], "Linear issues"],
    ["a host that only contains the name", ["https://github.com.example.test/sample/repo/issues/1"], "Linear issues"],
    ["no issues", [], "Linear issues"],
  ])("heads a list with %s", (_name, urls, title) => {
    const { container } = show([{ type: "issues", issues: urls.map((url, index) => ({
      identifier: `#${index}`, title: `Sample issue ${index}`, url, state: "Open", team: "Sample team",
    })) }]);
    expect(container.querySelector('[data-evidence="issues"] .eyebrow')!.textContent).toBe(title);
    expect(screen.queryAllByRole("region", { name: /issues/ }).map((region) => region.getAttribute("aria-label"))).toEqual(urls.length ? [title] : []);
  });
});

describe("evidence model", () => {
  it("reads Mermaid sequence messages, implicit participants and blocks", () => {
    const parsed = parseSequence("sequenceDiagram\n  autonumber\n  a-b->>c: one: two\n  alt ok\n  c-)a-b: three\n  else no\n  c--xa-b: four\n  end\n");
    expect(parsed?.participants.map((entry) => entry.id)).toEqual(["a-b", "c"]);
    expect(parsed?.rows).toEqual([
      { kind: "message", from: 0, to: 1, text: "one: two", tone: "neutral", dashed: false, head: "filled" },
      { kind: "section", text: "alt: ok", end: false },
      { kind: "message", from: 1, to: 0, text: "three", tone: "neutral", dashed: false, head: "open" },
      { kind: "section", text: "else: no", end: false },
      { kind: "message", from: 1, to: 0, text: "four", tone: "danger", dashed: true, head: "cross" },
      { kind: "section", text: "end", end: true },
    ]);
  });

  it("keeps hyphens and arrow letters inside ids", () => {
    const parsed = parseSequence("sequenceDiagram\nsvc-xray->>api: call\nA-->>B: reply\nA<<-->>B: sync\nA--xB: lost");
    expect(parsed?.participants.map((entry) => entry.id)).toEqual(["svc-xray", "api", "A", "B"]);
    expect(parsed?.rows.map((row) => row.kind === "message" && [row.from, row.to, row.head])).toEqual([
      [0, 1, "filled"], [2, 3, "filled"], [2, 3, "both"], [2, 3, "cross"],
    ]);
  });

  it("reads critical, option, par_over, rect and accessibility lines without drawing a divider for rect", () => {
    const parsed = parseSequence("sequenceDiagram\naccTitle: Sample\ncritical connect\nA->>B: open\noption timeout\nA->>B: retry\nend\nrect rgb(0, 0, 0)\npar_over both\nA->>B: x\nend\nend");
    expect(parsed?.rows.filter((row) => row.kind === "section").map((row) => row.kind === "section" && row.text))
      .toEqual(["critical: connect", "option: timeout", "end", "par_over: both", "end"]);
    expect(sequenceTranscript(parsed!)).toContain("A to B: retry");
  });

  it("refuses sources it cannot draw", () => {
    expect(parseSequence("flowchart LR\nA-->B")).toBeNull();
    expect(parseSequence("sequenceDiagram\nthis is not a message")).toBeNull();
    expect(parseSequence("sequenceDiagram")).toBeNull();
    expect(parseSequence('sequenceDiagram\nparticipant DB@{ "type": "database" } as Store\nUI->>DB: Query')).toBeNull();
  });

  it("treats '---' inside a hunk as a removed line and outside as a header", () => {
    const view = diffView("--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- y\n+++ z\n same");
    expect(view.lines.map((line) => line.kind)).toEqual(["meta", "meta", "hunk", "remove", "add", "context"]);
    expect([view.additions, view.removals]).toEqual([1, 1]);
  });

  it("reads the next file's headers once a hunk's line counts are used up", () => {
    const view = diffView("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-c\n+d");
    expect(view.lines.map((line) => line.kind)).toEqual(["meta", "meta", "hunk", "remove", "add", "meta", "meta", "hunk", "remove", "add"]);
    expect([view.additions, view.removals]).toEqual([2, 2]);
  });

  it("does not count commit-message lines outside hunks, and needs a +++ line to read --- as a header", () => {
    const formatPatch = diffView("Subject: sample\n\n- first bullet\n- second bullet\n---\n src/x.ts | 1 +\n\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b");
    expect([formatPatch.additions, formatPatch.removals]).toEqual([1, 1]);
    const excerpt = diffView("--- comment\n+new comment");
    expect(excerpt.lines.map((line) => line.kind)).toEqual(["remove", "add"]);
    const carriage = diffView("@@ -1 +1 @@\n-before\r-still before\n+after");
    expect(carriage.lines).toHaveLength(3);
    expect(carriage.removals).toBe(1);
  });

  it("reads block labels, semicolon statements and accessibility lines, and refuses lifecycle and central connections", () => {
    const parsed = parseSequence("sequenceDiagram\naccTitle: Sample title\naccDescr: Sample description\nloop Retry UI->>API: on timeout\nUI->>API: request; API-->>UI: response\nend\nA<<-->>B: sync");
    expect(parsed?.accessibleTitle).toBe("Sample title");
    expect(sequenceTranscript(parsed!)).toEqual([
      "Sample description", "loop: Retry UI->>API: on timeout", "UI to API: request", "API to UI (reply): response",
      "End of block", "A and B exchange: sync",
    ]);
    expect(parseSequence("sequenceDiagram\nUI->>()API: connect")).toBeNull();
    expect(parseSequence("sequenceDiagram\ncreate participant Worker as Sample worker\nA->>Worker: start")).toBeNull();
    expect(parseSequence("sequenceDiagram\nA->>B: go\ndestroy B")).toBeNull();
  });

  it("keeps counting changes after a hunk whose counts are too small", () => {
    const view = diffView("@@ -1,2 +1,2 @@\n-a\n+b\n c\n-d\n+e");
    expect(view.lines.map((line) => line.kind)).toEqual(["hunk", "remove", "add", "context", "remove", "add"]);
    expect([view.additions, view.removals]).toEqual([2, 2]);
    const signed = diffView("@@ -1 +1 @@\n-a\n+b\n-- \n2.43.0");
    expect([signed.additions, signed.removals]).toEqual([1, 1]);
  });

  it("does not split comments or entity codes on semicolons", () => {
    const parsed = parseSequence("sequenceDiagram\n%% retries; A--xB: give up\nA->>B: Save#59; then retry");
    expect(parsed?.rows).toEqual([{ kind: "message", from: 0, to: 1, text: "Save#59; then retry", tone: "neutral", dashed: false, head: "filled" }]);
  });

  it("tones issue states by whole words, leaving negated states plain", () => {
    expect(["Done", "In Progress", "Canceled", "Blocked", "Backlog", "Incomplete", "Not done", "Not started"].map(stateTone))
      .toEqual(["ok", "info", "danger", "warn", "", "", "", ""]);
  });
});

describe("evidence model edge cases", () => {
  it("keeps arrow-like labels within silent blocks and accepts keyword-prefixed ids", () => {
    const parsed = parseSequence([
      "sequenceDiagram", "opt fallback", "box Web->>API: owners", "participant opt-in", "end",
      "rect Web->>API: scope", "opt-in->>alt-service: retry", "end",
      "alt-service->>break-glass: forward", "box-ops->>rect-svc: log", "end",
    ].join("\n"));
    expect(parsed?.participants.map(({ id }) => id)).toEqual(["opt-in", "alt-service", "break-glass", "box-ops", "rect-svc"]);
    expect(sequenceTranscript(parsed!)).toEqual([
      "opt: fallback", "opt-in to alt-service: retry", "alt-service to break-glass: forward",
      "box-ops to rect-svc: log", "End of block",
    ]);
  });

  it("prefers known participants when an id includes part of a failure arrow", () => {
    const parsed = parseSequence("sequenceDiagram\nparticipant svc-xray\nparticipant API\nsvc-xray-xAPI: failed");
    expect(sequenceTranscript(parsed!)).toEqual(["svc-xray to API (failed): failed"]);
  });

  it("keeps a dashed cross arrow when the short reading also names declared participants", () => {
    const parsed = parseSequence("sequenceDiagram\nparticipant A-\nparticipant B\nA--xB: lost");
    expect(parsed?.rows[0]).toMatchObject({ head: "cross", dashed: true });
    expect(sequenceTranscript(parsed!)).toEqual(["A to B (failed): lost"]);
  });

  it("limits diagram source, statement, participant, and row sizes", () => {
    const source = (statements: string[]) => ["sequenceDiagram", ...statements].join("\n");
    expect(parseSequence(source([`%% ${"x".repeat(20_000)}`, "A->>B: hi"]))).toBeNull();
    expect(parseSequence(source([`A${"-x".repeat(501)}B: hi`]))).toBeNull();
    expect(parseSequence(source(Array.from({ length: 12 }, (_, i) => `A->>B${i}: hi`)))).toBeNull();
    expect(parseSequence(source(Array(201).fill("A->>B: hi")))).toBeNull();
    expect(parseSequence(source(Array(200).fill("A->>B: hi")))?.rows).toHaveLength(200);
  });

  it("normalizes GitHub link paths and omits links for paths that escape the repo", () => {
    expect(codeLink(code({ path: "src/./sample/../sample file.ts" }))?.href)
      .toBe(`https://github.com/sample-org/sample-repo/blob/${COMMIT}/src/sample%20file.ts#L10-L13`);
    expect(codeLink(code({ path: "src/../../outside.ts" }))).toBeUndefined();
  });

  it("draws a hunkless format-patch without commit-message bullets, separator, or signature", () => {
    const patch = [
      `From ${COMMIT} Mon Sep 17 00:00:00 2001`, "Subject: [PATCH] Make sample executable", "",
      "- first bullet", "- second bullet", "---", " mode change 100644 => 100755 sample.ts", "",
      "diff --git a/sample.ts b/sample.ts", "old mode 100644", "new mode 100755",
      "-- ", "2.54.0 (Apple Git-157)", "", "",
    ].join("\n");
    const view = diffView(patch);
    expect([view.additions, view.removals, view.hidden]).toEqual([0, 0, 0]);
    expect(view.lines.map(({ text }) => text)).toEqual([
      "diff --git a/sample.ts b/sample.ts", "old mode 100644", "new mode 100755",
    ]);
  });

  it("does not count a blank signature footer in a hunkless format-patch", () => {
    const patch = [
      `From ${COMMIT} Mon Sep 17 00:00:00 2001`, "Subject: [PATCH] Make sample executable", "",
      "diff --git a/sample.ts b/sample.ts", "old mode 100644", "new mode 100755", "-- ", "", "",
    ].join("\n");
    const view = diffView(patch);
    expect([view.additions, view.removals, view.hidden]).toEqual([0, 0, 0]);
    expect(view.lines.map(({ text }) => text)).toEqual([
      "diff --git a/sample.ts b/sample.ts", "old mode 100644", "new mode 100755",
    ]);
  });

  it("skips the preamble before applying the display limit and excludes fake hunk headers", () => {
    const patch = [
      `From ${COMMIT} Mon Sep 17 00:00:00 2001`, "Subject: [PATCH] Update sample", "",
      ...Array(MAX_DIFF_LINES).fill("preamble"), "@@ -1 +1 @@", "- bullet", "",
      "diff --git a/sample.ts b/sample.ts", "--- a/sample.ts", "+++ b/sample.ts", "@@ -1 +1 @@", "-old", "+new",
      "-- ", "2.43.0",
    ].join("\n");
    const view = diffView(patch, 4);
    expect([view.additions, view.removals, view.hidden]).toEqual([1, 1, 2]);
    expect(view.lines.map(({ kind }) => kind)).toEqual(["meta", "meta", "meta", "hunk"]);
    expect(view.lines[0]?.text).toBe("diff --git a/sample.ts b/sample.ts");
  });

  it("counts a dash-only deletion beyond a short hunk header", () => {
    const view = diffView("@@ -1 +1 @@\n-old\n+new\n--");
    expect(view.lines.at(-1)).toEqual({ kind: "remove", text: "--" });
    expect([view.additions, view.removals]).toEqual([1, 2]);
  });

  it("omits default and custom signatures and message preambles from concatenated format-patches", () => {
    const first = [
      `From ${COMMIT} Mon Sep 17 00:00:00 2001`, "Subject: [PATCH 1/2] First", "",
      "diff --git a/sample.ts b/sample.ts", "@@ -1 +1 @@", "-old", "+middle", "-- ", "diff review team", "",
    ];
    const second = [
      `From ${"0".repeat(40)} Mon Sep 17 00:00:00 2001`, "Subject: [PATCH 2/2] Second", "", "- bullet",
      "diff --git a/sample.ts b/sample.ts", "@@ -1 +1 @@", "-middle", "+new", "-- ", "2.45.GIT", "", "",
    ];
    const view = diffView([...first, ...second].join("\n"));
    expect([view.additions, view.removals, view.hidden]).toEqual([2, 2, 0]);
    expect(view.lines.map(({ text }) => text)).toEqual([
      "diff --git a/sample.ts b/sample.ts", "@@ -1 +1 @@", "-old", "+middle",
      "diff --git a/sample.ts b/sample.ts", "@@ -1 +1 @@", "-middle", "+new",
    ]);
  });

  it("renders every edit in a Subject-prefixed excerpt with header-like edits in a later hunk", () => {
    const view = diffView("Subject: sample\n\n@@ -1 +1 @@\n-a\n+b\n@@ -10 +10 @@\n--- old\n+++ new");
    expect(view.lines.map(({ kind }) => kind)).toEqual([
      "meta", "meta", "hunk", "remove", "add", "hunk", "remove", "add",
    ]);
    expect(view.lines.slice(-2)).toEqual([{ kind: "remove", text: "--- old" }, { kind: "add", text: "+++ new" }]);
    expect([view.additions, view.removals]).toEqual([2, 2]);
  });

  it("renders header-like edits after unprefixed blank context in a Subject-prefixed excerpt", () => {
    // Git's diff.suppressBlankEmpty option emits a blank context row without its space prefix.
    const view = diffView("Subject: sample\n\n@@ -1,2 +1,2 @@\n\n--- old\n+++ new");
    expect(view.lines.map(({ kind }) => kind)).toEqual(["meta", "meta", "hunk", "context", "remove", "add"]);
    expect([view.additions, view.removals]).toEqual([1, 1]);
  });

  it("keeps edits that follow a dash-space separator in a Subject-prefixed excerpt", () => {
    const view = diffView("Subject: sample\n\n@@ -1 +1 @@\n-a\n+b\n-- \n+tail");
    expect(view.lines.slice(-2)).toEqual([{ kind: "meta", text: "-- " }, { kind: "add", text: "+tail" }]);
    expect([view.additions, view.removals]).toEqual([2, 1]);
  });

  describe("Subject-only excerpts and mail boundaries", () => {
    const ENVELOPE = `From ${COMMIT} Mon Sep 17 00:00:00 2001`;
    const FILE = ["--- a/f", "+++ b/f"];
    const EDIT = ["@@ -1 +1 @@", "-a", "+b"];
    const EDIT_KINDS = ["meta", "meta", "hunk", "remove", "add"];
    const meta = (count: number) => Array<string>(count).fill("meta");
    const read = (...patch: string[]) => {
      const view = diffView(patch.join("\n"));
      return { kinds: view.lines.map(({ kind }) => kind), texts: view.lines.map(({ text }) => text), counts: [view.additions, view.removals] };
    };

    it("keeps an envelope-like line in the message from splitting the excerpt", () => {
      const patch = ["Subject: sample", "", "- bullet", ENVELOPE, ...FILE, ...EDIT];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(4), ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
    });

    it("still splits a Subject-prefixed first message from the real mail after it", () => {
      const next = [ENVELOPE, "From: Sample <sample@example.test>", "Subject: next", "", "- bullet", ...FILE, ...EDIT];
      const view = read("Subject: sample", "", ...FILE, ...EDIT, "", ...next);
      expect(view.kinds).toEqual([...meta(2), ...EDIT_KINDS, "context", ...EDIT_KINDS]);
      expect(view.counts).toEqual([2, 2]);
      const cover = read("Subject: cover", "", "Intro", ...next);
      expect(cover.texts).toEqual(["Subject: cover", "", "Intro", ...FILE, ...EDIT]);
      expect(cover.counts).toEqual([1, 1]);
    });

    it.each([
      ["a MIME header", ["MIME-Version: 1.0"]],
      ["a folded header", ["X-Sample: one", " two", "Content-Type: text/plain"]],
    ])("splits at a mail envelope followed by %s before From and Subject", (_name, headers) => {
      const next = [ENVELOPE, ...headers, "From: Sample <sample@example.test>", "Subject: next", "", "- bullet", ...FILE, ...EDIT];
      const view = read("Subject: cover", "", "Intro", ...next);
      expect(view.texts).toEqual(["Subject: cover", "", "Intro", ...FILE, ...EDIT]);
      expect(view.kinds).toEqual([...["context", "context", "context"], ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
    });

    it("keeps an envelope-like line followed by a labelled message line from splitting the excerpt", () => {
      const patch = ["Subject: sample", "", "- bullet", ENVELOPE, "Note: quoted above", "", ...FILE, ...EDIT];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(6), ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
    });

    it.each([
      ["a blank line", [""]],
      ["prose", ["is where the old file broke.", ""]],
      ["prose and a bullet", ["is where the old file broke:", "- bullet"]],
      ["another quoted header", ["", "@@ -20,3 +20,3 @@", ""]],
    ])("reads the real file headers after a quoted hunk header and %s", (_name, between) => {
      const patch = ["Subject: sample", "", "@@ -12,3 +12,3 @@", ...between, ...FILE, "@@ -7 +7 @@", "-a", "+b"];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(3 + between.length), ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
      expect(diffView(patch.join("\n"), MAX_DIFF_LINES, "f").openLine).toBe(7);
    });

    it("keeps header-like edits that complete a hunk after an earlier header and message text", () => {
      const patch = ["Subject: sample", "", "@@ -12,3 +12,3 @@", "example location", "@@ -1,2 +1,2 @@", "-a", "+b", "--- old", "+++ new", "@@ -10 +10 @@", "-c", "+d"];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(2), "hunk", "context", "hunk", "remove", "add", "remove", "add", "hunk", "remove", "add"]);
      expect(view.counts).toEqual([3, 3]);
    });

    it.each([
      ["with text of its own", ["@@ -20,3 +20,3 @@", "- bullet", "more text"]],
      ["with only a bullet", ["@@ -20,3 +20,3 @@", "- bullet", ""]],
    ])("reads the real file headers after message text and a second quoted header %s", (_name, second) => {
      const patch = ["Subject: sample", "", "@@ -12,3 +12,3 @@", "example location", ...second, ...FILE, ...EDIT];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(7), ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
    });

    it("keeps header-like edits that complete a hunk before the next hunk", () => {
      const view = read("Subject: sample", "", "@@ -1,2 +1,2 @@", "", "--- old", "+++ new", "@@ -10 +10 @@", "-a", "+b");
      expect(view.kinds).toEqual(["meta", "meta", "hunk", "context", "remove", "add", "hunk", "remove", "add"]);
      expect(view.counts).toEqual([2, 2]);
    });

    it.each([
      ["before header-like edits", ["@@ -1,2 +1 @@", "---", "--- old", "+++ new"], ["hunk", "remove", "remove", "add"], [2, 3]],
      ["between context rows", ["@@ -5,3 +5,2 @@", " a", "---", " b", ...FILE], ["hunk", "context", "remove", "context", "meta", "meta"], [1, 2]],
      ["among other edits", ["@@ -1,3 +1,2 @@", "-a", "---", "+b", "--- old", "+++ new"], ["hunk", "remove", "remove", "add", "remove", "add"], [3, 4]],
      ["before a blank line", ["@@ -1 +0,0 @@", "---", "", ...FILE], ["hunk", "remove", "context", "meta", "meta"], [1, 2]],
      ["before a diff line", ["@@ -1 +0,0 @@", "---", "diff -ru a/f b/f", ...FILE], ["hunk", "remove", "meta", "meta", "meta"], [1, 2]],
      ["before a row like a file summary total", ["@@ -4,2 +4 @@", "---", " 1 file changed", ...FILE], ["hunk", "remove", "context", "meta", "meta"], [1, 2]],
      ["before a row like a full summary total", ["@@ -4,3 +4,2 @@", "---", " 1 file changed, 1 insertion(+)", "", ...FILE], ["hunk", "remove", "context", "context", "meta", "meta"], [1, 2]],
      ["before rows like a file summary", ["@@ -4,3 +4,2 @@", "---", " f | 2 +-", " 1 file changed, 1 insertion(+), 1 deletion(-)", ...FILE], ["hunk", "remove", "context", "context", "meta", "meta"], [1, 2]],
      ["in two hunks", ["@@ -1 +0,0 @@", "---", "@@ -5 +3,0 @@", "---", ...FILE], ["hunk", "remove", "hunk", "remove", "meta", "meta"], [1, 3]],
    ])("counts a deleted '--' line that fits a first hunk without file headers, %s", (_name, body, kinds, counts) => {
      const patch = ["Subject: sample", "", ...body, "@@ -10 +9 @@", "-a", "+b"];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(2), ...kinds, "hunk", "remove", "add"]);
      expect(view.counts).toEqual(counts);
    });

    it.each(["@@ -12,3 +12,3 @@", "@@ -12,6 +12,5 @@", "@@ -12,5 +12,4 @@"])("reads the mail separator and file summary after a quoted %s as message text", (quoted) => {
      const patch = ["Subject: sample", "", quoted, "", "---", " f | 2 +-", " 1 file changed, 1 insertion(+), 1 deletion(-)", "", ...FILE, ...EDIT];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(8), ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
    });

    it.each([
      " ordinary source context",
      " create a widget",
      " rename the field (soon)",
    ])("counts a deleted '--' line when the row after summary-like context is the source text '%s'", (source) => {
      const patch = [
        "Subject: sample", "", "@@ -4,5 +4,4 @@", "---", " f | 2 +-", " 1 file changed, 1 insertion(+), 1 deletion(-)", source, "",
        ...FILE, "@@ -10 +10 @@", "-a", "+b",
      ];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(2), "hunk", "remove", "context", "context", "context", "context", ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 2]);
      expect(diffView(patch.join("\n")).openLine).toBe(4);
    });

    it.each([
      " create mode 100644 f",
      " delete mode 100755 f",
      " mode change 100644 => 100755 f",
      " mode change 100644 => 100755",
      " rename {old => new}/f (90%)",
      " copy e => f (100%)",
      " rewrite f (75%)",
      // Pasted trailing whitespace does not stop a row from counting.
      " rename {old => new}/f (90%)  ",
      " copy e => f (100%)\t",
      " rewrite f (75%) \t",
    ])("reads a file summary with Git's '%s' row after a quoted hunk header as message text", (summary) => {
      const patch = [
        "Subject: sample", "", "@@ -12,6 +12,5 @@", "", "---", " f | 2 +-", " 1 file changed, 1 insertion(+), 1 deletion(-)", summary, "",
        ...FILE, ...EDIT,
      ];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(9), ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
    });

    it("keeps an envelope-like line above a 'diff --git' line from splitting the excerpt", () => {
      const file = ["diff --git a/f b/f", ...FILE, "@@ -7 +7 @@", "-a", "+b"];
      const message = ["Subject: sample", "", "- bullet"];
      const patch = [...message, ENVELOPE, ...file];
      const view = read(...patch);
      expect(view.texts).toEqual(file);
      expect(view.kinds).toEqual(["meta", ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
      expect(diffView(patch.join("\n"), MAX_DIFF_LINES, "f")).toEqual(diffView([...message, ...file].join("\n"), MAX_DIFF_LINES, "f"));
      expect(diffView(patch.join("\n"), MAX_DIFF_LINES, "f").openLine).toBe(7);
      // A following message with its own mail headers still starts a new patch.
      const next = read("Subject: cover", "", "Intro", ENVELOPE, "From: Sample <sample@example.test>", "Subject: next", "", "- bullet", ...file);
      expect(next.texts).toEqual(["Subject: cover", "", "Intro", ...file]);
      expect(next.counts).toEqual([1, 1]);
    });

    it.each([
      ["a tab", ["From:\tSample <sample@example.test>", "Subject:\t[PATCH] next"]],
      ["the value directly", ["From:Sample <sample@example.test>", "Subject:[PATCH] next"]],
      ["the value directly, below a MIME header", ["MIME-Version:1.0", "From:Sample <sample@example.test>"]],
    ])("splits at a mail envelope whose header colons are followed by %s", (_name, headers) => {
      const view = read("Subject: cover", "", "Intro", ENVELOPE, ...headers, "", "- bullet", ...FILE, ...EDIT);
      expect(view.texts).toEqual(["Subject: cover", "", "Intro", ...FILE, ...EDIT]);
      expect(view.kinds).toEqual(["context", "context", "context", ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
    });

    it.each([
      ["no old rows and a bullet", "@@ -1,0 +7 @@", ["- bullet", ""]],
      ["no new rows and an added line", "@@ -7 +1,0 @@", ["+ bullet", ""]],
      ["one old row and two bullets", "@@ -7 +7 @@", ["- bullet", "- bullet", ""]],
      ["no old rows, a bullet and an index line", "@@ -1,0 +7 @@", ["- bullet", "", "Index: f"]],
    ])("reads a quoted hunk header with %s as message text", (_name, quoted, between) => {
      const patch = ["Subject: sample", "", quoted, ...between, ...FILE, ...EDIT];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(3 + between.length), ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
    });

    it("keeps edits that fit a first hunk without file headers before the next file", () => {
      const view = read("Subject: sample", "", "@@ -1,0 +7 @@", "+x", ...FILE, ...EDIT);
      expect(view.kinds).toEqual([...meta(2), "hunk", "add", ...EDIT_KINDS]);
      expect(view.counts).toEqual([2, 1]);
    });

    it("reads real file headers that would complete a second quoted hunk header as file headers", () => {
      const patch = [
        "Subject: sample", "", "@@ -12,3 +12,3 @@", "example location", "@@ -20,3 +20,2 @@", "- bullet", "",
        ...FILE, "@@ -10 +10 @@", "-a", "+b",
      ];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(7), ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
      expect(diffView(patch.join("\n")).openLine).toBe(10);
    });

    it("leaves out the version footer of a Subject-only excerpt", () => {
      const patch = ["Subject: sample", "", ...FILE, ...EDIT];
      const view = read(...patch, "-- ", "2.43.0", "", "");
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(2), ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
    });

    it("does not count message bullets in a Subject-only excerpt with only metadata", () => {
      const patch = ["Subject: sample", "", "- bullet", "similarity index 100%", "rename from old.ts", "rename to new.ts"];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual(meta(6));
      expect(view.counts).toEqual([0, 0]);
      expect(read(...patch, "-- ", "2.43.0")).toEqual(view);
    });

    it("counts a final bare '--' in a Subject-only excerpt as a deleted line", () => {
      const patch = ["Subject: sample", "", ...FILE, ...EDIT, "--"];
      const view = read(...patch);
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(2), ...EDIT_KINDS, "remove"]);
      expect(view.counts).toEqual([1, 2]);
    });

    it("counts a final bare '--' as a deleted line when blank lines follow it", () => {
      const patch = ["Subject: sample", "", ...FILE, ...EDIT, "--", "", ""];
      // The view leaves out the line feed that ends the patch.
      const view = read(...patch, "");
      expect(view.texts).toEqual(patch);
      expect(view.kinds).toEqual([...meta(2), ...EDIT_KINDS, "remove", "context", "context"]);
      expect(view.counts).toEqual([1, 2]);
    });

    it.each(["rename", "copy"])("does not carry a hunkless %s into the next mail message", (verb) => {
      const first = ["diff --git a/original.txt b/renamed.txt", "similarity index 100%", `${verb} from original.txt`, `${verb} to renamed.txt`];
      const second = ["--- old/actual.txt\t2026-01-01", "+++ new/actual.txt\t2026-01-02", "@@ -42 +42 @@", "-a", "+b"];
      const patch = [
        ENVELOPE, "Subject: [PATCH 1/2] First", "", ...first, "-- ", "2.43.0", "",
        ENVELOPE, "Subject: [PATCH 2/2] Second", "", ...second, "-- ", "2.43.0", "",
      ];
      const view = read(...patch);
      expect(view.texts).toEqual([...first, ...second]);
      expect(view.kinds).toEqual([...meta(4), ...EDIT_KINDS]);
      expect(view.counts).toEqual([1, 1]);
      const openLine = (path: string) => diffView(patch.join("\n"), MAX_DIFF_LINES, path).openLine;
      expect([openLine("new/actual.txt"), openLine("renamed.txt")]).toEqual([42, 1]);
    });
  });
});
