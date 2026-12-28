import { McpFnError, type McpFnObjectSchema, type McpFnRequestExtra, type McpFnToolDefinition } from "@mcpfn/core";
import { z } from "zod";

type CallToolResult = Awaited<ReturnType<McpFnToolDefinition["handler"]>>;

export interface DefineToolOptions<TContext, Schema extends z.ZodType> {
  readonly name: string;
  readonly title?: string;
  /** Written for an agent: when to use the tool and what comes back. */
  readonly description: string;
  /** A zod object schema. It is published as JSON Schema and parses the arguments before the handler runs. */
  readonly input: Schema;
  readonly annotations?: McpFnToolDefinition<TContext>["annotations"];
  handler(args: z.output<Schema>, context: TContext, extra: McpFnRequestExtra): CallToolResult | Promise<CallToolResult>;
}

/** A tool failure the caller can act on. The code and message reach the agent as they are. */
export function toolError(code: string, message: string, details?: unknown): McpFnError {
  return new McpFnError(code, message, details);
}

function jsonSchemaOf(name: string, schema: z.ZodType): McpFnObjectSchema {
  const json = z.toJSONSchema(schema, { target: "draft-7", io: "input" }) as Record<string, unknown>;
  delete json.$schema;
  if (json.type !== "object") throw new TypeError(`Tool ${name} needs an object input schema`);
  return json as McpFnObjectSchema;
}

/** Defines a registry tool from a zod schema: one definition serves MCP and the command line. */
export function defineTool<TContext, Schema extends z.ZodType>(options: DefineToolOptions<TContext, Schema>): McpFnToolDefinition<TContext> {
  const { input, handler } = options;
  return {
    name: options.name,
    ...(options.title === undefined ? {} : { title: options.title }),
    description: options.description,
    inputSchema: jsonSchemaOf(options.name, input),
    ...(options.annotations === undefined ? {} : { annotations: options.annotations }),
    handler(args, context, extra) {
      const parsed = input.safeParse(args);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw toolError("invalid_arguments", `Invalid arguments for ${options.name}${issue ? `: ${issue.path.join(".") || "input"}: ${issue.message}` : ""}`);
      }
      return handler(parsed.data, context, extra);
    },
  };
}
