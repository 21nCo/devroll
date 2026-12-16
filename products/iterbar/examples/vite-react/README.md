# Iterbar example: Vite and React

A Vite and React page with two `Variants` slots, `hero` and `pricing`.
`vite.config.ts` adds `@vitejs/plugin-react` and `iterbar()`, so `pnpm dev`
shows the Iterbar bar on the page, the bar switches each slot between its
variants, and each host element written in the app's source carries its
source location in `data-iterbar-src`. `pnpm build`
produces a bundle with no Iterbar runtime: the slots render their default
variant.

`src/dev-controls.ts` registers dev controls with `@iterbar/controls` (a
plan select, an offline toggle and a readout of the session), loaded only in
`vite dev`. The plugin's `controls` option adds a "Team plan, offline" preset,
the group order and the `Mod+Shift+D` shortcut, so the bar's Dev button opens
a sheet that runs them.

```sh
pnpm --filter "@iterbar/example-vite-react^..." build   # build the Iterbar packages once
pnpm --filter @iterbar/example-vite-react dev
```

The Playwright tests in `../e2e` run this app in dev and as a production
build.
