# Designplane example: Vite and Svelte

A small Vite and Svelte 5 app for a made-up developer tool, Relay, styled with
Tailwind 4. `vite.config.ts` adds `iterbar()` and `designplane()`, so
`pnpm dev` serves the app and prints `Designplane canvas: <url>`. Open that
address to see the canvas.

```sh
pnpm --filter "@designplane/example-svelte^..." build   # build the workspace packages once
pnpm --filter @designplane/example-svelte dev
```

## What the canvas shows

The frames are in `src/design/landing`:

| Frame | File | What it is |
| -- | -- | -- |
| `landing/nav` | `nav.frame.svelte` | The top bar: logo, links, sign in and a button. |
| `landing/hero` | `hero.frame.svelte` | Headline, copy, two buttons and a terminal with five commands. |
| `landing/pricing` | `pricing.frame.svelte` | The plans, in an Iterbar `Variants` slot named `pricing` with two variants: `cards` (the default) and `table`. |

The frames import `Button.svelte` and `Section.svelte` from `src/lib`, the
same components the app's own page (`src/App.svelte`) uses, so a change to a
component shows in every tile that uses it. The app's page can be shown on
the canvas as a route tile.

`designplane.config.json` names `src/app.css` as setup, so every frame gets
Tailwind, the typeface and Relay's tokens. The tokens are the `@theme` block
in `src/app.css`; frames use them through utilities such as `bg-ink`,
`text-muted` and `rounded-card`, and are laid out for 390, 768 and 1440 pixel
wide tiles.

## Build

`pnpm build` produces the app only. Both plugins work in `vite dev` alone, and
nothing in `src` imports from `src/design`, so the bundle has no frames, no
Designplane code and no Iterbar runtime.

`.designplane/` and `.iterbar/` hold local state and are ignored by Git.
