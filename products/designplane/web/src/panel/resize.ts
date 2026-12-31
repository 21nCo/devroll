import type { Action } from "svelte/action";

export interface ResizeHandleOptions {
  width(): number;
  resize(width: number): void;
}

const KEY_STEP = 16;

/** Drag or arrow keys on the panel's leading edge. The panel sits at the end of the row, so moving left widens it. */
export const resizeHandle: Action<HTMLElement, ResizeHandleOptions> = (node, options) => {
  let current = options;
  let startX = 0;
  let startWidth = 0;

  const move = (event: PointerEvent) => current.resize(startWidth + (startX - event.clientX));
  const up = (event: PointerEvent) => {
    node.releasePointerCapture?.(event.pointerId);
    node.removeEventListener("pointermove", move);
    node.removeEventListener("pointerup", up);
    node.removeEventListener("pointercancel", up);
  };
  const down = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    startX = event.clientX;
    startWidth = current.width();
    node.setPointerCapture?.(event.pointerId);
    node.addEventListener("pointermove", move);
    node.addEventListener("pointerup", up);
    node.addEventListener("pointercancel", up);
  };
  const key = (event: KeyboardEvent) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    current.resize(current.width() + (event.key === "ArrowLeft" ? KEY_STEP : -KEY_STEP));
  };

  node.tabIndex = 0;
  node.addEventListener("pointerdown", down);
  node.addEventListener("keydown", key);
  return {
    update(next) {
      current = next;
    },
    destroy() {
      node.removeEventListener("pointerdown", down);
      node.removeEventListener("keydown", key);
    },
  };
};
