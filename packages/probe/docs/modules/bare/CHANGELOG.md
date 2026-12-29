# Changelog

## Devroll 0.1.1

- `maxOwnershipSlots` defaults to 65536.
- Flow files may be links to a file inside the repository.
- An unknown page action is named when the flow is read.
- Checkpoints mask a quoted value or a single word assigned to a name with `authorization`.
- Event text hides the rest of the line after a name with `authorization` that ends at its `:` or `=`, so other fields on that line are hidden too. It also hides indented lines after it, and the next line when the rest of the line is empty. With an open quote or bracket it hides everything up to the line that closes it, or to the end of the text. The quote that ends a text around the header counts as an open one.
- Event text masks the whole word after `Bearer`, and after `Basic` when it holds an encoded user name and password.
- Masks in the Markdown report end with their field.
- A checkpoint of a page with a very large amount of credential values, such as login tokens, ends with an error and saves no file. This starts at about 2 million characters of such values, or at about 500,000 when they contain escapes such as `%2F` or `\/`. For some values this is earlier than in 0.1.0.
- `ArtifactStore.writeReport` hides the rest of a line after a name with `authorization` in Markdown passed to it.

## Devroll 0.1.0

The CLI is now `devroll probe`. The SDK ships as `@devroll/probe`.
Install browsers with `devroll probe browsers install`.

## Legacy @probefn/cli 0.1.0

- First public release, as `@probefn/cli`: the `probefn` command and its MCP server (`probefn mcp serve --stdio`),
  with the ProbeFn runtime bundled into the one package.
- Playwright is a dependency, but browsers are not downloaded on install: run `npx @probefn/cli browsers install`.
