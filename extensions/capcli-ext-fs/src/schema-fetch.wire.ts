import type { JcsObject } from "@capcli/protocol";
import { type BundleSchema, decodeBundleSchema } from "./schema.core.js";
import { asTransportError } from "./transport.core.js";
import type { RpcInvoker } from "./transport.types.js";

export async function fetchBundleSchema(
  invoker: RpcInvoker,
  filters: { readonly cellTypes?: readonly string[]; readonly views?: readonly string[] } = {},
): Promise<BundleSchema> {
  const payload: JcsObject = {
    ...(filters.cellTypes !== undefined ? { cell_types: [...filters.cellTypes] } : {}),
    ...(filters.views !== undefined ? { views: [...filters.views] } : {}),
  };
  let raw: unknown;
  try {
    raw = await invoker.invoke("bundle.schema", payload);
  } catch (error) {
    throw asTransportError(error);
  }
  return decodeBundleSchema(raw);
}
