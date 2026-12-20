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

/** The email pattern agents have always been shown. zod 4.6 prints an equivalent one. */
const EMAIL_PATTERN = String.raw`^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-\.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$`;

/**
 * JSON Schema for a published tool, in the spelling agents already accept. From
 * zod 4.5 a union of plain types prints as `"type": ["string", "number"]`, which
 * not every agent platform is known to accept, and 4.6 reworded the email pattern.
 * Both mean the same as before, so keep the old text. Validation still uses zod's
 * own rules. This edits the output because zod joins the types after `override`.
 */
function publishedSchema(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { io,
    override: ({ zodSchema, jsonSchema }) => { if (enforcedOnly.has(zodSchema)) delete jsonSchema.additionalProperties; } }) as Record<string, unknown>;
  keepSpelling(json);
  return json;
}

/** Rewrites the two spellings described above, in place. */
export function keepSpelling(node: unknown): void {
  if (!node || typeof node !== "object") return;
  const schema = node as Record<string, unknown>;
  if (Array.isArray(schema.type)) {
    schema.anyOf = schema.type.map(type => ({ type }));
    delete schema.type;
  }
  if (schema.format === "email" && schema.pattern === z.regexes.email.source) schema.pattern = EMAIL_PATTERN;
  Object.values(schema).forEach(keepSpelling);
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
        inputSchema: registered.inputSchema ? publishedSchema(registered.inputSchema as z.ZodType, "input") : { type: "object", properties: {} },
        ...(registered.outputSchema ? { outputSchema: publishedSchema(registered.outputSchema as z.ZodType, "output") } : {}),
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
