import type { ParsedToken } from "@dyffr/contracts";
import { parseToken } from "@dyffr/viewsig";

export function parseSyncTokenAdapter(rawToken: string): ParsedToken | null {
  return parseToken(rawToken);
}
