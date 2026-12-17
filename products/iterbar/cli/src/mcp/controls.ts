import { controlIdSchema, pageUrlSchema } from "@iterbar/core";
import { z } from "zod";
import { agentAuthor, run, success, type ToolContext } from "./tools.js";

const pageUrl = pageUrlSchema.optional().describe(
  "Only the dev page at this URL; by default the page that connected most recently.",
);

/**
 * The dev controls tools: an agent lists, runs and reads the controls a connected dev page declared in code. Every
 * request goes through the project's daemon with its token; a run names a declared control and passes data to its
 * handler, never code, and is stored with the agent's name.
 */
export function registerControlTools(context: ToolContext): void {
  const { server, client } = context;

  server.registerTool("list_controls", {
    title: "List Iterbar dev controls",
    description:
      "List the dev controls of the dev page connected to Iterbar (the app open in the browser with the dev server " +
      "running): each control's id, label, group, kind (action, select, toggle, value, time, number, date, or a newer " +
      "kind), a select's options, a number or date control's bounds (min, max, step, unit) and its current state, " +
      "with the project's group order and presets. Fails with no_page when no dev page is connected.",
    inputSchema: { pageUrl },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (input) => run(context, async () => {
    const { pageUrl: listedPage, controls, groups, presets } = await client.listControls(input.pageUrl);
    return success({ pageUrl: listedPage, controls, ...(groups ? { groups } : {}), ...(presets ? { presets } : {}) });
  }));

  server.registerTool("run_control", {
    title: "Run an Iterbar dev control",
    description:
      "Run one dev control the connected page declared: an action with optional JSON input, a select with the id of " +
      "one of its options, a toggle with true, false or no input (which flips it), a number within its bounds and on its " +
      "step, or a date as YYYY-MM-DD within its bounds. Value controls are read-only. " +
      "The page runs the control's own handler; the input is only data for it. Returns the stored run (ok, result or " +
      "error, the control's new state) and records it with your name next to the feedback. Fails with " +
      "unknown_control for an id the page did not declare, invalid_input for input the control does not take, " +
      "no_page when no dev page is connected and control_timeout when the page does not answer within 10 seconds.",
    inputSchema: {
      controlId: controlIdSchema.describe("The control's id, as list_controls returns it."),
      input: z.unknown().optional().describe("JSON input for the control (see above)."),
      pageUrl,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, (input) => run(context, async () => {
    const stored = await client.runControl(input.controlId, input.input, agentAuthor(server).name, input.pageUrl);
    return success({ run: stored });
  }));

  server.registerTool("get_control_state", {
    title: "Read Iterbar dev control state",
    description:
      "Read the current state of one dev control on the connected page (a select's option id, a toggle's boolean, a " +
      "value's latest value), or of every control when no id is given.",
    inputSchema: {
      controlId: controlIdSchema.optional().describe("The control's id; every control when left out."),
      pageUrl,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (input) => run(context, async () => {
    const { pageUrl: readPage, states } = await client.getControlState(input.controlId, input.pageUrl);
    return success({ pageUrl: readPage, states });
  }));
}
