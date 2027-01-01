# @designplane/core

Contracts shared by every Designplane package: zod schemas and TypeScript types for frames, the canvas layout file
(`designplane.json`), the project config (`designplane.config.*`), the local daemon's HTTP and WebSocket messages,
and the capture bridge between the canvas and a tile.

```ts
import { frameSchema, layoutFileSchema, designplaneEndpoints } from "@designplane/core";
```

The root export is browser-safe. Node.js helpers for the files of a project are available from
`@designplane/core/node`:

```ts
import { discoverFrames, loadProjectConfig, resolveFramesDirectory, checkProject } from "@designplane/core/node";

const config = await loadProjectConfig(projectRoot);
const frames = await discoverFrames(projectRoot, resolveFramesDirectory(config));
```

| Helper | What it does |
| -- | -- |
| `frameIdFromPath`, `framePathFromId` | Convert between `landing/hero.frame.svelte` and the frame id `landing/hero`. |
| `discoverFrames`, `scanFrames` | List the frames under the frames directory, with warnings for imports that cannot work in a frame. |
| `readLayout`, `normaliseLayout`, `writeLayout` | Read, heal and atomically write the canvas layout. |
| `loadProjectConfig`, `resolveFramesDirectory` | Load `designplane.config.{ts,js,mjs,json}`. |
| `readDaemonInfo` | Find the project's running daemon through `.designplane/daemon.json`. |
| `readFrame`, `writeFrame`, `deleteFrame`, `promoteFrame` | Frame file operations that never leave the frames directory or the project, with a SHA-256 precondition on writes. |
| `checkProject` | The checks behind `designplane check`. |

`checkProject` finds `<Variants>` slots and imports with a textual scan. It does not build the app, so a slot whose
variants are not written as an object literal counts as undecided.

A frame id is `<screen>/<name>`. A frame file that sits directly in the frames directory has the screen `_`.

## Plugins

The plugin interface is **experimental**: it may change without notice. Its number is 1, and a plugin written for
another number is not loaded.

A plugin is files only: one `plugin.json` and one HTML page for each place in which a project's pictures are looked at.
The project says in `assets.json`, in its frames directory, which brands and pictures it has.

| Helper | What it does |
| -- | -- |
| `readPluginFile`, `parsePluginFile` | Read and check a `plugin.json`: right, missing, or wrong with a message that names the field. |
| `readAssetsFile`, `parseAssetsFile` | The same for `assets.json`. Pictures are paths inside the project; an address or a link out of it is refused. |
| `pluginScenes` | The scenes that have places, with their names and icons. |
