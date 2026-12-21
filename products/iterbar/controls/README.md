# @iterbar/controls

Framework-neutral dev controls for Iterbar. A dev control is a button,
choice, switch or readout a page registers in code, beside the handler it
runs: "+ Urgent ask (mock)", "Signed-in role", "Offline mode". The registry
keeps them on the page API as `window.__ITERBAR__.controls`, so the Iterbar
bar and the daemon can list, run and read them.

It is meant for development builds only. Handlers stay in the page: the
registry lists definitions and states, never handlers.

```ts
import { registerDevControl } from "@iterbar/controls";

const disposers = [
  registerDevControl(
    { id: "inbox.add-urgent", label: "+ Urgent ask (mock)", group: "Inbox", kind: "action" },
    () => inbox.add(mockUrgentAsk()),
  ),
  registerDevControl(
    {
      id: "session.role",
      label: "Signed-in role",
      group: "Session",
      kind: "select",
      options: [{ id: "owner", label: "Owner" }, { id: "viewer", label: "Viewer" }],
      initial: "owner",
    },
    (role) => session.setRole(role),
  ),
  registerDevControl(
    { id: "network.offline", label: "Offline mode", group: "Network", kind: "toggle" },
    (offline) => network.setOffline(offline),
  ),
  registerDevControl(
    { id: "inbox.count", label: "Asks in the inbox", group: "Inbox", kind: "value" },
    (emit) => inbox.subscribe((asks) => emit(asks.length)),
  ),
];

// Hot module replacement: unregister this module's controls before it is replaced.
import.meta.hot?.dispose(() => disposers.forEach((unregister) => unregister()));
```

## Kinds

| Kind | Options | State | A run |
| --- | --- | --- | --- |
| `action` | none | always `null` | calls the handler with the run's input (any JSON, or nothing) |
| `select` | `options: [{ id, label }]`, `initial` (default: the first option) | the chosen option's id | calls the handler with the option id; the state changes when the handler returns |
| `toggle` | `initial` (default `false`) | the boolean | calls the handler with `true` or `false` (without input, the opposite of the state); the state changes when the handler returns |
| `value` | none | the last value its source emitted, `null` before that | cannot run |
| `time` | `options: { presets: [{ label, time }] }` | the dev clock's `{ time, offset, frozen }` | moves, freezes or resets the dev clock, then calls the handler (optional) with the new time |
| `number` | `options: { min?, max?, step?, unit? }`, `initial` (default: `min`, else 0) | the number | calls the handler with a number in bounds and on a step counted from `min` (or 0); the state changes when the handler returns |
| `date` | `options: { min?, max? }` as ISO dates, `initial` (default `null`) | the date as `YYYY-MM-DD` | calls the handler with an ISO date (`YYYY-MM-DD`, a real calendar day in years 0001 to 9999) in bounds; the state changes when the handler returns |

```ts
registerDevControl(
  { id: "api.latency", label: "API latency", group: "Network", kind: "number", options: { min: 0, max: 5000, step: 50, unit: "ms" } },
  (ms) => setMockLatency(ms),
);
registerDevControl(
  { id: "billing.renewal", label: "Renewal date", group: "Billing", kind: "date", options: { min: "2026-01-01" } },
  (date) => setMockRenewal(date),
);
```

The Dev sheet shows a number as a number field with its unit and a date as a
date picker, each with its bounds under it. What is typed applies on Enter or
when the field is left (a date chosen in the picker applies at once); a value
the control refuses shows its error under it.

A `value` control's handler is its source: it is called once when the control
registers, calls `emit` with each new JSON value, and may return a function
that stops it, called when the control is unregistered or replaced.

Handlers may return a promise; the run finishes when it settles. Runs of one
select or toggle take turns, each starting once the previous one has settled,
so two quick flips of a toggle turn it on and off again. A run waiting for its
turn uses whichever registration of the id is current when the turn comes, and
is refused (`unknown_control`) if the id was unregistered meanwhile. A run that
finishes after a hot update replaced its control still sets the replacement's
state, since its handler has changed the page. A control's state is
always JSON and is handed out frozen.

