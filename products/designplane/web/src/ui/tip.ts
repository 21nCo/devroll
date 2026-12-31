/**
 * Two events of a tooltip's button that must not reach the tooltip as they come. Returns the function that stops.
 *
 * - `blur`: a browser that removes the focused button from the page fires it in the middle of the update that removes
 *   it. The tooltip answers by changing its state, which Svelte forbids there (`state_unsafe_mutation`). It hears of a
 *   `blur` just after, and only when the button is still there.
 * - `focus`: a tooltip opens for the pointer and for the keyboard. A button that gets the focus back after a click, such
 *   as "Move down" once its frame has moved, would show one that nothing closes.
 */
export function guardTip(root: HTMLElement): () => void {
  const passedOn = new WeakSet<Event>();
  const focus = (event: FocusEvent): void => {
    if (event.target instanceof HTMLElement && !event.target.matches(":focus-visible")) event.stopImmediatePropagation();
  };
  const blur = (event: FocusEvent): void => {
    const button = event.target;
    if (passedOn.has(event) || !(button instanceof HTMLElement)) return;
    event.stopImmediatePropagation();
    const { relatedTarget } = event;
    queueMicrotask(() => {
      if (!button.isConnected) return;
      const later = new FocusEvent("blur", { relatedTarget });
      passedOn.add(later);
      button.dispatchEvent(later);
    });
  };
  root.addEventListener("focus", focus, true);
  root.addEventListener("blur", blur, true);
  return () => {
    root.removeEventListener("focus", focus, true);
    root.removeEventListener("blur", blur, true);
  };
}
