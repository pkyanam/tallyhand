/** Publish OpenAI's top-level auth descriptor through the SDK's public handler API.
 * SDK 2.2 keeps only its known descriptor fields in the default tools/list handler.
 * Tallyhand registers Zod schemas and a fixed catalog before connecting a transport.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const isPreviewFlag = (name: string) => /^(dry[-_]?run|preview)$/i.test(name);
const enforcedOnly = new WeakSet<object>();

/**
 * Tool input that refuses a field it does not know, by name. Dropping one and
 * reporting success tells an agent that an edit happened when it did not.
 *
 * The catalog leaves out `additionalProperties: false` for these schemas: on 80
 * tools it costs about 2 KB, and past the host's size limit tools disappear
 * (see catalog-byte-budget.test.ts). The refusal names the accepted fields.
 */
export function toolInput<T extends z.ZodRawShape>(shape: T) {
  const accepted = Object.keys(shape);
  const schema = z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const unknown = (issue as unknown as { keys: string[] }).keys;
      return `Unknown field ${unknown.map(key => JSON.stringify(key)).join(", ")}; nothing was changed. ${
        unknown.some(isPreviewFlag) && !accepted.includes("dryRun") ? "This tool has no preview here. " : ""}${
        accepted.length > 0 ? `Accepted fields: ${accepted.join(", ")}` : "This tool takes no arguments"}`;
    },
  });
  enforcedOnly.add(schema);
  return schema;
}

export class TallyhandMcpServer extends McpServer {
  private readonly catalog: Array<() => Record<string, unknown>> = [];

  constructor(...args: ConstructorParameters<typeof McpServer>) {
    super(...args);
    const register = this.registerTool.bind(this);
    this.registerTool = ((name: string, config: any, callback: any) => {
      const registered = register(name, config, callback);
      this.catalog.push(() => ({
        name,
        title: registered.title,
        description: registered.description,
        inputSchema: registered.inputSchema ? z.toJSONSchema(registered.inputSchema as z.ZodType, { io: "input",
          override: ({ zodSchema, jsonSchema }) => { if (enforcedOnly.has(zodSchema)) delete jsonSchema.additionalProperties; } }) : { type: "object", properties: {} },
        ...(registered.outputSchema ? { outputSchema: z.toJSONSchema(registered.outputSchema as z.ZodType, { io: "output" }) } : {}),
        annotations: registered.annotations,
        icons: registered.icons,
        execution: registered.execution,
        _meta: registered._meta,
        securitySchemes: registered._meta?.securitySchemes,
        enabled: registered.enabled,
      }));
      return registered;
    }) as typeof this.registerTool;
  }

  installToolCatalog(observe?: (tools: ReadonlyArray<Record<string, unknown>>) => void): void {
    this.server.setRequestHandler("tools/list", () => {
      const tools = this.catalog.map(read => read()).filter(tool => tool.enabled).map(({ enabled: _enabled, ...tool }) => tool as any);
      observe?.(tools);
      return { tools };
    });
  }
}
