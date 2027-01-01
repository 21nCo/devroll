# Artifacts

Devroll Probe writes evidence to repository-relative paths under `.artifacts/`.

## Run Layout

Each run has a stable local root:

```text
.artifacts/
  runs/
    run_healthy/
      session.json
      browser.trace.zip
      report.json
      report.md
      session-storage/
        storage-state.json
      checkpoints/
        landing/
          checkpoint.json
          screenshot.png
          dom.json
          ax.json
          layout.json
          styles.json
      events/
        console.ndjson
        page-errors.ndjson
        network.ndjson
      devserver/
        stdout.ndjson
        stderr.ndjson
  auth-profiles/
    customer-admin/
      storage-state.json
  baselines/
    registry.json
```

## How Reports Map To Evidence

`report export` does not invent evidence. It indexes and links:

- run manifest metadata
- checkpoint manifests
- event sink entries
- design findings
- baseline diff summaries
- trace path when present

The JSON report includes `artifactReferences` so an agent can map a finding back to the local source files that produced it.

JSON and Markdown reports summarize captured requests, transport and WebSocket handshake failures,
requests interrupted at capture end, and HTTP responses with status 400 or more.
Both link to the network log when present. Reports without request rows show an
unknown request total and the available failure counts.

## Event Sinks

Runtime events are append-only NDJSON:

- `events/console.ndjson`
- `events/page-errors.ndjson`
- `events/network.ndjson`
- `devserver/stdout.ndjson`
- `devserver/stderr.ndjson`

These files are intended to be machine-readable and stable enough for downstream report building.

The network sink contains one `network-request` row per completed, failed, or
interrupted page request exposed by Playwright's request lifecycle events. Each
captured redirect hop has its own row. Rows include method,
URL, resource type, start time, duration in milliseconds, the observed response
status when available, and failure text when applicable. Rows interrupted at
capture end set `interrupted` to `true`. Rows also include the encoded body size
of completed responses and the previous redirect URL when available. The sink
redacts URL values and stores request metadata only. Failure rows used by action
and checkpoint deltas are also written to this sink.

In Chromium, Devroll Probe also records WebSocket handshakes and favicon requests
through Playwright's existing debugging sessions for the page, nested
out-of-process iframes and dedicated workers. Playwright enables Network before
resuming its targets, so these sessions see the worker's startup traffic.
These include requests for URLs ending in
`/favicon.ico` and their redirect hops that Playwright suppresses.
These rows carry `captureSource: "chromium-cdp"`. Favicon rows use the HTTP
status observed on the wire when Chromium reports it. A blocked response can
have both a status and failure text. The size is omitted unless Chromium
provides an encoded body byte count. An
established WebSocket contributes one completed handshake. A handshake still
pending at capture end is interrupted.

When Chromium reports that a worker main script loaded, Devroll Probe gives Network
events a brief window to supply the status and body size before falling back to
the load observation. If the target detaches or capture ends first, Devroll Probe uses
the load observation immediately. When a favicon request completes or a worker
main script load is recorded without a response status, the request row sets
`outcomeUnavailable` to `true` and preserves available metadata. Reports count
these outcomes separately from failures and HTTP errors.

Devroll Probe writes a `network-capture-partial` row with the reason and target type
when a request outcome is unavailable or Chromium capture cannot initialize a
target before it runs or detaches. JSON reports set `networkSummary.partial`
to `true` and `total` to `null`. Markdown shows an unavailable total. Both
preserve observed counts and link to the event sink. The Chromium supplement is
page-scoped. Shared and service worker
self-initiated requests fall outside it. Firefox and WebKit cover the requests
exposed through Playwright's request lifecycle. WebSocket frames are deferred to
a later release.

## Redaction

Sensitive values are redacted before persistence/export where required by the contract.

- secrets that Probe recognizes are replaced with `[REDACTED]`
- in text, this includes the value after a name such as `password`, `api_key`, `client_secret` or `accessToken`:
  `name=value`, `name: value`, a header line such as `X-Api-Key: value`, JSON such as `{"api_key": "value"}`, and a
  `Cookie:` line
- a `<meta>` tag or other element whose `name`, `property`, `itemprop` or `http-equiv` is such a name has its `content`
  or `value` replaced
- after a name with `authorization` and its `:` or `=`, event text hides the rest of the line and the indented lines
  after it. A checkpoint masks the whole value after names such as `Authorization`, `Proxy-Authorization`,
  `authorizationToken` or `authorization_code`, with any scheme, and its copies on the page with and without the scheme
- in a checkpoint, a name with `authorization` that ends with a word such as `endpoint`, `url`, `status`, `type` or
  `scope`, for example `authorization_endpoint: value`, is an ordinary field after a colon: its value stays readable
  unless it holds a secret that Probe recognizes in another way. Directly after `=`, the value is masked when the name
  has no hyphen, as in `authorization_type=value`. With a blank beside the `=`, the rule for a spaced equals sign below
  holds for a name without a hyphen
