import { type RegistryJson, objectValues, parseSignalTarget } from "@capcli/protocol";
import type { WebhookEntry } from "./surface.types.js";

export function collectWebhookEntriesCore(registry: RegistryJson | null): readonly WebhookEntry[] {
  const entries: WebhookEntry[] = [];
  for (const res of objectValues(registry?.resources ?? {})) {
    if (res.webhook === undefined) continue;
    const parsed = parseSignalTarget(res.webhook.target);
    const msgSpec = parsed.kind === "cell" ? registry?.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
    if (msgSpec !== undefined) entries.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
  }
  return entries;
}