## The dev clock

Apps that read the time through Iterbar's dev clock can have it moved or
frozen from the bar, without touching `Date` or the system clock: only code
that calls `now()` sees the dev time.

```ts
import { getDevClock, now, registerDevControl } from "@iterbar/controls";

const dueSoon = (task) => task.due - now() < 60 * 60 * 1000;

registerDevControl({
  id: "app.time",
  label: "App time",
  group: "Time",
  kind: "time",
  options: { presets: [{ label: "Jump to 17:00", time: "17:00" }] },
});

getDevClock().onChange(() => rerender());
```

`now()` returns milliseconds since the epoch, like `Date.now()`: the real
time plus the dev offset, or the frozen time. The page's clock,
`getDevClock()`, also has:

- `setOffset(ms)`: the dev time is `ms` from the real time.
- `setTime(time)`: a `Date`, milliseconds, an ISO 8601 date-time (read in the
  page's time zone when it names none) or a time of day such as `"17:00"`,
  which lands on that time of the dev clock's current date in the page's time
  zone. A time of day a daylight-saving change skips lands after the jump, as
  `Date` puts it.
- `freeze()` and `unfreeze()`: stop the dev time, and run on from where it
  stopped.
- `update({ time?, frozen? })`: sets the time and freezes or unfreezes the
  clock in one change, so listeners hear only the result.
- `reset()`: back to the real time, running.
- `state()`: `{ time, offset, frozen }`.
- `onChange(listener)`: calls `listener` with the state once per change (not
  for a call that changes nothing) and returns the function that stops it. A
  change a listener makes is delivered after the current one has reached every
  listener.

The offset is elapsed time, so a moved clock stays the same distance from the
real time across a daylight-saving change. Copies of the package loaded by
different bundles share one clock.

A date-time must name a real calendar day: February 30 is refused, not
moved into March.

A `time` control lists its `presets` and the clock's state, with `time` as an
ISO 8601 timestamp. A run's input is a time (`"17:00"`, a date-time or
milliseconds) to move the clock there, an object with `time`, `frozen` or
both to also freeze or unfreeze it, or no input at all to reset it; other
input, including `{}`, is refused with
`invalid_input`. The clock moves before the handler runs, so a handler that
throws records a failed run but leaves the clock moved. Changes the app makes
to the clock reach the bar too. A control registers at most 20 presets.

## Registration

Controls are kept by id, which is 1 to 64 letters, digits, `.`, `_`, `:` or
`-`, starting with a letter or digit. Registering an id again replaces the
earlier registration, as a hot update does: the new handler takes over, a
select keeps its choice when the new options still have it, and a toggle keeps
its setting. The registry also remembers the last state of an unregistered
control, so the pattern above, which unregisters in `dispose` before the new
module registers again, keeps those states too. Each `registerDevControl` call
returns an unregister function that removes that registration only, so calling
an earlier registration's function after the id was registered again does
nothing.

Without a browser window (server-side rendering), `registerDevControl` checks
the definition and registers nothing.

A control without a `group` is listed under `General`. A page may register
at most 256 controls and a select may declare at most 100 options. An invalid
definition throws a `DevControlError` with the code `invalid_definition`.

## The page API

`registerDevControl` uses the page's shared registry, which adds `controls`
to `window.__ITERBAR__` (the page API from `@iterbar/variants`, set up on
first use if the page has no slots yet):

- `list()`: every control's `id`, `label`, `group`, `kind`, a select's
  `options`, a time control's `presets`, a number or date control's `bounds`
  (the `min`, `max`, `step` and `unit` it set), and its `state`.
- `run(id, input?)`: runs a control and resolves with its action log entry.
  It rejects with a `DevControlError`, without running anything, for an id
  that is not registered (`unknown_control`), a `value` control
  (`not_runnable`), an option the select does not declare (`invalid_option`),
  or input that is not JSON, not a toggle's boolean, not a time control's
  input, or a number or date its control does not take (`invalid_input`).