- names that code uses around an authorization value, such as `getItem('access_token')` or `toString('base64')`, stay
  readable where the text of the page repeats them
- in the findings of an audit and in visual comparisons, the name of an element is masked on its own, so the
  measurement after it stays readable
- auth-profile storage-state paths are omitted from exported structures by default
- export warnings note when sensitive auth-profile references were omitted

This reading of text has limits. After a colon, a value of one or two ordinary words is replaced too, because it cannot
be told apart from a password (`Token: expired`), while a sentence stays readable (`Password: must be at least 8
characters`), and so does a password that reads like a sentence. In a checkpoint, copies of a replaced value that is
only ordinary words stay readable elsewhere on the page. Objects and lists inside a text (`"token": {"id": "value"}`)
and values under general names such as `key: value` are not recognized. The rules and custom properties of a `<style>`
element or a `style` attribute stay as they are. In other text, so do selectors such as `input[type="password"]:focus`
and custom properties with a plain style value, such as `--token: 12px`. In a checkpoint, the code of a `<script>`
element or of an attribute such as `onclick` is read as code: a value without quotes is replaced only when its
expression holds a string, a longer number or a word of letters and digits (`token: "value"`, `token: a || "value"`),
so `password: form.value` and `token: load("key")` stay, and so do the words of a condition or a `case` label. A mask
after a name with `authorization` can still go on to the end of the script. In a checkpoint, a word without quotes
after a spaced equals sign (`token = value`) is often code: it is replaced only at the end of its line, with at least
eight characters and a digit or hyphen. Check a file before you share it.

### Checkpoint snapshots

**Keep checkpoints private.** Probe hides the secrets it recognizes, but checkpoint files can still hold some: Probe looks for known names and forms, and a secret without them stays readable. Do not share or commit them.

Checkpoint capture masks the form values and credentials it recognizes before it writes the DOM, accessibility, layout and style files:

- Password, one-time-code and other sensitive controls are found in the same step that reads the accessibility tree, so both use the same state of the page.
- A sensitive value of eight or more characters is also masked where Probe recognizes it in surrounding snapshot text, including percent-encoded copies in URLs. A value of four to seven characters is masked where it is a whole text field, name or label.
- Layout and styles leave out sensitive textarea content and mask matching labels before deriving text, names and IDs.
- A credential recognized in page text or markup is masked where Probe recognizes it in the snapshot files.
- A property name of a custom snapshot that holds a credential is masked too. When two names of an object would become the same, the later one is written as `[REDACTED]_2`, `[REDACTED]_3` and so on.

Capture fails before writing any file when the snapshots cannot be masked safely, for example when literal markup in a sensitive textarea hides its end tag. The number and the length of the longer values on a page do not matter. Values of up to seven characters have a limit: all different ones on a page, each counted with up to 1,024 characters of the name in front of it, can have about four million characters together. Values after a colon (`name: value`) do not count towards it: they are replaced where they stand, and their copies next to the same name are looked for as far as there is room. When a page exceeds it, the error says so and has `retryable: false`, because the same page would fail again. Show less of this data on the page, then create the checkpoint again.

Screenshots, videos and traces show the page as it is. They are not masked.

The manifest's `redactionCount` gives the number of replacements in each text file and in the whole checkpoint. Reports keep Probe's own session and run IDs readable.

A custom capture source returns DOM markup as a string or `{ html: string }`, and accessibility snapshots as Playwright's single-line YAML rows. If the markup has sensitive controls whose values may be visible, the source must return a `CapturedCheckpointAccessibility` with those values already masked and register its layout and styles with `recordCheckpointMetadataRedactions`. Both are exported by `@devroll/probe/core`.

## Instability

If a checkpoint is captured during dev-server instability or HMR noise, the checkpoint and related design findings are marked unstable. Those warnings remain visible in exported reports so agents can distinguish deterministic issues from transient capture noise.


## Durable Run Quotas

The default admitted artifact budget remains **2 GiB per run**. `ArtifactStore`
uses a local SQLite coordinator at `<artifactRoot>/.quota.sqlite` to serialize
writers across instances and processes. Node.js 22.13.0 or newer is required.
The cap is persisted before artifact IO. A newly opened store cannot increase an
existing run's cap; a lower configured cap is persisted without deleting evidence.
If retained bytes exceed that lower cap, new writes fail until the application
explicitly removes artifacts. Distinct runs have independent byte budgets.

Accounting scans actual retained file sizes, including manifests, reports,
checkpoints, visual diff PNG/JSON, browser trace/video/screenshot evidence, event segments and session
state associated with that run. Reopening does not reset usage. The existing
50,000-events-per-file default is recovered from persisted sink state and actual
files after restart. Configured `maxEventsPerSink` and error/rollover behavior
remain enforced across separate sink instances.

