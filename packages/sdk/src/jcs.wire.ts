import type { JcsValue } from "@capcli/protocol";
import { toJcsValueCore } from "./jcs.core";

export function toJcsValue(value: unknown): JcsValue {
  return toJcsValueCore(value);
}
