import { parseToken } from "@dyffr/viewsig";
import type { ParsedToken } from "@dyffr/contracts";

export function parseSyncTokenAdapter(rawToken: string): ParsedToken | null {
  return parseToken(rawToken);
}
