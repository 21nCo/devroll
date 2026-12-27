export const commandHelp = {
  help: "Usage: devroll help [--json]\n",
  version: "Usage: devroll version [--json]\n",
  list: "Usage: devroll list [--json]\n",
  mcp: "Usage: devroll mcp [--stdio]\n       devroll mcp trust FILE...\n",
  mcpTrust: "Usage: devroll mcp trust FILE...\n",
};

export function help(version: string): string {
  return `Devroll ${version}

Usage: devroll <command> [options]

  up       Start this worktree's development environment
  down     Stop the selected runtime
  ps       Show processes, services, ports and health
  logs     Read process, task and service logs
  doctor   Diagnose the development environment
  dev      Configure local environments, routes and tunnels
  probe    Run browser flows and inspect captured evidence
  review   Review a change locally or gate it in CI
  list     List Devroll products
  mcp      Serve Devroll tools over stdio or record configuration trust

Run devroll <command> --help for options.
`;
}
