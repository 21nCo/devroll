# Changelog

## Unreleased

- Flow diagnostics list known page actions for an empty action and identify loops in flow-file links.
- Session startup counts existing ownership slots once under the registry lock. Session reads accept absolute artifact paths through a link to the repository.
- Layout comparisons report each missing control and match unique test IDs before comparing positions.
- Flow URL checks retain the last address they read at the deadline. Network URL checks match addresses in batches under the existing pattern time limit.

## Devroll 0.1.1

- `maxOwnershipSlots` defaults to 65536.
- Flow files may be links to a file inside the repository.
- An unknown page action is named when the flow is read.
- Checkpoints mask a quoted value or a single word assigned to a name with `authorization`.
- Event text hides the rest of the line after a name with `authorization` that ends at its `:` or `=`, so other fields on that line are hidden too. It also hides indented lines after it, and the next line when the rest of the line is empty. With an open quote or bracket it hides everything up to the line that closes it, or to the end of the text. The quote that ends a text around the header counts as an open one.
- Event text masks the whole word after `Bearer`, and after `Basic` when it holds an encoded user name and password.
- Masks in the Markdown report end with their field.
- A checkpoint of a page with a very large amount of credential values, such as login tokens, ends with an error and saves no file. Where this starts depends on how the page writes the values; it can be as low as a few hundred thousand characters. For some values this is earlier than in 0.1.0.
- `ArtifactStore.writeReport` hides the rest of a line after a name with `authorization` in Markdown passed to it.

## Devroll 0.1.0

The CLI is now `devroll probe`. The SDK ships as `@devroll/probe`.
Install browsers with `devroll probe browsers install`.

## Legacy @probefn/cli 0.1.0

- First public release, as `@probefn/cli`: the `probefn` command and its MCP server (`probefn mcp serve --stdio`),
  with the ProbeFn runtime bundled into the one package.
- Playwright is a dependency, but browsers are not downloaded on install: run `npx @probefn/cli browsers install`.
