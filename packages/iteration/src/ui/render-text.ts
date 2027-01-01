const FENCE = /^```[^\n]*(?:\n|$)/m;
// A split on a pattern with one group alternates plain text and the group's match.
const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/;
const LIST_ITEM = /^\s*(?:([-*•])|(\d+)[.)])\s+(.*)$/;
const HEADING = /^#{1,6}\s+(.*)$/;

function inline(parent: HTMLElement, text: string): void {
  text.split(INLINE).forEach((run, index) => {
    if (index % 2 === 0) parent.append(run);
    else {
      const code = run.startsWith("`");
      const element = document.createElement(code ? "code" : "strong");
      element.textContent = code ? run.slice(1, -1) : run.slice(2, -2);
      parent.append(element);
    }
  });
}

function prose(fragment: DocumentFragment, text: string): void {
  let paragraph: string[] = [];
  // In an object so each line of the loop reads the list the lines before it left.
  const open: { list: HTMLElement | null } = { list: null };
  const flush = (): void => {
    if (paragraph.length > 0) {
      const p = document.createElement("p");
      inline(p, paragraph.join("\n"));
      fragment.append(p);
    }
    paragraph = [];
  };
  for (const line of text.split("\n")) {
    const item = LIST_ITEM.exec(line);
    const heading = HEADING.exec(line);
    if (line.trim() === "") {
      flush();
      open.list = null;
    } else if (item) {
      flush();
      const tag = item[1] ? "ul" : "ol";
      let list = open.list;
      if (list?.localName !== tag) {
        list = document.createElement(tag);
        if (item[2] && item[2] !== "1") list.setAttribute("start", item[2]);
        fragment.append(list);
        open.list = list;
      }
      const li = document.createElement("li");
      inline(li, item[3] ?? "");
      list.append(li);
    } else if (heading) {
      flush();
      open.list = null;
      const p = document.createElement("p");
      p.className = "heading";
      inline(p, heading[1] ?? "");
      fragment.append(p);
    } else if (open.list?.lastElementChild instanceof HTMLElement && /^\s/.test(line)) {
      // An indented line under a list item continues it.
      open.list.lastElementChild.append(" ");
      inline(open.list.lastElementChild, line.trim());
    } else {
      open.list = null;
      paragraph.push(line.trim());
    }
  }
  flush();
}

/**
 * Agent text as DOM: paragraphs, headings, bullet and numbered lists, **bold**, `inline code` and fenced code blocks,
 * nothing else. Every piece of the text ends up in a text node, so markup in it is shown, never parsed. A fence still
 * open at the end (text that is streaming) is a code block.
 */
export function renderAgentText(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  // The fence lines are the separators, so the odd pieces are code.
  text.split(FENCE).forEach((piece, index) => {
    if (index % 2 === 0) {
      prose(fragment, piece);
      return;
    }
    const code = document.createElement("code");
    code.textContent = piece.replace(/\n$/, "");
    const block = document.createElement("pre");
    block.append(code);
    fragment.append(block);
  });
  return fragment;
}
