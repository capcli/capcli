import {
  ENTITY_ID_RE,
  type SchemaDef,
  type SchemaMeta,
  type SchemaNode,
  type SchemaPrimitiveKind,
  createCapcliError,
  hasOwn,
} from "@capcli/protocol";
import type { SchemaNodeCarrier } from "./builder.phase.types.js";
import type { SchemaCompositeArg } from "./builder.types.js";

const PRIMITIVES: readonly SchemaPrimitiveKind[] = ["string", "int", "number", "boolean"];
const EMPTY_META: SchemaMeta = Object.freeze({});
export const fail = (msg: string): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", msg);
};

export const once = <T>(curr: T | undefined, label: string, next: T): T =>
  curr === undefined ? next : fail(`${label} already configured`);

export const assertNonEmptyCore = (value: string, label: string): string =>
  typeof value === "string" && value.trim().length > 0 ? value : fail(`${label} must be non-empty`);
export const assertSafeEntityIdCore = (value: string, label: string): string =>
  ENTITY_ID_RE.test(assertNonEmptyCore(value, label)) ? value : fail(`invalid ${label} ${value}`);
export const assertPosIntCore = (n: number, label: string): number =>
  Number.isInteger(n) && n > 0 ? n : fail(`${label} must be a positive integer`);

const isValidLit = (v: string | number | boolean): boolean =>
  typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0));
const isNode = (v: SchemaNode | SchemaNodeCarrier): v is SchemaNode => {
  if (typeof v !== "object" || v === null || !hasOwn(v, "kind") || !hasOwn(v, "meta")) return false;
  const meta: unknown = (v as Record<string, unknown>)["meta"];
  return typeof meta === "object" && meta !== null;
};
const isIoReplyArg = (arg: SchemaCompositeArg): arg is { readonly resource: string; readonly op: string } => {
  if (typeof arg !== "object" || arg === null || Array.isArray(arg) || !hasOwn(arg, "resource") || !hasOwn(arg, "op")) return false;
  const rec = arg as Record<string, unknown>;
  return typeof rec["resource"] === "string" && typeof rec["op"] === "string";
};
const isSchemaCarrier = (arg: SchemaCompositeArg): arg is SchemaNodeCarrier => {
  if (typeof arg !== "object" || arg === null || Array.isArray(arg) || isIoReplyArg(arg) || !hasOwn(arg, "node")) return false;
  return isNode((arg as Record<string, unknown>)["node"] as SchemaNode | SchemaNodeCarrier);
};
const isShapeRecord = (arg: SchemaCompositeArg): arg is Readonly<Record<string, SchemaNodeCarrier>> =>
  typeof arg === "object" && arg !== null && !Array.isArray(arg) && !isIoReplyArg(arg) && !isSchemaCarrier(arg);
const isOptionalNode = (node: SchemaNode): boolean => node.kind === "optional" || (node.kind === "nullable" && isOptionalNode(node.inner));
const requireCarrier = (arg: SchemaCompositeArg, label: string): SchemaNodeCarrier =>
  isSchemaCarrier(arg) ? arg : fail(`${label} requires SchemaDef`);
const wrapInner = (kind: "optional" | "nullable", arg: SchemaCompositeArg): SchemaNode => {
  const inner = requireCarrier(arg, kind).node;
  return inner.kind === kind ? inner : { kind, inner, meta: EMPTY_META };
};

const COMPOSITES = new Map<string, (arg: SchemaCompositeArg) => SchemaNode>([
  [
    "enum",
    (arg): SchemaNode => {
      if (!Array.isArray(arg) || arg.length === 0 || !arg.every(isValidLit) || new Set(arg).size !== arg.length) {
        return fail("enum requires non-empty unique primitives");
      }
      const [first, ...rest] = arg;
      return { kind: "enum", values: Object.freeze([first, ...rest]), meta: EMPTY_META };
    },
  ],
  [
    "literal",
    (arg) =>
      (typeof arg === "string" || typeof arg === "number" || typeof arg === "boolean") && isValidLit(arg)
        ? { kind: "literal", value: arg, meta: EMPTY_META }
        : fail("invalid literal value"),
  ],
  ["array", (arg) => ({ kind: "array", items: requireCarrier(arg, "array").node, meta: EMPTY_META })],
  [
    "object",
    (arg) => {
      if (!isShapeRecord(arg)) return fail("object requires schema shape record");
      const entries = Object.entries(arg).map(([k, v]): readonly [string, SchemaNode] => {
        assertNonEmptyCore(k, "object property");
        return isSchemaCarrier(v) ? [k, v.node] : fail(`invalid schema for property ${k}`);
      });
      const required = Object.freeze(entries.filter(([, n]) => !isOptionalNode(n)).map(([k]) => k));
      return {
        kind: "object",
        properties: Object.freeze(Object.fromEntries(entries)),
        required,
        additionalProperties: false,
        meta: EMPTY_META,
      };
    },
  ],
  [
    "ref",
    (arg) =>
      typeof arg === "string"
        ? { kind: "primitive", primitive: "string", meta: Object.freeze({ refCell: assertSafeEntityIdCore(arg, "ref cellId") }) }
        : fail("ref requires cellId string"),
  ],
  [
    "io_reply",
    (arg) =>
      isIoReplyArg(arg)
        ? {
            kind: "io_reply",
            resource: assertSafeEntityIdCore(arg.resource, "ioReply resource"),
            op: assertSafeEntityIdCore(arg.op, "ioReply op"),
            meta: EMPTY_META,
          }
        : fail("ioReply requires { resource, op }"),
  ],
  ["optional", (arg) => wrapInner("optional", arg)],
  ["nullable", (arg) => wrapInner("nullable", arg)],
]);

function wrap<TOutput>(node: SchemaNode): SchemaDef<TOutput> {
  const frozen = Object.freeze(node);
  const patch = (meta: SchemaMeta): SchemaDef<TOutput> => wrap({ ...frozen, meta: Object.freeze({ ...frozen.meta, ...meta }) });
  return Object.freeze({
    node: frozen,
    optional: () => wrap<TOutput | undefined>(frozen.kind === "optional" ? frozen : { kind: "optional", inner: frozen, meta: EMPTY_META }),
    nullable: () => wrap<TOutput | null>(frozen.kind === "nullable" ? frozen : { kind: "nullable", inner: frozen, meta: EMPTY_META }),
    index: () => patch({ indexed: true }),
    pii: () => patch({ pii: true }),
    secret: () => patch({ secret: true }),
    volatile: () => patch({ volatile: true }),
    noise: () => patch({ noise: true }),
    doc: (text: string) => patch({ doc: assertNonEmptyCore(text, "schema doc") }),
  });
}

export const createSchemaNodeCore = <TOutput>(primitive: SchemaPrimitiveKind): SchemaDef<TOutput> =>
  PRIMITIVES.includes(primitive)
    ? wrap<TOutput>({ kind: "primitive", primitive, meta: EMPTY_META })
    : fail(`invalid primitive ${primitive}`);
export function createSchemaCompositeCore<TOutput>(kind: string, arg: SchemaCompositeArg): SchemaDef<TOutput> {
  const build = COMPOSITES.get(kind);
  return build !== undefined ? wrap<TOutput>(build(arg)) : fail(`unknown schema kind ${kind}`);
}
