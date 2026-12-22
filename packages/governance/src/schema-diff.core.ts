import { type RegistryViewColumn, type SchemaNode, cmpLex, hasOwn } from "@capcli/protocol";

export type ChangeDirection = "tightening" | "loosening" | "same";

export const setDelta = (
  prev: readonly string[],
  next: readonly string[],
): { readonly added: readonly string[]; readonly removed: readonly string[] } => {
  const p = new Set(prev);
  const n = new Set(next);
  return { added: [...n].filter((x) => !p.has(x)).sort(cmpLex), removed: [...p].filter((x) => !n.has(x)).sort(cmpLex) };
};

const unwrapSchema = (node: SchemaNode): SchemaNode =>
  node.kind === "optional" || node.kind === "nullable" ? unwrapSchema(node.inner) : node;
const isNullableSchema = (node: SchemaNode): boolean =>
  node.kind === "nullable" || (node.kind === "optional" && isNullableSchema(node.inner));

const classifyEnumChange = (
  p: Extract<SchemaNode, { readonly kind: "enum" }>,
  n: Extract<SchemaNode, { readonly kind: "enum" }>,
): ChangeDirection => {
  const oldVals = new Set(p.values);
  const newVals = new Set(n.values);
  return n.values.some((v) => !oldVals.has(v)) && p.values.every((v) => newVals.has(v)) ? "loosening" : "tightening";
};

const classifyObjectChange = (
  p: Extract<SchemaNode, { readonly kind: "object" }>,
  n: Extract<SchemaNode, { readonly kind: "object" }>,
): ChangeDirection => {
  const pKeys = Object.keys(p.properties);
  const nKeys = Object.keys(n.properties);
  if (pKeys.some((k) => !hasOwn(n.properties, k))) return "tightening";
  const prevReq = new Set(p.required.filter((k) => hasOwn(p.properties, k)));
  const nextReq = new Set(n.required.filter((k) => hasOwn(n.properties, k)));
  let verdict: ChangeDirection =
    nKeys.some((k) => !hasOwn(p.properties, k)) || [...prevReq].some((k) => !nextReq.has(k)) ? "loosening" : "same";
  if (
    [...nextReq].some((k) => {
      const pk = p.properties[k];
      return !prevReq.has(k) && pk !== undefined && unwrapSchema(pk).kind !== "optional";
    })
  )
    verdict = "tightening";
  for (const k of nKeys) {
    const pk = p.properties[k];
    const nk = n.properties[k];
    if (pk === undefined || nk === undefined) continue;
    const sub = classifySchemaChangeCore(pk, nk);
    if (sub === "tightening") return "tightening";
    if (sub === "loosening") verdict = "loosening";
  }
  return verdict;
};

const nullableDirection = (prev: SchemaNode, next: SchemaNode): ChangeDirection | null => {
  if (!isNullableSchema(prev) && isNullableSchema(next)) return "loosening";
  if (isNullableSchema(prev) && !isNullableSchema(next)) return "tightening";
  return null;
};

const classifyPrimitiveChange = (
  p: Extract<SchemaNode, { readonly kind: "primitive" }>,
  n: Extract<SchemaNode, { readonly kind: "primitive" }>,
): ChangeDirection => {
  if (p.primitive === n.primitive) return "same";
  return p.primitive === "int" && n.primitive === "number" ? "loosening" : "tightening";
};

const classifySameKindChange = (p: SchemaNode, n: SchemaNode): ChangeDirection | null => {
  if (p.kind === "enum" && n.kind === "enum") return classifyEnumChange(p, n);
  if (p.kind === "object" && n.kind === "object") return classifyObjectChange(p, n);
  if (p.kind === "array" && n.kind === "array") return classifySchemaChangeCore(p.items, n.items);
  if (p.kind === "primitive" && n.kind === "primitive") return classifyPrimitiveChange(p, n);
  return null;
};

export function classifySchemaChangeCore(prev: SchemaNode, next: SchemaNode): ChangeDirection {
  const nullable = nullableDirection(prev, next);
  if (nullable !== null) return nullable;
  const p = unwrapSchema(prev);
  const n = unwrapSchema(next);
  return classifySameKindChange(p, n) ?? (p.kind === "literal" && n.kind === "literal" && p.value === n.value ? "same" : "tightening");
}

export function diffTransitions(
  label: string,
  pTrans: readonly (readonly [string, string])[],
  nTrans: readonly (readonly [string, string])[],
): { readonly added: readonly string[]; readonly removed: readonly string[] } {
  const delta = setDelta(
    pTrans.map((t) => `${t[0]}->${t[1]}`),
    nTrans.map((t) => `${t[0]}->${t[1]}`),
  );
  return { added: delta.added.map((k) => `+transition:${label}:${k}`), removed: delta.removed.map((k) => `-transition:${label}:${k}`) };
}

export const classifyViewChangeCore = (
  prevCols: readonly RegistryViewColumn[],
  nextCols: readonly RegistryViewColumn[],
): ChangeDirection => {
  const pNames = new Set(prevCols.map((c) => c.name));
  const nNames = new Set(nextCols.map((c) => c.name));
  if ([...pNames].some((k) => !nNames.has(k))) return "tightening";
  if ([...nNames].some((k) => !pNames.has(k))) return "loosening";
  const pMap = new Map(prevCols.map((c) => [c.name, c]));
  return nextCols.some((col) => {
    const p = pMap.get(col.name);
    return (
      p !== undefined &&
      (p.type !== col.type ||
        p.field_class !== col.field_class ||
        Boolean(p.nullable) !== Boolean(col.nullable) ||
        JSON.stringify(p.values ?? null) !== JSON.stringify(col.values ?? null))
    );
  })
    ? "tightening"
    : "same";
};
