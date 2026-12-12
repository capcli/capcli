import type { JsonObject, JsonValue } from "./contracts.types";

export class ViewSigError extends Error {
  readonly code: string;
  constructor(code: string, message: string, _opts?: { readonly details?: Record<string, string | undefined> }) {
    super(message);
    this.name = "ViewSigError";
    this.code = code;
  }
}

export function isJsonObject(value: JsonValue | null | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJsonValue(raw: string): JsonValue | null {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
