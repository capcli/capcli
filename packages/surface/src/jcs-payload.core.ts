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

export function withCursorFooterCore(text: string, pagination: ViewPagination): string {
  return pagination.has_more && pagination.next_cursor !== null && text.length > 0
    ? `${text}\n> next_cursor=${pagination.next_cursor}`
    : text;
}
