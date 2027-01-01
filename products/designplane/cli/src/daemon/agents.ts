import { DEFAULT_FRAMES_DIRECTORY } from "@designplane/core";
import { codexMcpRegistration, homeMcpRegistration, listsMcpServer, type CodexHome, type CodexRegistration, type HomeMcpRegistrationOptions } from "@devroll/iteration/server";

export const MCP_SERVER_NAME = "designplane";

/** The Designplane tools that change nothing in the project. A read-only thread may use these without asking. */
const READING_TOOLS = new Set(["check", "get_selection", "get_thread", "list_frames", "list_projects", "list_threads", "read_frame", "screenshot_frame", "wait_for_thread"]);

/**
 * Whether the built-in agent may use a tool without asking: Designplane's own tools, which only touch frames and
 * threads of this project. A read-only thread gets the ones that read.
 */
export function ownToolAllowed(toolName: string, permission: "edit" | "read-only"): boolean {
  const prefix = `mcp__${MCP_SERVER_NAME}__`;
  if (!toolName.startsWith(prefix)) return false;
  return permission === "edit" || READING_TOOLS.has(toolName.slice(prefix.length));
}

/** How an agent starts this project's Designplane MCP server: this package's own command line, run with node. */
export function mcpServerCommand(cliFile: string, projectRoot: string): { command: string; args: string[] } {
  return { command: process.execPath, args: [cliFile, "mcp", "--project", projectRoot] };
}

/** What the built-in agent is told on top of its own instructions: a compact form of the Designplane skill. */
export function agentSystemPrompt(framesDirectory: string = DEFAULT_FRAMES_DIRECTORY): string {
  return [
    "You are working inside Designplane, a canvas that shows this project's frames as live tiles. The user sees every change through hot reload a moment after you save a file, and reads your reply in a thread beside the canvas.",
    `Frames are real components in ${framesDirectory}/<screen>/<name>.frame.svelte (or .frame.tsx), each with a default-exported component and lower-case names with hyphens. A new file there appears on the canvas by itself. Frames are presentational: no $app/* imports, no load data, no server code. Use the project's own components, styles and tokens.`,
    "Design for 390, 768 and 1440 pixel widths: mobile first, no fixed widths, no horizontal scroll.",
    "When the user asks for alternatives, put them in an Iterbar <Variants slot=\"...\" variants={{ a: A, b: B }} default=\"a\" /> slot inside the frame, with two or three options. When the user picks one, keep it and delete the others and the slot.",
    "The canvas also shows each screen as one whole page: its frames stacked top to bottom in the layout's frame order. To change that order use the set_layout tool; screenshot_frame with id screen:<screen> shows the whole page in one call.",
    "A screen that is a page of the app has that page's path in the layout (landing is /, pricing is /pricing; list_frames shows it, set_layout sets it). Write links between pages as plain links to those paths, such as <a href=\"/pricing\">: in a preview they lead to the other screen's preview, and they are already right when the frames move into the app.",
    "When a designplane MCP server is available, prefer its tools (write_frame returns diagnostics and a screenshot in one call).",
    "Read and search files with your file tools and the designplane tools, not with shell commands: a shell command stops and waits for the user to approve it.",
    "Keep every edit inside this project. Do not start, stop or restart dev servers, and do not install packages unless asked. Do not edit .designplane/ or designplane.json.",
    "Reply briefly: what you changed and anything the user must decide. No code listings unless asked.",
  ].join("\n");
}

/** Whether `codex mcp list` output names the server; it accepts the JSON form and the table form. */
export function listsServer(output: string, name: string = MCP_SERVER_NAME): boolean {
  return listsMcpServer(output, name);
}

export type { CodexHome, CodexRegistration };

/**
 * Codex reads MCP servers from its home, so the server is registered there with `codex mcp add` instead of being
 * passed per session. Other agents get the server per session and need nothing here.
 */
export function codexRegistration(cliFile: string, executable = "codex"): CodexRegistration {
  // A home holds one entry for every project, so the entry names no project: the server works on the directory
  // Codex is started in, which is the project of the thread.
  return codexMcpRegistration({ name: MCP_SERVER_NAME, command: [process.execPath, cliFile, "mcp"], executable });
}

/**
 * `codexRegistration` for every agent the daemon runs that reads MCP servers from its home, with the commands each
 * adapter names. Agents that take servers per session need nothing.
 */
export function homeRegistration(cliFile: string, adapters: HomeMcpRegistrationOptions["adapters"], codexExecutable?: string): CodexRegistration {
  return homeMcpRegistration({ name: MCP_SERVER_NAME, command: [process.execPath, cliFile, "mcp"], adapters, executables: { codex: codexExecutable } });
}
