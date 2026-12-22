import type { DefaultViewId, RegistryJson } from "@capcli/protocol";
import { createCapcliError } from "@capcli/protocol";
import type { InspectTargetResolution } from "./projection.types.js";

const STATIC_INSPECT_VIEWS: Readonly<Record<string, DefaultViewId>> = {
  inbox: "inbox",
  dlq: "dlq",
  quarantined: "quarantined",
  ambiguous: "ambiguous",
  pending_applies: "pending_applies",
};

function resolvePrefixedInspectTarget(target: string): InspectTargetResolution | null {
  if (target.startsWith("resource:")) return { kind: "resource_meta", resourceId: target.slice(9) };
  if (target.startsWith("view:")) return { kind: "view_meta", viewId: target.slice(5) };
  if (target.startsWith("session:")) return { kind: "session", sessionId: target.slice(8) };
  if (target.startsWith("perm_")) return { kind: "permit", permitId: target };
  return null;
}

function resolveCellStateInspectTarget(target: string, registry: RegistryJson | null): InspectTargetResolution | null {
  const colonIdx = target.indexOf(":");
  if (colonIdx <= 0 || colonIdx >= target.length - 1 || registry === null) return null;
  if (!Object.hasOwn(registry.cells, target.slice(0, colonIdx))) return null;
  const params = { cell_type: target.slice(0, colonIdx), partition_key: target.slice(colonIdx + 1) };
  return { kind: "view", viewId: "cell_state", params };
}

export function resolveStaticInspectTargetCore(target: string, registry: RegistryJson | null): InspectTargetResolution | null {
  const prefixed = resolvePrefixedInspectTarget(target);
  if (prefixed !== null) return prefixed;
  if (registry !== null && Object.hasOwn(registry.cells, target)) return { kind: "cell", cellId: target };
  const direct = STATIC_INSPECT_VIEWS[target];
  if (direct !== undefined) return { kind: "view", viewId: direct, params: direct === "pending_applies" ? { status: "pending" } : {} };
  return resolveCellStateInspectTarget(target, registry);
}

export function resolveInspectTargetCore(
  target: string,
  registry: RegistryJson | null,
  hasTurn: boolean,
  hasCorr: boolean,
  staticHit?: InspectTargetResolution | null,
): InspectTargetResolution {
  const staticTarget = staticHit ?? resolveStaticInspectTargetCore(target, registry);
  if (staticTarget !== null) return staticTarget;
  if (hasTurn) return { kind: "turn", turnId: target };
  if (hasCorr) return { kind: "corr", corrId: target };
  throw createCapcliError("E_CONTRACT_VIOLATION", `unknown inspect target ${target}`);
}
