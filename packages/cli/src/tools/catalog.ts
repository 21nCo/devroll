import { defineTool, type ToolSet } from "@devroll/tools";
import { z } from "zod";
import { tools } from "../catalog.js";
import type { ToolContext } from "../contracts.js";

export const catalogTools: ToolSet<ToolContext> = {
  name: "catalog",
  tools: [
    defineTool({
      name: "devroll_list",
      description: "List Devroll products",
      input: z.strictObject({}),
      annotations: { readOnlyHint: true },
      handler() {
        const result = { ok: true, tools: [...tools] };
        return {
          structuredContent: result,
          content: [{ type: "text", text: JSON.stringify(result) }],
          isError: false,
        };
      },
    }),
  ],
};
