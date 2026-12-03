# Iterbar agent skills

- `iterbar` teaches a coding agent (Claude Code, Codex, Cursor) the Iterbar feedback loop: create variants of a
  section in a slot, iterate on the comments users leave in the dev bar, and collapse a slot to the chosen variant.
  It uses the tools of `iterbar mcp`; [iterbar/references/setup.md](iterbar/references/setup.md) shows how to put
  the command on `PATH` and register the server.

If you're switching Claude Code to a project copy or link, move any personal skill that exposes `/iterbar`
out of `~/.claude/skills/` first. Check the folder name and the skill's `name` field. Claude Code
[gives personal skills precedence](https://code.claude.com/docs/en/skills#resolve-skills-that-share-a-name)
when a project skill uses the same name.

## Install from the CLI

Use the default user scope to reuse the same skill across your projects. From your project root, run
`npx iterbar init --agent claude` (or `codex`, `cursor`, `all`). The command copies the skill bundled in
`@iterbar/cli` and sets up the MCP server as described in the [setup guide](iterbar/references/setup.md).

Use project scope to keep the skill with one project, for example when sharing a project-specific version with your
team. Run one of these commands from that project's root:

```bash
npx iterbar init --agent claude --scope project
npx iterbar init --agent cursor --scope project
```

Claude Code uses `.claude/skills/iterbar` and Cursor uses `.cursor/skills/iterbar`. For Codex,
`iterbar init` always installs into `${CODEX_HOME:-$HOME/.codex}/skills/iterbar`, including when
you pass `--agent all --scope project`.

## Link a Devroll checkout

The source skill lives in [`products/iterbar/skills/iterbar`](iterbar/). Link the whole directory so the agent
can read `SKILL.md` and its references, and edits take effect in the linked skill. The links below assume the
destination `iterbar` entry is absent. Follow the [setup guide](iterbar/references/setup.md) to register the MCP
server separately.

To use the checkout's skill in this Devroll worktree with Claude Code, run from the Devroll root:

```bash
mkdir -p .claude/skills
ln -s ../../products/iterbar/skills/iterbar .claude/skills/iterbar
```

The relative target is resolved from `.claude/skills/`, so it stays valid if you move the checkout. To ignore the
local symlink while allowing real skill directories to be committed, add these two lines to the file shown by
`git rev-parse --git-path info/exclude`:

```gitignore
/.claude/skills/iterbar
!/.claude/skills/iterbar/
```

To link from a different project's root, use the same destination and an absolute target pointing to the source
directory in your Devroll checkout. For a team installation in a separate repository, run the CLI's project copy
in each checkout or commit the copied skill directory, including its references.

Use a user-level link when you want sessions in multiple projects to follow the same Devroll checkout. Run the
following from the Devroll root.

For Codex:

```bash
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills"
ln -s "$PWD/products/iterbar/skills/iterbar" "${CODEX_HOME:-$HOME/.codex}/skills/iterbar"
```

For Claude Code:

```bash
mkdir -p "$HOME/.claude/skills"
ln -s "$PWD/products/iterbar/skills/iterbar" "$HOME/.claude/skills/iterbar"
```

For Cursor (which also loads skills from `~/.claude/skills` and the default `~/.codex/skills`, not a custom
`CODEX_HOME`):

```bash
mkdir -p "$HOME/.cursor/skills"
ln -s "$PWD/products/iterbar/skills/iterbar" "$HOME/.cursor/skills/iterbar"
```
