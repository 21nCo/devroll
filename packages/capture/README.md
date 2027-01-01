# @devroll/capture

Picking an element on a page, describing it, and drawing it as a PNG, plus a
`postMessage` bridge that offers the same to a page that frames this one.
Private to this repository: the Iterbar bar and the Designplane tile runtime
bundle it.

It runs in the browser only and depends on no product package. Where a
product has its own limits or formats, the caller passes them in.

## In the page

| Export | What it does |
| -- | -- |
| `ElementPicker` | Outlines the element under the pointer, picks on click, Enter or Space, and swallows that input while active. `onHover` is optional. |
| `PICKER_CSS` | The picker layer's styles. Add them to the shadow root the picker's `container` is in. |
| `installCrosshair(document)` | A crosshair cursor for the whole document while picking; returns the function that removes it. |
| `stableSelector(element)` | A CSS selector that names the element alone, or `null`. |
| `describeTarget(element, readSourceLocation)` | Selector, text excerpt, bounding box and source location of an element. |
| `labelElement`, `labelTarget`, `formatLabel`, `labelTooltip` | Readable names for a picked or stored target. |
| `nearestStampedLocation(element, parse)` | The nearest `data-iterbar-src` stamp `parse` accepts. `readStampedLocation` uses the built-in `path:line:column` parser. |
| `captureScreenshot(element, exclude, slot, { maxBytes }, signal?)` | A PNG of the element, at most 4 megapixels and `maxBytes`. Never rejects: a failure resolves with its reason. |

The picker and the screenshot leave out a host element the caller owns (the
bar, or the bridge's own overlay).

## Across an iframe

A canvas on one origin shows a page of another origin in an iframe, so it
cannot read that page's DOM. The framed page runs `startCaptureChild`, and
the canvas talks to it through `createCaptureParent`.

```ts
// Canvas
const nonce = crypto.randomUUID();
iframe.src = tileUrl({
  origin: "http://localhost:5173",
  urlPath: "/__designplane/frame/landing/hero",
  variants: { hero: "bold" },
  nonce,
  parentOrigin: location.origin,
});
const tile = createCaptureParent({ iframe, origin: "http://localhost:5173", nonce, onMessage });
tile.send({ type: "pick-start" });
const shot = await tile.capture(null); // { png } or { reason }

// Framed page
startCaptureChild({ getSlots, subscribeSlots, readSourceLocation });
```

`tileUrl` builds
`<origin><path>?iterbar=<slot>:<variant>,…&designplane=1#dp=<nonce>&parent=<canvas origin>`.
Every slot is named, so a tile never falls back to a stored choice.

Rules both ends keep:

- Every message is `{ dp: 1, nonce, ...body }`. A message without the nonce,
  from another origin or from another window is ignored.
- The child posts only to the parent origin named in its fragment, and the
  parent only to the tile's origin.
- `startCaptureChild` returns `null` and does nothing unless the page is
  framed and its fragment has both fields. By default the parent must be a
  page on this machine (`localhost`, `127.0.0.1` or `[::1]`), because any
  site could write the fragment. Pass `allowedParentOrigins` to name the
  origins that may frame the page instead.

Child to parent: `ready` (slots, document height, title), `resized`, `slots`,
`hover`, `picked`, `pick-cancelled`, `captured`, `error`. Parent to child:
`hello`, `pick-start`, `pick-stop`, `clear-pick`, `capture`.

The message types are written out here and checked by hand, so this package
needs no schema library. `@designplane/vite` has a test that they stay
assignable to the Designplane contract in both directions.
