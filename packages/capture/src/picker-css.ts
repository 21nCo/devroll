/**
 * The styles of {@link ElementPicker}'s layer. Add them to the shadow root the picker's layer is appended to.
 */
export const PICKER_CSS = `/* Comment mode's outlines: a full-viewport top-layer layer that never takes pointer events. */
.pick-layer {
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  margin: 0;
  padding: 0;
  border: 0;
  overflow: hidden;
  background: transparent;
  color: inherit;
  pointer-events: none;
}
.pick-layer:not([data-active]):not([data-marking]) { display: none; }
.pick-box {
  position: absolute;
  top: 0;
  left: 0;
  border: 2px dashed hsl(239 55% 58%);
  border-radius: 2px;
  background: hsl(239 55% 58% / 0.08);
  pointer-events: none;
}
.pick-box.picked { border-style: solid; background: hsl(239 55% 58% / 0.14); }
.pick-box.marked { border: 2px solid rgb(176 112 30); background: rgb(176 112 30 / 0.12); }
`;
