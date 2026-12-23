import type { DefaultViewId, RegistryJson } from "@capcli/protocol";
import { DiagCode, ENTITY_ID_RE, FROZEN_LIMITS, createCapcliError, parseCellRef } from "@capcli/protocol";
import type { InspectTargetResolution } from "./projection.types.js";

const STATIC_INSPECT_VIEWS: Readonly<Record<string, DefaultViewId>> = {
  inbox: "inbox",
  dlq: "dlq",
  quarantined: "quarantined",
  ambiguous: "ambiguous",
  pending_applies: "pending_applies",
};

const invalidInspectTarget = (target: string): Error =>
  createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid inspect target ${JSON.stringify(target)}` });

function resolvePrefixedInspectTarget(target: string): InspectTargetResolution | null {
  if (target.startsWith("resource:")) {
    const resourceId = target.slice(9);
    if (!ENTITY_ID_RE.test(resourceId)) throw invalidInspectTarget(target);
    return { kind: "resource_meta", resourceId };
  }
  if (target.startsWith("view:")) {
    const viewId = target.slice(5);
    if (!ENTITY_ID_RE.test(viewId)) throw invalidInspectTarget(target);
    return { kind: "view_meta", viewId };
  }
  if (target.startsWith("session:")) {
    const sessionId = target.slice(8);
    if (sessionId.length === 0 || sessionId.length > FROZEN_LIMITS.MAX_SESSION_ID_CHARS) throw invalidInspectTarget(target);
    return { kind: "session", sessionId };
  }
  if (target.startsWith("perm_")) {
    if (!/^perm_[A-Za-z0-9_-]{1,64}$/.test(target)) throw invalidInspectTarget(target);
    return { kind: "permit", permitId: target };
  }
  return null;
}

function resolveCellStateInspectTarget(target: string, registry: RegistryJson | null): InspectTargetResolution | null {
  const colonIdx = target.indexOf(":");
  if (colonIdx <= 0 || colonIdx >= target.length - 1 || registry === null) return null;
  if (!Object.hasOwn(registry.cells, target.slice(0, colonIdx))) return null;
  const parsed = parseCellRef(target);
  const params = { cell_type: parsed.cellId, partition_key: parsed.partitionKey ?? "" };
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
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown inspect target ${target}` });
}
