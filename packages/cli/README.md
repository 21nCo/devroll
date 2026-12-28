# @devroll/cli

Devroll's installed executable brings together local development, browser flows, and code review, formerly DevFn, ProbeFn, and ReviewFn. It also serves Devroll tools over MCP.

Requires Node.js 22.13.0 or newer. On Node 22, Probe commands print an "SQLite is an experimental feature" notice on stderr, because they store sessions in Node's built-in SQLite.

```sh
npm install --global @devroll/cli
devroll --help
```

Run `devroll mcp` to serve the tools over stdio. From the server's starting directory, review project configuration and run `devroll mcp trust FILE...`. Trust applies to the exact contents. Record it again after edits.

For setup, command examples, and the pull request Action, see the [Devroll README](https://www.npmjs.com/package/devroll). In CI, install the exact CLI version or use the pinned Action.
