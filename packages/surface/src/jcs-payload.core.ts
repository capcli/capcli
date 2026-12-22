import {
  type JcsObject,
  type JcsValue,
  type ViewPagination,
  assertStrictJcs,
  canonicalizeJcs,
  createCapcliError,
  getDotPath,
  isJcsObject,
  parseJcs,
  stripUndefined,
} from "@capcli/protocol";

export function toJcsObjectCore(value: object): JcsObject {
  const jcs: JcsValue = assertStrictJcs(stripUndefined(value));
  if (!isJcsObject(jcs)) throw createCapcliError("E_CONTRACT_VIOLATION", "expected JCS object payload");
  return jcs;
}

export function pickJsonFieldCore(data: JcsObject, pickPath: string | undefined): JcsValue {
  if (pickPath === undefined || pickPath.length === 0) return data;
  const dot = getDotPath(data, pickPath);
  if (!dot.found) throw createCapcliError("E_CONTRACT_VIOLATION", `pick path not found: ${pickPath}`);
  return dot.value;
}

export function withFrameMetaCore(json: string, viewId: string, pagination: ViewPagination): string {
  try {
    const parsed = parseJcs(json);
    if (isJcsObject(parsed)) {
      return canonicalizeJcs({
        ...parsed,
        ...(Array.isArray(parsed["entities"]) && parsed["items"] === undefined ? { items: parsed["entities"] } : {}),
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
  const entities = Array.isArray(parsed["entities"]) ? parsed["entities"] : [];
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
