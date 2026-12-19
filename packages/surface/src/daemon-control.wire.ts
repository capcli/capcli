import { authenticatePermit, authorizeRight, narrowScopeKey, readActiveBundle } from "@capcli/engine";
import {
  type EngineStoreHandle,
  type JcsObject,
  createCapcliError,
  stripBearerPrefix,
} from "@capcli/protocol";
import { loadStagedBundle } from "@capcli/governance";
import { decodeBase64Adapter } from "./fs.adapter";
import { parseRegistryWireJsonCore } from "./registry-wire.core";
import { scheduleAfterReplyAdapter } from "./runtime.adapter";
import { renderSkillMdCore } from "./skill.core";
import { uploadWorkspaceBlob } from "./archive.wire";
import type { SurfaceContext } from "./surface.types";

function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, permitScope: string, payload: JcsObject): JcsObject {
  const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
  if (b64.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", "blob_put requires non-empty b64", "caller");
  const reqScope = typeof payload["scope_key"] === "string" ? payload["scope_key"] : undefined;
  const mime = typeof payload["mime"] === "string" && payload["mime"].length > 0 ? payload["mime"] : undefined;
  const scopeKey = narrowScopeKey(permitScope, reqScope);
  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64Adapter(b64), mime) };
}

export async function handleDaemonControlVerb(
  verb: string,
  payload: JcsObject,
  token: string | undefined,
  activeStore: EngineStoreHandle,
  ctx: SurfaceContext,
  stopFn: (() => Promise<void>) | undefined,
): Promise<{ readonly state_modified: boolean; readonly data: JcsObject }> {
  const auth = authenticatePermit(activeStore, { bearerToken: stripBearerPrefix(token), hostUid: ctx.hostUid });
  if (verb === "blob_put") {
    // blob_put requires an explicit blob:put right (or root "*"); emit:* rights are NOT enough.
    if (!authorizeRight(auth.rights, "blob:put") && !auth.rights.some((r) => r === "*")) {
      throw createCapcliError("E_PERMISSION_DENIED", "blob_put requires the blob:put right");
    }
    return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, auth.scope_key, payload) };
  }
  if (verb === "worktree_sync") {
    if (!authorizeRight(auth.rights, "verify") && !authorizeRight(auth.rights, "apply")) {
      throw createCapcliError("E_PERMISSION_DENIED", "missing right verify or apply for worktree_sync");
    }
    const rawSha = payload["bundle_sha"];
    if (
      rawSha !== undefined &&
      rawSha !== null &&
      (typeof rawSha !== "string" || (rawSha.length > 0 && !/^[a-f0-9]{12,64}$/.test(rawSha)))
    ) {
      throw createCapcliError("E_CONTRACT_VIOLATION", "invalid bundle_sha", "caller");
    }
    const bundleSha = typeof rawSha === "string" && rawSha.length > 0 ? rawSha : undefined;
    const staged = bundleSha !== undefined ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha) : null;
    const activeBundle = staged === null ? readActiveBundle(activeStore).bundle : null;
    const dts = staged?.contracts_dts ?? activeBundle?.contracts_dts ?? "";
    const reg = staged?.registry ?? (activeBundle !== null ? parseRegistryWireJsonCore(activeBundle.registry_json) : null);
    return { state_modified: false, data: { contracts_dts: dts, skill_md: renderSkillMdCore(reg) } };
  }
  if (verb === "down") {
    if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "daemon shutdown requires human principal");
    if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "daemon shutdown requires root scope");
    if (stopFn !== undefined) scheduleAfterReplyAdapter(stopFn);
    return { state_modified: false, data: { stopped: true } };
  }
  throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
}
