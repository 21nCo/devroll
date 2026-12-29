# Changelog

## Devroll 0.1.1

- `maxOwnershipSlots` defaults to 65536.
- Flow files may be links to a file inside the repository.
- An unknown page action is named when the flow is read.
- Checkpoints mask a quoted value or a single word assigned to a name with `authorization`. Event text masks the whole value.
- Event text masks an encoded user name and password after `Basic`.

## Devroll 0.1.0

The CLI is now `devroll probe`. The SDK ships as `@devroll/probe`.
Install browsers with `devroll probe browsers install`.

## Legacy @probefn/cli 0.1.0

- First public release, as `@probefn/cli`: the `probefn` command and its MCP server (`probefn mcp serve --stdio`),
  with the ProbeFn runtime bundled into the one package.
- Playwright is a dependency, but browsers are not downloaded on install: run `npx @probefn/cli browsers install`.
