import {
  type EngineStore,
  authenticatePermit,
  handleLogSnapshot,
  handleLogTail,
  matchPermitRightCore,
  narrowScopeKey,
  readActiveBundle,
  readActiveRegistry,
  readInstanceConfig,
} from "@capcli/engine";
import { emitContractsDtsCore, loadStagedBundle } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  DiagCode,
  type JcsObject,
  SKILL_MD_FILE,
  assertBundleSha64,
  createCapcliError,
  decodeStruct,
  stripBearerPrefix,
  utf8Bytes,
} from "@capcli/protocol";
import { decodeBase64, encodeBase64, nowMs } from "@capcli/runtime";
import { uploadWorkspaceBlob } from "./archive.wire.js";
import { parseBundleSchemaPayloadCore, projectBundleSchemaCore } from "./bundle-schema.core.js";
import { scheduleAfterReply } from "./dispatch-timer.wire.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { parseLogSnapshotPayloadCore, parseLogTailPayloadCore } from "./log-control.core.js";
import { renderSkillMd } from "./skill.wire.js";
import { assertKnownSliceOrModuleCore, moduleIdsOfRegistryCore } from "./surface-policy.core.js";

import type { SurfaceContext } from "./surface.types.js";

const OPT_NON_EMPTY_STR = { kind: "string", optional: true, non_empty: true } as const;
const OPT_STR_ARR = { kind: "array", optional: true, items: { kind: "string", non_empty: true } } as const;

const LOG_SPEC_BASE = {
  scope_key: OPT_NON_EMPTY_STR,
  cell_types: OPT_STR_ARR,
  mode: OPT_NON_EMPTY_STR,
  limit: { kind: "int", optional: true, min: 1, max: 200 },
  max_taint: OPT_NON_EMPTY_STR,
} as const;

const CONTROL_PAYLOAD_SPECS = {
  blob_put: { b64: { kind: "string", non_empty: true }, scope_key: OPT_NON_EMPTY_STR, mime: OPT_NON_EMPTY_STR },
  worktree_sync: { bundle_sha: { kind: "string", optional: true, nullable: true }, slice: OPT_NON_EMPTY_STR },
  down: { mirror: { kind: "string", optional: true, nullable: true, non_empty: true } },
  "bundle.schema": { cell_types: OPT_STR_ARR, views: OPT_STR_ARR },
  "log.snapshot": { ...LOG_SPEC_BASE, after_key: OPT_NON_EMPTY_STR },
  "log.tail": { ...LOG_SPEC_BASE, after_seq: { kind: "int", optional: true, min: 0 } },
} as const;

const controlPayloadSpecOf = (verb: string): (typeof CONTROL_PAYLOAD_SPECS)[keyof typeof CONTROL_PAYLOAD_SPECS] | undefined => {
  for (const [known, spec] of Object.entries(CONTROL_PAYLOAD_SPECS)) if (known === verb) return spec;
  return undefined;
};

