/** Pointer, wheel and Space handling for the canvas surface. */
import type { Action } from "svelte/action";
import { isTypingTarget, pressedElement } from "../lib/keyboard";
import { wheelZoom, type Point, type View } from "./view";

export interface CanvasInputOptions {
  view(): View;
  pan(dx: number, dy: number): void;
  zoomAt(anchor: Point, zoom: number): void;
  /** A press that did not become a drag. `tileId` is set when it landed on a tile's bar or on a page that is not taking input. */
  click(tileId: string | null): void;
  /** Whether Space is held in a tile's page, which has the keyboard then. */
  spaceInPage(): boolean;
  /** True while Space is held or a drag is under way, so tiles stop taking pointer input. */
  panning(on: boolean): void;
}

const DRAG_THRESHOLD = 4;
const LINE_HEIGHT = 16;
const CONTROL = "button, a, input, textarea, select, [role='menu'], [role='dialog'], [data-canvas-control]";

interface SafariGestureEvent extends Event { scale: number; clientX: number; clientY: number }

function closest(target: EventTarget | null, selector: string): Element | null {
  return target instanceof Element ? target.closest(selector) : null;
}

/** Pixels for a wheel event, whatever unit the device reports. */
export function wheelPixels(event: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode">, pageHeight: number): Point {
  const unit = event.deltaMode === 1 ? LINE_HEIGHT : event.deltaMode === 2 ? pageHeight : 1;
  return { x: event.deltaX * unit, y: event.deltaY * unit };
}

export const canvasInput: Action<HTMLElement, CanvasInputOptions> = (node, initial) => {
  let options = initial;
  let spaceHeld = false;
  let drag: { pointerId: number; x: number; y: number; moved: boolean; target: EventTarget | null } | null = null;
  let gestureZoom = 1;

  const local = (event: { clientX: number; clientY: number }): Point => {
    const rect = node.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const reportPanning = () => options.panning(spaceHeld || drag?.moved === true);

  const wheel = (event: WheelEvent) => {
    if (closest(event.target, "[role='dialog'], [role='menu']")) return;
    event.preventDefault();
    const delta = wheelPixels(event, node.clientHeight);
    if (event.ctrlKey || event.metaKey) options.zoomAt(local(event), wheelZoom(options.view().zoom, delta.y));
    else if (event.shiftKey && delta.x === 0) options.pan(-delta.y, 0);
    else options.pan(-delta.x, -delta.y);
  };

  const pointerDown = (event: PointerEvent) => {
    const middle = event.button === 1;
    if (!middle && event.button !== 0) return;
    const space = spaceHeld || options.spaceInPage();
    if (!middle && !space && closest(event.target, CONTROL)) return;
    drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: space || middle, target: event.target };
    node.setPointerCapture?.(event.pointerId);
    if (drag.moved) event.preventDefault();
    reportPanning();
  };
  const pointerMove = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    drag.moved = true;
    drag.x = event.clientX;
    drag.y = event.clientY;
    options.pan(dx, dy);
    reportPanning();
  };
  const pointerUp = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const finished = drag;
    drag = null;
    node.releasePointerCapture?.(event.pointerId);
    reportPanning();
    if (finished.moved || event.type === "pointercancel") return;
    options.click(closest(finished.target, "[data-tile]")?.getAttribute("data-tile") ?? null);
  };

  const keyDown = (event: KeyboardEvent) => {
    if (event.code !== "Space" || event.repeat || spaceHeld) {
      if (event.code === "Space" && spaceHeld) event.preventDefault();
      return;
    }
    if (isTypingTarget(event) || closest(pressedElement(event), "button, a, [role='menuitem'], [role='tab'], [role='dialog']")) return;
    event.preventDefault();
    spaceHeld = true;
    reportPanning();
  };
  const keyUp = (event: KeyboardEvent) => {
    if (event.code !== "Space" || !spaceHeld) return;
    spaceHeld = false;
    reportPanning();
  };
  const blur = () => {
    if (!spaceHeld) return;
    spaceHeld = false;
    reportPanning();
  };

  // Safari reports a trackpad pinch as gesture events instead of wheel events with the Control key.
  const gestureStart = (event: Event) => {
    event.preventDefault();
    gestureZoom = options.view().zoom;
  };
  const gestureChange = (event: Event) => {
    event.preventDefault();
    const gesture = event as SafariGestureEvent;
    options.zoomAt(local(gesture), gestureZoom * gesture.scale);
  };

  node.addEventListener("wheel", wheel, { passive: false });
  node.addEventListener("pointerdown", pointerDown);
  node.addEventListener("pointermove", pointerMove);
  node.addEventListener("pointerup", pointerUp);
  node.addEventListener("pointercancel", pointerUp);
  node.addEventListener("gesturestart", gestureStart);
  node.addEventListener("gesturechange", gestureChange);
  window.addEventListener("keydown", keyDown);
  window.addEventListener("keyup", keyUp);
  window.addEventListener("blur", blur);

  return {
    update(next) {
      options = next;
    },
    destroy() {
      node.removeEventListener("wheel", wheel);
      node.removeEventListener("pointerdown", pointerDown);
      node.removeEventListener("pointermove", pointerMove);
      node.removeEventListener("pointerup", pointerUp);
      node.removeEventListener("pointercancel", pointerUp);
      node.removeEventListener("gesturestart", gestureStart);
      node.removeEventListener("gesturechange", gestureChange);
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", blur);
    },
  };
};
