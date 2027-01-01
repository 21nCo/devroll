/** Helpers for the iteration custom elements: they take properties, not attributes, and speak through events. */

export function setProperties(element: HTMLElement | undefined, properties: Record<string, unknown>): void {
  if (element) Object.assign(element, properties);
}

/** Listens for custom events on an element. Returns the function that stops listening. */
export function listen(element: HTMLElement, handlers: Record<string, (detail: unknown) => void>): () => void {
  const entries = Object.entries(handlers).map(([type, handler]) => {
    const listener = (event: Event) => handler(event instanceof CustomEvent ? event.detail : undefined);
    element.addEventListener(type, listener);
    return [type, listener] as const;
  });
  return () => {
    for (const [type, listener] of entries) element.removeEventListener(type, listener);
  };
}

/** Reads a string or null field from an event's detail; anything else is `undefined`. */
export function detailField(detail: unknown, key: string): string | null | undefined {
  if (typeof detail !== "object" || detail === null) return undefined;
  const value = (detail as Record<string, unknown>)[key];
  return typeof value === "string" || value === null ? value : undefined;
}