function assertControlPayload(verb: string, payload: JcsObject): void {
  const spec = controlPayloadSpecOf(verb);
  if (spec === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unsupported control verb ${JSON.stringify(verb)}; valid verbs: blob_put|worktree_sync|down|bundle.schema|log.snapshot|log.tail`,
      culprit: "caller",
    });
  decodeStruct(payload, spec, { label: `${verb} payload` });
}

function handleDaemonBlobPut(store: EngineStore, permitScope: string, payload: JcsObject): JcsObject {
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

const handleWorktreeSync = (activeStore: EngineStore, ctx: SurfaceContext, authRights: readonly string[], payload: JcsObject) => {
  if (!matchPermitRightCore(authRights, "verify") && !matchPermitRightCore(authRights, "apply")) {
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right verify or apply for worktree_sync" });
  }
  const bundleSha = resolveWorktreeBundleSha(payload);
  const staged =
    bundleSha !== undefined ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha, readInstanceConfig(activeStore).env) : null;
  const activeBundle = staged === null ? readActiveBundle(activeStore).bundle : null;
  const reg = staged?.registry ?? readActiveRegistry(activeStore);
  const slice = typeof payload["slice"] === "string" && payload["slice"].length > 0 ? payload["slice"] : undefined;
  if (slice !== undefined)
    assertKnownSliceOrModuleCore(new Set(Object.keys(reg?.cells ?? {})), new Set(moduleIdsOfRegistryCore(reg)), slice);
  const sliceModule = slice !== undefined && moduleIdsOfRegistryCore(reg).includes(slice) ? slice : undefined;
  const contractsDts =
    sliceModule !== undefined && reg !== null
      ? emitContractsDtsCore(reg, { kind: "module", module_id: sliceModule }, reg.modules)
      : (staged?.contracts_dts ?? activeBundle?.contracts_dts ?? "");
  return {
    state_modified: false,
    data: {
      contracts_dts: contractsDts,
      ...(slice !== undefined ? { slice } : {}),
      ...(sliceModule !== undefined ? { module: sliceModule } : {}),
      client_files: { [SKILL_MD_FILE]: encodeBase64(utf8Bytes(renderSkillMd(reg))) },
    },
  };
};

const handleBundleSchema = (activeStore: EngineStore, auth: AuthenticatedPermit, payload: JcsObject) => {
  const filters = parseBundleSchemaPayloadCore(payload);
  const registry = readActiveRegistry(activeStore);
  const projection = projectBundleSchemaCore({
    registry,
    bundleSha256: registry?.bundle_sha256 ?? null,
    scopeKey: auth.scope_key,
    filters,
    matchRight: (requiredRight) => matchPermitRightCore(auth.rights, requiredRight),
  });
  return { state_modified: false, data: toJcsObjectCore({ ...projection }) };
};

const assertJournalRight = (auth: AuthenticatedPermit, verb: string): void => {
  if (!matchPermitRightCore(auth.rights, "view:journal"))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `${verb} requires the view:journal right` });
};

const logScopeKeys = (auth: AuthenticatedPermit, requestedScope: string | undefined): readonly string[] | undefined => {
  const effective = narrowScopeKey(auth.scope_key, requestedScope);
  return effective === "*" ? undefined : [effective];
};

const logRequestBase = (
  params: { readonly limit: number; readonly maxTaint: "clean" | "untrusted"; readonly cellTypes?: readonly string[] | undefined },
  scopeKeys: readonly string[] | undefined,
) => ({
  mode: "state" as const,
  limit: params.limit,
  max_taint: params.maxTaint,
  ...(params.cellTypes !== undefined ? { cell_types: params.cellTypes } : {}),
  ...(scopeKeys !== undefined ? { scope_keys: scopeKeys } : {}),
});

const handleLogSnapshotVerb = (activeStore: EngineStore, auth: AuthenticatedPermit, payload: JcsObject) => {
  const params = parseLogSnapshotPayloadCore(payload);
  assertJournalRight(auth, "log.snapshot");
  const result = handleLogSnapshot(activeStore, {
    ...logRequestBase(params, logScopeKeys(auth, params.scopeKey)),
    ...(params.afterKey !== undefined ? { after_key: params.afterKey } : {}),
  });
  return {
    state_modified: false,
    data: toJcsObjectCore({
      entries: result.entries,
      snapshot_commit_seq: result.snapshot_commit_seq,
      bundle_sha: result.bundle_sha,
      has_more: result.has_more ?? false,
      next_cursor: result.next_cursor ?? null,
    }),
  };
};

const handleLogTailVerb = (activeStore: EngineStore, auth: AuthenticatedPermit, payload: JcsObject) => {
  const params = parseLogTailPayloadCore(payload);
  assertJournalRight(auth, "log.tail");
  const result = handleLogTail(activeStore, {
    ...logRequestBase(params, logScopeKeys(auth, params.scopeKey)),
    after_seq: params.afterSeq,
  });
  return {
    state_modified: false,
    data: toJcsObjectCore({ entries: result.entries, high_water_commit_seq: result.high_water_commit_seq }),
  };
};

export async function handleDaemonControlVerb(input: {
  readonly verb: string;
  readonly payload: JcsObject;
  readonly token: string | undefined;
  readonly activeStore: EngineStore;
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
    "bundle.schema": () => handleBundleSchema(activeStore, auth, payload),
    "log.snapshot": () => handleLogSnapshotVerb(activeStore, auth, payload),
    "log.tail": () => handleLogTailVerb(activeStore, auth, payload),
    down: () => {
      if (auth.principal !== "human")
        throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "daemon shutdown requires human principal" });
      if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "daemon shutdown requires root scope" });
      if (stopFn === undefined)
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: "daemon is still booting; down was not accepted, retry capcli down",
          culprit: "engine",
          retryable: true,
        });
      scheduleAfterReply(stopFn);
      return { state_modified: false, data: { stopped: true } };
    },
  };
  const hit = Object.hasOwn(handlers, verb) ? handlers[verb] : undefined;
  if (hit === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unsupported control verb ${verb}` });
  return hit();
}
