import { type OpenApiOpLock, assertEntityId, cmpLex, objectEntries } from "@capcli/protocol";
import { assertResourceEntityIdCore } from "./openapi-parse.core.js";

const SCHEMA_DSL_MAP: Readonly<Record<OpenApiOpLock["req"]["kind"], (node: OpenApiOpLock["req"]) => string>> = {
  primitive: (n) => (n.kind === "primitive" ? `s.${n.primitive}()` : ""),
  enum: (n) => (n.kind === "enum" ? `s.enum(${JSON.stringify(n.values)})` : ""),
  literal: (n) => (n.kind === "literal" ? `s.literal(${JSON.stringify(n.value)})` : ""),
  array: (n) => (n.kind === "array" ? `s.array(${renderSchemaDsl(n.items)})` : ""),
  optional: (n) => (n.kind === "optional" ? `s.optional(${renderSchemaDsl(n.inner)})` : ""),
  nullable: (n) => (n.kind === "nullable" ? `s.nullable(${renderSchemaDsl(n.inner)})` : ""),
  io_reply: (n) => (n.kind === "io_reply" ? `s.ioReply(${JSON.stringify(n.resource)}, ${JSON.stringify(n.op)})` : ""),
  opaque: (n) => (n.kind === "opaque" ? "s.opaque()" : ""),
  object: (n) => {
    if (n.kind !== "object") return "";
    const req = new Set(n.required);
    const fields = objectEntries(n.properties)
      .sort(([a], [b]) => cmpLex(a, b))
      .map(
        ([k, v]) =>
          `${JSON.stringify(k)}: ${req.has(k) || v.kind === "optional" ? renderSchemaDsl(v) : `s.optional(${renderSchemaDsl(v)})`}`,
      );
    return `s.object({ ${fields.join(", ")} })`;
  },
};

const renderSchemaDsl = (node: OpenApiOpLock["req"]): string => SCHEMA_DSL_MAP[node.kind](node);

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
