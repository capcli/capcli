import { DiagCode, type RegistryJson, createCapcliError, objectEntries } from "@capcli/protocol";
import { assertRightGrammarCore } from "./args.core.js";

const DEFAULT_VIEW_RIGHTS: readonly string[] = [
  "view:inbox",
  "view:dlq",
  "view:quarantined",
  "view:ambiguous",
  "view:pending_applies",
  "view:cell_state",
  "view:turns",
  "view:subsequences",
  "view:drift",
];

function knownRights(registry: RegistryJson | null): ReadonlySet<string> {
  const known = new Set<string>([
    "verify",
    "apply",
    "blob:put",
    "bundle:swap",
    "view:journal",
    "emit:*",
    "io:*",
    "view:*",
    "approve:*",
    ...DEFAULT_VIEW_RIGHTS,
  ]);
  if (registry === null) return known;
  for (const [cellId, cell] of objectEntries(registry.cells)) {
    known.add(`view:${cellId}`);
    known.add(`emit:${cellId}.*`);
    for (const right of cell.required_rights) known.add(right);
    for (const [msg, spec] of objectEntries(cell.messages)) {
      known.add(`emit:${cellId}.${msg}`);
      if (spec.require_right !== undefined) known.add(spec.require_right);
    }
  }
  for (const viewId of Object.keys(registry.views)) known.add(`view:${viewId}`);
  for (const externalId of Object.keys(registry.external_views ?? {})) known.add(`view:${externalId}`);
  for (const [resourceId, resource] of objectEntries(registry.resources)) {
    known.add(`view:resource:${resourceId}`);
    known.add(`outbox:claim:${resourceId}`);
    for (const op of Object.keys(resource.operations)) known.add(`io:${resourceId}.${op}`);
  }
  return known;
}

export function grantableWithoutRegistryCore(rights: readonly string[]): boolean {
  const known = knownRights(null);
  return rights.every((right) => known.has(right));
}

export function assertGrantableRightsCore(
  registry: RegistryJson | null,
  authRights: readonly string[],
  rights: readonly string[],
  authorize: (granted: readonly string[], required: string) => boolean,
): void {
  if (rights.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy:
        "missing --rights for permit grant (defaults: --principal agent, --taint grantor taint, --scope-key grantor scope, --turn-budget 100); usage: capcli permit grant --rights <a,b>",
      culprit: "caller",
      nextCommand: "capcli permit grant --rights <a,b>",
    });
  const known = knownRights(registry);
  for (const right of rights) {
    assertRightGrammarCore(right);
    if (!known.has(right))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `unknown right ${JSON.stringify(right)}; not present in active registry, a pending staged apply, or the latest verified staged bundle; pre-apply, run capcli verify before granting cell/view/resource/approve rights`,
        culprit: "caller",
      });
    if (!authorize(authRights, right))
      throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `cannot delegate unheld right ${right}`, culprit: "caller" });
  }
}
