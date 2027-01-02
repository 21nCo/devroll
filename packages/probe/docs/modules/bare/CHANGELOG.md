# Changelog

## Unreleased

- Flow diagnostics list known page actions for an empty action and identify loops in flow-file links.
- Session startup counts existing ownership slots once under the registry lock. Session reads accept absolute artifact paths through a link to the repository.
- Layout comparisons report each missing control and match unique test IDs before comparing positions.
- Flow URL checks retain the last address they read at the deadline. Network URL checks match addresses in batches under the existing pattern time limit.
- Event text, reports and checkpoints mask the value after a name such as `password`, `api_key` or `accessToken` in the forms `name: value`, `"name": "value"`, `X-Api-Key: value` and `Cookie: ...`. One or two ordinary words after a colon are masked too; a sentence stays readable.
- Checkpoints read scripts and attributes such as `onclick` as code, and `<style>` elements and `style` attributes as style rules, so `password: form.value` and `--token: 12px` stay.
- An element whose `name`, `property`, `itemprop` or `http-equiv` names a login value has its `content` or `value` masked.
- Checkpoints mask the whole value of an authorization header, with any scheme, and its copies with and without the scheme. After a colon, a name that ends with a word such as `endpoint`, `url` or `status`, for example `authorization_endpoint`, is an ordinary field and its value stays readable unless it holds a secret that Probe recognizes in another way. Names that code uses to look a value up or encode it, such as `getItem('access_token')` or `toString('base64')`, stay readable where the text of the page repeats them.
- Checkpoints mask a property name of a custom snapshot that holds a credential. Names that would become the same get a number, such as `[REDACTED]_2`.
- Checkpoints have no limit on the number or length of longer secret values. Values of up to seven characters have one together; the error for it says what helps and has `retryable: false`.
- The accessibility tree that `app.tree` stores on macOS masks recognized secrets and the text values of elements whose identifier or title names a login value.
- Audit findings and visual comparisons mask the name of an element on its own and keep the measurement after it.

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
