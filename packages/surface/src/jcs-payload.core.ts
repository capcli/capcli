import {
  DiagCode,
  type JcsObject,
  type JcsValue,
  type ViewPagination,
  assertStrictJcs,
  canonicalizeJcs,
  createCapcliError,
  isArrayOf,
  isJcsObject,
  parseJcs,
  stripUndefined,
} from "@capcli/protocol";

export function toJcsObjectCore<T extends Partial<Record<keyof T, unknown>>>(value: T): JcsObject {
  const jcs: JcsValue = assertStrictJcs(stripUndefined(value));
  if (!isJcsObject(jcs)) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "expected JCS object payload" });
  return jcs;
}

export function withFrameMetaCore(json: string, viewId: string, pagination: ViewPagination, meta: JcsObject = {}): string {
  try {
    const parsed = parseJcs(json);
    if (isJcsObject(parsed)) {
      return canonicalizeJcs({
        ...meta,
        ...parsed,
        ...(isArrayOf(parsed["entities"]) && parsed["items"] === undefined ? { items: parsed["entities"] } : {}),
        view: viewId,
        pagination: { has_more: pagination.has_more, next_cursor: pagination.next_cursor },
      });
    }
  } catch {
    return json;
  }
  return json;
}

const boundaryCursorCore = (parsed: JcsObject, after: string, priorityCol?: string, keyCol?: string): string => {
  if (priorityCol === undefined || keyCol === undefined || /^-?\d+(?:\.\d+)?:/.test(after)) return after;
  const entities = isArrayOf(parsed["entities"]) ? parsed["entities"] : [];
  const shown = entities.filter(isJcsObject);
  const match = shown.find((e) => String(e[keyCol]) === after) ?? shown.at(-1);
  const priority = match?.[priorityCol];
  return typeof priority === "number" ? `${priority}:${after}` : after;
};

export function mergeBoundaryPaginationCore(
  json: string,
  pagination: ViewPagination,
  priorityCol?: string,
  keyCol?: string,
): ViewPagination {
  try {
    const parsed = parseJcs(json);
    if (!isJcsObject(parsed)) return pagination;
    const boundary = parsed["boundary"];
    if (!isJcsObject(boundary) || boundary["has_more"] !== true) return pagination;
    const after = boundary["after"];
    if (typeof after !== "string" || after.length === 0) return { has_more: true, next_cursor: pagination.next_cursor };
    return { has_more: true, next_cursor: boundaryCursorCore(parsed, after, priorityCol, keyCol) };
  } catch {
    return pagination;
  }
}

export function withCursorFooterCore(text: string, pagination: ViewPagination): string {
  return pagination.has_more && pagination.next_cursor !== null && text.length > 0
    ? `${text}\n> next_cursor=${pagination.next_cursor}`
    : text;
}
