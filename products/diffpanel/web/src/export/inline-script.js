/* global document, location, addEventListener, HTMLTableRowElement, HTMLDetailsElement, Element */
// The one script an HTML export carries. It is fixed code shipped with Diffpanel: nothing from a request is read as
// code or markup here. It sorts and filters tables as the app's table block does, and opens the folded sections and
// the filtered-out row that hold a link's target.
(() => {
  const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  // Case-insensitive match as the app folds it: lower-casing first turns the capital "ẞ" into "ß", upper-casing then
  // folds "ß" to "ss", and final sigma counts as sigma.
  const fold = (text) => text.toLowerCase().toUpperCase().toLowerCase().replace(/ς/g, "σ");
  // A cell's text as the agent wrote it: without the label made up for a blank cell with a link.
  const written = (cell) => {
    const copy = cell.cloneNode(true);
    for (const label of copy.querySelectorAll("[data-generated]")) label.remove();
    return copy.textContent;
  };
  const dataRows = (table) => [...table.tBodies[0].rows].filter((row) => row.querySelector("td[data-v]"));

  // A text sort key as exportValue wrote it, with its escaped characters back.
  const textKey = (value) => value.replace(/\\u([0-9a-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

  function sortTable(table, column, dir, kind, order) {
    const key = (row) => {
      const value = row.cells[column]?.dataset.v ?? "";
      if (kind === "number") return value === "" ? undefined : Number(value);
      return textKey(value).trim() || undefined;
    };
    const sign = dir === "asc" ? 1 : -1;
    const rows = dataRows(table).map((row) => ({ row, key: key(row), at: order.get(row) }));
    rows.sort((a, b) => {
      if (a.key === undefined || b.key === undefined) return a.key === b.key ? a.at - b.at : a.key === undefined ? 1 : -1;
      const diff = typeof a.key === "number" ? a.key - b.key : collator.compare(a.key, b.key);
      return diff === 0 ? a.at - b.at : diff * sign;
    });
    const body = table.tBodies[0];
    const anchor = body.querySelector("tr[data-empty]");
    for (const { row } of rows) body.insertBefore(row, anchor);
  }

  function applyFilter(section, table, input) {
    const needle = fold(input.value.trim());
    const rows = dataRows(table);
    let shown = 0;
    for (const row of rows) {
      row.hidden = needle !== "" && ![...row.cells].some((cell) => fold(written(cell)).includes(needle));
      if (!row.hidden) shown += 1;
    }
    const count = section.querySelector("[data-count]");
    if (count) count.textContent = needle === "" ? "" : `${shown} of ${rows.length} rows`;
    const body = table.tBodies[0];
    body.querySelector("tr[data-empty]")?.remove();
    if (rows.length > 0 && shown === 0) {
      const row = body.insertRow();
      row.dataset.empty = "";
      const cell = row.insertCell();
      cell.colSpan = table.tHead.rows[0].cells.length;
      cell.className = "muted";
      cell.textContent = `No rows match “${input.value.trim()}”.`;
    }
  }

  for (const table of document.querySelectorAll("[data-table]")) {
    const section = table.closest(".table-block");
    const order = new Map(dataRows(table).map((row, index) => [row, index]));
    let sort;
    for (const button of table.querySelectorAll("[data-sort-col]")) {
      button.addEventListener("click", () => {
        const column = Number(button.dataset.sortCol);
        const kind = button.dataset.sortKind;
        const dir = sort?.column === column ? (sort.dir === "asc" ? "desc" : "asc") : kind === "number" ? "desc" : "asc";
        sort = { column, dir };
        sortTable(table, column, dir, kind, order);
        for (const other of table.querySelectorAll("[data-sort-col]")) {
          const active = other === button;
          other.querySelector(".arr").textContent = active ? (dir === "asc" ? "↑" : "↓") : "↕";
          if (active) other.closest("th").setAttribute("aria-sort", dir === "asc" ? "ascending" : "descending");
          else other.closest("th").removeAttribute("aria-sort");
        }
      });
    }
    const input = section?.querySelector("[data-filter]");
    if (input) input.addEventListener("input", () => applyFilter(section, table, input));
  }

  // Brings the element with this id into view: clears the filter that hides its row, opens every folded section that
  // holds it, scrolls to it and moves focus there.
  function reveal(id) {
    const target = id === "" ? null : document.getElementById(id);
    if (!target) return;
    if (target instanceof HTMLTableRowElement && target.hidden) {
      const input = target.closest(".table-block")?.querySelector("[data-filter]");
      if (input) {
        input.value = "";
        input.dispatchEvent(new Event("input"));
      }
    }
    for (let parent = target; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
  }

  const idOf = (hash) => {
    try {
      return decodeURIComponent(hash.replace(/^#/, ""));
    } catch {
      return "";
    }
  };
  addEventListener("hashchange", () => reveal(idOf(location.hash)));
  // A click on the link to the current anchor fires no hashchange.
  document.addEventListener("click", (event) => {
    // A new tab or window handles its own fragment when it loads.
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
    if (link) reveal(idOf(link.getAttribute("href")));
  });
  reveal(idOf(location.hash));
})();