Atomic replacement reserves the new staging bytes while the previous file still
exists. A replacement therefore needs room for both versions until rename.
Successful replacement releases the old bytes; failed writes remove their owned
temporary output, and explicit deletion makes its bytes available again. This
changes the previous cumulative-attempt semantics: repeated overwrites no longer
consume quota forever. Calls that cannot fit fail with `E_STORAGE_CAP_EXCEEDED`;
evidence is never silently truncated.

SQLite's OS transaction lock is released when a writer crashes. The next writer
reconciles actual files and removes abandoned files from the reserved
`.probefn-staging` directory while exclusively holding that lock. It does not use
PID/age-based lock stealing. Partial event records are charged as retained bytes
and rejected on append, requiring explicit repair or deletion rather than silent
truncation. Session-state paths belong permanently to their recorded run; use a
new session ID for a new run. Both `writeArtifact` and `writeArtifactStream` require
an explicit `{ runId }` scope for session-state paths, including replacement of
already registered files. Repository/artifact ancestors and files must not be
symlinks, hardlinks or special files.

Use `ArtifactStore.createEventSink`, `writeArtifact`, `writeArtifactStream`,
`importArtifactFile` and `deleteArtifact` for run output. Direct low-level
`NdjsonEventSink`/`ArtifactCapTracker` instances and generic writes outside a run
retain their legacy local accounting and do not establish a durable run quota.
Shared auth profiles and baseline-registry storage are not per-run artifacts.
The artifact tree and coordinator must be application-owned on a local filesystem
with working SQLite file locks; arbitrary external writers are not sandboxed.

This is an admitted-artifact limit, **not a hard quota on total filesystem disk
usage**. SQLite metadata/journals, filesystem allocation overhead, and opaque
Playwright recording/trace scratch files are outside the admitted payload budget.
Trace output is imported incrementally through the capped store. Its run-local
finalization scratch is registered durably and removed only with proof of producer
completion; failed or unknown exports are retained for reconciliation. Screenshot/video evidence
also goes through store admission. A killed browser/host process can leave opaque
browser scratch behind; OS-enforced scratch quotas and crash reclamation remain
required before claiming a total-run physical disk bound. No post-hoc file-size
check is presented as such a bound.


### Video streaming and cleanup retries

Ephemeral CLI checkpoint video waits for Playwright finalization into the browser's
owned scratch directory, then checks its known size against the checkpoint and
remaining durable run budgets before reading the first chunk. It copies bounded
64 KiB chunks through `ArtifactStore.writeArtifactStream`; each write still checks
the quota. Hashing existing video/trace artifacts is incremental. Short, growing,
or failed streams never commit a checkpoint manifest. The existing
`videoCapture(): Promise<Uint8Array>` callback remains supported for SDK callers;
those callers own its allocation. Prefer `videoCaptureStream` for bounded reads.

A failed video scratch removal retains the browser session and runtime ownership,
even after Chromium disconnects. The structured error includes `cleanupPending`
and `scratchDirectory`; retry `session.stop` on the same live runtime (or
`BrowserRunner.stopSession` on the same runner). New playback and independent
managed writers remain blocked until cleanup succeeds. A stopped browser is not
reopened during cleanup retry. Finalized trace receipts survive scratch removal
failures and session-state persistence failures, and are recorded on retry. Host shutdown must report cleanup failures rather
than silently discarding the runtime. If that host exits or is killed, retained
in-memory cleanup ownership cannot reclaim files: offline operator cleanup and
crash reclamation remain separate requirements. The finalized disk copy and
Playwright encoder scratch remain outside admitted payload accounting; streaming
does not establish a physical disk quota.

A reported event-flush failure also retains cleanup ownership and any finalized
trace receipt until stop is retried. This preserves the trace and lets a transient
flush operation finish. Managed event append recovery is described below; the
volatile browser queue itself is not a durable queue. Irrecoverable trace-finalization
errors cannot be repaired by closing an already disconnected browser.

### Managed event append recovery

Run-scoped `ArtifactStore.createEventSink` writes a redacted append intent to the
existing quota SQLite database before appending NDJSON. The coordinator is restricted
to owner read/write permissions because it now contains redacted event bodies. At most one intent exists
per run. The serialized intent and future file bytes must fit the remaining artifact
budget simultaneously; the intent also remains subject to the existing accounting
SQLite page limit. This temporary overhead can reject a write earlier than a
payload-only estimate. Rejection is explicit; records are never truncated to fit.

