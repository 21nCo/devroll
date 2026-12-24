# @diffpanel/storage

SQLite metadata and immutable content-addressed storage for Diffpanel review
runs.

```ts
import { DiffpanelStore } from "@diffpanel/storage";

const store = await DiffpanelStore.open("/path/to/diffpanel-home");
const page = store.listRunsPage({ limit: 50 });
store.close();
```

The store provides stable cursor pagination, run-scoped blob authorization,
retention and garbage collection, and interrupted-publish recovery. Default
open recovers prepared runs and orphan run directories without verifying every
ready run. Use `recoverRun(runId)` to inspect one run's manifest and review,
or `recover()` for full blob integrity verification and cleanup. The CLI exposes
full verification through `diffpanel doctor --verify`. Requires Node.js 22.13
or newer.

## Images

`AssetStore` keeps PNG, JPEG and WebP images (at most 10 MB and 8000 px per side;
no SVG or animated images) at `<home>/assets/sha256/<2 hex>/<64 hex>.<ext>`, with a
row for each in `<home>/assets.sqlite`. The ref is `sha256:` and the hash of the
bytes, so adding the same bytes again returns the same ref and keeps one file (a
missing file is written again). Images stay inside `<home>`: `open` refuses a library
whose `assets` folders or database are linked out of it, or to nothing
(`outside-library`), and so does a write into a linked subfolder. `getDiff(beforeRef, afterRef)` computes a PNG mask
of the changed pixels and a change score once, and reads the stored result on later
calls; requests for one pair in the same process share one computation. A pair that
covers more than 25 million pixels is kept but not diffed (`diff-too-large`), and
pixel data is checked when a diff is computed. `changedAreas(maskPng)` on the store returns the boxes around
the changed pixels of a stored mask; changes close to each other share one box.

`list()` returns every stored image, and `remove(ref)` deletes an image's record and
stored diffs first, then its files. `lastAddedAt(ref)` is the later of the record's date and the file's modification time (adding the same bytes again sets the file's time). `removeUnrecordedFiles(before, protectedRefs)` deletes regular image and
diff files that have no record, name no protected ref and were last written before `before`, which finishes a
removal that stopped between the two steps. `ReviewStore.referencedImageRefs()` returns
every ref any stored revision names, for deciding which images are unused.
