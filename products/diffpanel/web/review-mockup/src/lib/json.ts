/** Pretty JSON for the panels, with long code, patch and issue arrays shortened so the shape stays readable. */
export function preview(value: unknown, maxItems = 3): string {
  return JSON.stringify(
    value,
    (key, v) => {
      if (key === "lines" && Array.isArray(v)) return [...v.slice(0, 2), `… ${v.length - 2} more lines`];
      if (key === "patch" && typeof v === "string") return v.split("\n").slice(0, 3).join("\n") + `\n… ${v.split("\n").length - 3} more lines`;
      if (key === "issues" && Array.isArray(v) && v.length > maxItems) return [...v.slice(0, maxItems), `… ${v.length - maxItems} more issues`];
      if (key === "messages" && Array.isArray(v) && v.length > 2) return [...v.slice(0, 2), `… ${v.length - 2} more messages`];
      return v;
    },
    2,
  );
}
