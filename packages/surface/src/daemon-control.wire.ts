import { authenticatePermit, authorizeRight, narrowScopeKey, parseRegistryJson, readActiveBundle } from "@capcli/engine";
import { loadStagedBundle } from "@capcli/governance";
import { type EngineStoreHandle, type JcsObject, assertBundleSha64, createCapcliError, stripBearerPrefix } from "@capcli/protocol";
import { uploadWorkspaceBlob } from "./archive.wire.js";
import { decodeBase64 } from "./fs.adapter.js";
import { scheduleAfterReplyAdapter } from "./runtime.adapter.js";
import { renderSkillMdCore } from "./skill.core.js";
import type { SurfaceContext } from "./surface.types.js";

function handleDaemonBlobPut(store: EngineStoreHandle, permitScope: string, payload: JcsObject): JcsObject {
  const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
  if (b64.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", "blob_put requires non-empty b64", "caller");
  const reqScope = typeof payload["scope_key"] === "string" ? payload["scope_key"] : undefined;
  const mime = typeof payload["mime"] === "string" && payload["mime"].length > 0 ? payload["mime"] : undefined;
  const scopeKey = narrowScopeKey(permitScope, reqScope);
  return { sha256: uploadWorkspaceBlob(store, scopeKey, decodeBase64(b64), mime) };
}

function resolveWorktreeBundleSha(payload: JcsObject): string | undefined {
  const rawSha = payload["bundle_sha"];
  if (rawSha !== undefined && rawSha !== null && typeof rawSha !== "string")
    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid bundle_sha", "caller");
  return typeof rawSha === "string" && rawSha.length > 0 ? assertBundleSha64(rawSha, "caller") : undefined;
}

const handleWorktreeSync = (activeStore: EngineStoreHandle, ctx: SurfaceContext, authRights: readonly string[], payload: JcsObject) => {
  if (!authorizeRight(authRights, "verify") && !authorizeRight(authRights, "apply")) {
    throw createCapcliError("E_PERMISSION_DENIED", "missing right verify or apply for worktree_sync");
  }
  const bundleSha = resolveWorktreeBundleSha(payload);
  const staged = bundleSha !== undefined ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha) : null;
  const activeBundle = staged === null ? readActiveBundle(activeStore).bundle : null;
  const reg = staged?.registry ?? (activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null);
  return {
    state_modified: false,
    data: { contracts_dts: staged?.contracts_dts ?? activeBundle?.contracts_dts ?? "", skill_md: renderSkillMdCore(reg) },
  };
};

export async function handleDaemonControlVerb(
  verb: string,
  payload: JcsObject,
  token: string | undefined,
  activeStore: EngineStoreHandle,
  ctx: SurfaceContext,
  stopFn: (() => Promise<void>) | undefined,
): Promise<{ readonly state_modified: boolean; readonly data: JcsObject }> {
  const auth = authenticatePermit(activeStore, { bearerToken: stripBearerPrefix(token), hostUid: ctx.hostUid });
  const handlers: Readonly<Record<string, () => { readonly state_modified: boolean; readonly data: JcsObject }>> = {
    blob_put: () => {
      if (!authorizeRight(auth.rights, "blob:put") && !auth.rights.some((r) => r === "*")) {
        throw createCapcliError("E_PERMISSION_DENIED", "blob_put requires the blob:put right");
      }
      return { state_modified: true, data: handleDaemonBlobPut(activeStore, auth.scope_key, payload) };
    },
    worktree_sync: () => handleWorktreeSync(activeStore, ctx, auth.rights, payload),
    down: () => {
      if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "daemon shutdown requires human principal");
      if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "daemon shutdown requires root scope");
      if (stopFn !== undefined) scheduleAfterReplyAdapter(stopFn);
      return { state_modified: false, data: { stopped: true } };
    },
  };
  const hit = Object.hasOwn(handlers, verb) ? handlers[verb] : undefined;
  if (hit === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
  return hit();
}