- `state(id)`: the control's current state.
- `log()`: the action log.
- `subscribe(listener)`: calls `listener` with a frozen `{ controls, log }`
  after every change, in order (a change a listener makes is delivered once the
  current snapshot has reached every listener), and returns the unsubscribe
  function.

- `presets()`: the project's presets, from its controls config.
- `runPreset(id)`: runs a preset's steps in order, each once the previous one
  has finished, and resolves with `{ preset, ok, runs, stoppedAt? }`. It stops
  at the first step that is refused (an unregistered control, an option the
  select does not declare) or whose handler throws; `stoppedAt` names that
  step's `index` (from 0), `control`, `error` and, for a refusal, its `code`.
  It rejects with `unknown_preset` for an id the config does not list.
- `groups()`: the groups that have controls, in display order: the config's
  `groups` first, then the others in the order they were registered.
- `shortcut()`: the Dev sheet's key combination from the config, or `null`.

### Sync state from the page

When the page changes a setting itself, for example after a URL change, use
`getDevControlsRegistry().setState("session.role", "viewer")` to update a
registered select, or pass `true` or `false` for a toggle. Each changed value
is visible immediately and publishes one snapshot with the full control
definition. Setting the current value publishes nothing. The setter never
calls a handler or adds a log entry. Runs still apply their state when their
handlers finish successfully.

The setter throws `unknown_control` for an unregistered id, `invalid_option`
for an undeclared select option, and `invalid_input` for other control kinds
or invalid toggle values. Call it from dev-only code after registration. If a
bundle with an older `@iterbar/controls` created the page's registry first, the
page keeps that one registry and the setter throws `not_runnable`: use one
version of `@iterbar/controls` in every bundle.

## The project config

Presets, group order and the shortcut come from the project's config, which
the `@iterbar/vite` plugin's `controls` option serves to the page with the
bar. A page the plugin does not serve can set it with
`setDevControlsConfig({ presets, groups, shortcut })`. Without one, a page has
no presets, groups keep their registration order, and there is no shortcut.

## The action log

Each run is recorded with its `seq`, the control `id`, the `input` the
handler got, the start `time`, and either its JSON `result` (`ok: true`) or
the message of the error the handler threw (`ok: false`). Entries are frozen
copies: the handler gets its own copy of the input, so changing it does not
change the log. A throwing handler
does not change the control's state or the rest of the registry. The page
keeps the last 50 runs.

`createDevControlsRegistry()` makes a registry that is not installed
anywhere, for tests; `installControlsApi(registry, pageApi)` installs one by
hand.

## Production builds

Production output has no dev controls. The package's `production` export
condition, and `iterbar()` from `@iterbar/vite` in every `vite build`, resolve
`@iterbar/controls` to a module with the same exports and no registry:
`registerDevControl` keeps and calls nothing and returns an unregister function
that does nothing, `getDevControlsRegistry()` lists no controls and installs no
page global, `setDevControlsConfig` keeps nothing (so presets list empty), and
`installControlsApi` returns false. The dev clock stays: `now()` reads the
real time unless code moves the clock itself. The bundler drops a
handler written inline in the `registerDevControl` call with the call. A
handler kept elsewhere (in an object of handlers, or passed through a dynamic
`import()` of the package) never runs but can stay in the bundle as unused
code, so keep dev-only data inside the inline handler or behind
`import.meta.env.DEV`. `iterbar check` fails a build whose output still
contains the registry or imports the package at runtime. Production source
maps with `sourcesContent` still carry the app's own source, handlers
included.

Import `@iterbar/controls` only from the app's own code, the code its build
bundles. The swap and `iterbar check` cover only the imports the build
resolves. A server build leaves packages in `node_modules` external by
default, so if a dependency the server build keeps external imports
`@iterbar/controls`, Node loads that import when the server runs, with the
development registry, and `iterbar check` can't see it. If a package of your
own must import it, list that package in `ssr.noExternal` so the build
bundles it, or run the server with `node --conditions=production`, which
selects the production module.
