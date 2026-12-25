import { authenticatePermit, matchPermitRightCore, narrowScopeKey, readActiveBundle } from "@capcli/engine";
import { loadStagedBundle, parseRegistryJsonCore } from "@capcli/governance";
import {
  DiagCode,
  type JcsObject,
  SKILL_MD_FILE,
  assertBundleSha64,
  createCapcliError,
  objectEntries,
  stripBearerPrefix,
  suggestionSuffix,
  utf8Bytes,
} from "@capcli/protocol";
import { decodeBase64, encodeBase64, nowMs } from "@capcli/runtime";
import { uploadWorkspaceBlob } from "./archive.wire.js";
import { scheduleAfterReply } from "./dispatch-timer.wire.js";
import { renderSkillMd } from "./skill.core.js";
import type { SurfaceStore } from "./store.wire.js";
import type { SurfaceContext } from "./surface.types.js";

const CONTROL_PAYLOAD_KEYS: Readonly<Record<string, readonly string[]>> = {
  blob_put: ["b64", "scope_key", "mime"],
  worktree_sync: ["bundle_sha"],
  down: ["mirror"],
};

function assertControlPayload(verb: string, payload: JcsObject): void {
  const allowed = CONTROL_PAYLOAD_KEYS[verb];
  if (allowed === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unsupported control verb ${JSON.stringify(verb)}; valid verbs: blob_put|worktree_sync|down`,
      culprit: "caller",
    });
  for (const [key, value] of objectEntries(payload)) {
    if (!allowed.includes(key))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `unknown ${verb} payload key ${JSON.stringify(key)}${suggestionSuffix(key, allowed)}`,
        culprit: "caller",
      });
    if (value === null && !(verb === "down" && key === "mirror"))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `${verb} payload ${key} must not be null; omit it instead`,
        culprit: "caller",
      });
    if (value !== null && (typeof value !== "string" || value.length === 0))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `${verb} payload ${key} must be a non-empty string`,
        culprit: "caller",
      });
  }
  if (verb === "blob_put" && typeof payload["b64"] !== "string")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "blob_put requires non-empty b64", culprit: "caller" });
}

function handleDaemonBlobPut(store: SurfaceStore, permitScope: string, payload: JcsObject): JcsObject {
  const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
  if (b64.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "blob_put requires non-empty b64", culprit: "caller" });
  const reqScope = typeof payload["scope_key"] === "string" ? payload["scope_key"] : undefined;
  const mime = typeof payload["mime"] === "string" && payload["mime"].length > 0 ? payload["mime"] : undefined;
  const scopeKey = narrowScopeKey(permitScope, reqScope);
  return { sha256: uploadWorkspaceBlob(store, scopeKey, decodeBase64(b64), mime) };
}

function resolveWorktreeBundleSha(payload: JcsObject): string | undefined {
  const rawSha = payload["bundle_sha"];
  if (rawSha !== undefined && rawSha !== null && typeof rawSha !== "string")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "invalid bundle_sha", culprit: "caller" });
  return typeof rawSha === "string" && rawSha.length > 0 ? assertBundleSha64(rawSha, "caller") : undefined;
}

const handleWorktreeSync = (activeStore: SurfaceStore, ctx: SurfaceContext, authRights: readonly string[], payload: JcsObject) => {
  if (!matchPermitRightCore(authRights, "verify") && !matchPermitRightCore(authRights, "apply")) {
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right verify or apply for worktree_sync" });
  }
  const bundleSha = resolveWorktreeBundleSha(payload);
  const staged = bundleSha !== undefined ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha, parseRegistryJsonCore) : null;
  const activeBundle = staged === null ? readActiveBundle(activeStore).bundle : null;
  const reg = staged?.registry ?? (activeBundle !== null ? parseRegistryJsonCore(activeBundle.registry_json) : null);
  return {
    state_modified: false,
    data: {
      contracts_dts: staged?.contracts_dts ?? activeBundle?.contracts_dts ?? "",
      client_files: { [SKILL_MD_FILE]: encodeBase64(utf8Bytes(renderSkillMd(reg))) },
    },
  };
};

export async function handleDaemonControlVerb(input: {
  readonly verb: string;
  readonly payload: JcsObject;
  readonly token: string | undefined;
  readonly activeStore: SurfaceStore;
  readonly ctx: SurfaceContext;
  readonly stopFn: (() => Promise<void>) | undefined;
}): Promise<{ readonly state_modified: boolean; readonly data: JcsObject }> {
  const { verb, payload, token, activeStore, ctx, stopFn } = input;
  const auth = authenticatePermit(activeStore, { bearerToken: stripBearerPrefix(token), hostUid: ctx.hostUid }, nowMs());
  assertControlPayload(verb, payload);
  const handlers: Readonly<Record<string, () => { readonly state_modified: boolean; readonly data: JcsObject }>> = {
    blob_put: () => {
      if (!matchPermitRightCore(auth.rights, "blob:put") && !auth.rights.some((r) => r === "*")) {
        throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "blob_put requires the blob:put right" });
      }
      return { state_modified: true, data: handleDaemonBlobPut(activeStore, auth.scope_key, payload) };
    },
    worktree_sync: () => handleWorktreeSync(activeStore, ctx, auth.rights, payload),
    down: () => {
      if (auth.principal !== "human")
        throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "daemon shutdown requires human principal" });
      if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "daemon shutdown requires root scope" });
      if (stopFn !== undefined) scheduleAfterReply(stopFn);
      return { state_modified: false, data: { stopped: true } };
    },
  };
  const hit = Object.hasOwn(handlers, verb) ? handlers[verb] : undefined;
  if (hit === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unsupported control verb ${verb}` });
  return hit();
}