Each intent binds the file identity, byte offset, complete-record prefix hash chain,
redacted payload digest and rollover count. New appends verify that the inspected
prefix still matches the opened file before admission. On reopen, the next managed
operation (or explicit `recoverEventWrites(runId)`) streams the old prefix and
compares every existing suffix byte. It appends only a missing suffix, syncs the
file, and commits counts and intent removal. Already-complete appends are not
repeated. Changed identity, missing files, changed prefixes or unrelated suffixes
fail closed and retain the intent; recovery never truncates external data. The
existing native SQLite run owner fences live competing processes throughout the
operation, including journal commits. This is recovery of one admitted append,
not deduplication of a caller submitting the same event again.

Before attempting event admission, storage persists a failure latch. Successful
admission/recovery restores its prior value; a rejected event remains recorded as
missing even after later writes succeed. `recoverEventWrites` returns this state.
Session shutdown records such runs as failed, including previously completed runs;
completed session-state and run-manifest writes check the latch in their write
transaction. A conflicting pending intent rejects shutdown instead of reporting
completion. Preserve that database and evidence for explicit operator investigation;
there is no automatic discard/reset or permission to truncate unknown bytes.

Admission begins when the latch is durably committed. An event still only in a
browser callback, a serialization failure before admission, or an unavailable
coordinator that cannot persist even the latch cannot be recovered by this journal.
Hosts must propagate those failures; they must not claim capture of never-admitted
events. Failure to persist a final manifest also remains a reported storage error.

The additive `event_journal_schema` version 1 migration creates append intents,
adds the failure latch and prefix-chain cache, and preserves existing caps and
files. **Stop every older writer before upgrading a shared artifact root.** Old
binaries do not enforce this schema version and cannot safely coexist with the new
protocol; the host must enforce this deployment barrier. Unknown future versions
are rejected. Migration cannot infer previously lost legacy events, so a migrated
zero latch is not retrospective proof of complete historical capture.

Files and their parent directories are synced before intent admission, and SQLite
uses FULL synchronous DELETE-journal commits. Acceptance covers independent process
SIGKILL and reopen on local SQLite, not physical power-loss certification or remote
filesystem semantics. Opaque browser scratch, total filesystem physical quota and
orphaned encoder scratch reclamation remain separate open requirements.

### Trace finalization retries

A successfully admitted trace ZIP is retained separately from temporary-file
cleanup. If scratch removal fails, the browser owner stays registered until an
explicit stop or trace retry removes that exact directory. Repeating a chunk
flush after cleanup or chunk restart failure returns the original admitted path
before capturing a new chunk, even if the caller supplies a new destination.
Retryable errors include the admitted relative trace path and cleanup status.
Failures before admission do not claim a recovered trace; stopped tracing is
marked inactive. A failed stop plus failed cleanup cannot replace the pending
scratch directory with a new capture.

This recovery belongs to the live process owner. It is not durable crash
reclamation, and does not impose an operating-system quota on opaque browser
profiles or capture scratch.


### Durable trace scratch recovery

Stop all older writers before upgrading to capture scratch schema 1. The existing
SQLite coordinator creates the additive registry; unknown future versions fail
closed. Mixed old/new writers and adoption of older global temp directories are
unsupported. Each generation reserves 4 KiB against its run cap, and the existing
SQLite page cap bounds coordinator growth. These bounds do not prevent an opaque
browser producer from exceeding physical disk capacity before finalization.

The trace exporter registers a private run-local directory before handing it to
Playwright. Successful awaited export seals its digest and size. Recovery verifies
directory identity and ownership marker before cleanup. Interrupted producing
records are quarantined: process death, age and lock availability do not establish
producer completion. No global temp directory sweep occurs.

Use `recoverTraceScratch(runId, cursor?, limit?)` for bounded pages (maximum 100).
It returns each generation's state, destination, digest, removal result and any
cleanup failure. Sealed output without an admitted destination is retained.
`reconcileTraceScratch(runId, id)` explicitly admits that sealed output under the
existing run cap. It never overwrites an unrelated destination; interrupted copies
resume only against their recorded inode and verified exact prefix. A crash
between exclusive file creation and identity commit remains a conflict requiring
host reconciliation, rather than guessing ownership.

After scratch removal, a `cleaned` record still retains the publication receipt.
Persist its destination in the host's session/report, then call
`acknowledgeTraceScratch(runId, destination)` to release registry metadata. Repeated
acknowledgement is harmless; changed destination bytes prevent acknowledgement.
The MCP runtime acknowledges only after its session update succeeds. Recovery does
not invent session links or discard unacknowledged receipts. Direct storage/browser
consumers must perform the same publication acknowledgement. Duplicate destination
receipts are rejected as ambiguous; use unique capture destinations.

This protocol covers explicit trace ZIP finalization only. Opaque browser profiles,
video encoder scratch, unknown producer reclamation and OS-enforced total physical
quotas remain separate requirements.
