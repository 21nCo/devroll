# Designplane example: Vite and React

A small Vite and React app for a made-up developer tool, Relay, styled with
Tailwind 4. `vite.config.ts` adds `@vitejs/plugin-react`, `iterbar()` and
`designplane()`, so `pnpm dev` serves the app and prints
`Designplane canvas: <url>`. Open that address to see the canvas.

```sh
pnpm --filter "@designplane/example-react^..." build   # build the workspace packages once
pnpm --filter @designplane/example-react dev
```

## What the canvas shows

The frames are in `src/design/landing`:

| Frame | File | What it is |
| -- | -- | -- |
| `landing/hero` | `hero.frame.tsx` | Headline, copy, two buttons and three figures. |
| `landing/cta` | `cta.frame.tsx` | The closing call to action, in an Iterbar `Variants` slot named `cta` with two variants: `banner` (the default) and `split`. |

Both frames import `Button` from `src/lib/Button.tsx`, the same component
the app's own page (`src/App.tsx`) uses. The app's page can be shown on the
canvas as a route tile.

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
