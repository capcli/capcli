import { type OpenApiOpLock, assertEntityId, cmpLex, validateResourceSpecCore } from "@capcli/protocol";
import { assertResourceEntityIdCore } from "./openapi-parse.core";

const renderSchemaDsl = (node: OpenApiOpLock["req"]): string => {
  switch (node.kind) {
    case "primitive":
      return `s.${node.primitive}()`;
    case "enum":
      return `s.enum(${JSON.stringify(node.values)})`;
    case "literal":
      return `s.literal(${JSON.stringify(node.value)})`;
    case "array":
      return `s.array(${renderSchemaDsl(node.items)})`;
    case "optional":
      return `s.optional(${renderSchemaDsl(node.inner)})`;
    case "nullable":
      return `s.nullable(${renderSchemaDsl(node.inner)})`;
    case "io_reply":
      return `s.ioReply(${JSON.stringify(node.resource)}, ${JSON.stringify(node.op)})`;
    case "object": {
      const req = new Set(node.required);
      const fields = Object.entries(node.properties)
        .sort(([a], [b]) => cmpLex(a, b))
        .map(
          ([k, v]) =>
            `${JSON.stringify(k)}: ${req.has(k) || v.kind === "optional" ? renderSchemaDsl(v) : `s.optional(${renderSchemaDsl(v)})`}`,
        );
      return `s.object({ ${fields.join(", ")} })`;
    }
  }
};

export function renderResourceModuleTsCore(resourceId: string, specSha256: string, ops: readonly OpenApiOpLock[]): string {
  assertResourceEntityIdCore(resourceId, "resource id");
  assertEntityId(resourceId, "resource id");
  const opLines = [...ops]
    .sort((a, b) => cmpLex(a.op_id, b.op_id))
    .map((op) => {
      const delivery = op.method === "GET" || op.method === "PUT" || op.method === "DELETE" ? "idempotent" : "at_most_once";
      return `    ${JSON.stringify(op.op_id)}: { method: ${JSON.stringify(op.method)}, path: ${JSON.stringify(op.path)}, delivery: ${JSON.stringify(delivery)}, req: ${renderSchemaDsl(op.req)}, res: ${renderSchemaDsl(op.res)} },`;
    });
  return `import { resource, s } from "@capcli/sdk";\n\nexport default resource(${JSON.stringify(resourceId)})\n  .http({ baseUrlRef: ${JSON.stringify(`endpoint://${resourceId}`)}, auth: { type: "bearer", vaultRef: ${JSON.stringify(`vault://${resourceId}/api_key`)} }, rateLimit: { callsPerMin: 60, callsPerMonth: 10000 } })\n  .openapiLock({ specSha256: ${JSON.stringify(specSha256)}, ops: ${JSON.stringify(ops.map((o) => o.op_id).sort(cmpLex))} })\n  .operations({\n${opLines.join("\n")}\n  })\n  .build();\n`;
}

export const assertGeneratedResourceSpecValidCore = (spec: Parameters<typeof validateResourceSpecCore>[0]): void =>
  validateResourceSpecCore(spec);
