import { cleanup, render, screen, within } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import EvidenceList from "./EvidenceList.svelte";
import { codeLink, diffView, MAX_DIFF_LINES, parseSequence, safeHref, sequenceTranscript, stateTone, type CodeEvidence, type Evidence } from "./model";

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
