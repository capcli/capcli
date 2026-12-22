import {
  type RegistryJson,
  SYSTEM_MANIFEST_VERSION,
  assertBundleSha64,
  canonicalizeJcs,
  createCapcliError,
  isPlainObject,
  parseJcs,
  parseSystemManifestCore,
  reqPlainObj,
  reqStr,
} from "@capcli/protocol";
import type {
  EngineRegistry,
  EngineRegistryCell,
  EngineRegistryOp,
  EngineRegistryResource,
  EngineRegistryView,
} from "./engine-registry.types.js";
import { decodeRegistryResource } from "./registry-decode-resource.core.js";
import { decodeRegistryCell, decodeRegistryView } from "./registry-decode.core.js";
import { reqRecordOf } from "./registry-schema.core.js";

export function parseRegistryJsonCore(rawJson: string): RegistryJson {
  const parsed = parseJcs(rawJson);
  if (!isPlainObject(parsed)) throw createCapcliError("E_SCHEMA_DRIFT", "registry_json must be object", "engine");
  const bundleSha = assertBundleSha64(reqStr(parsed, "bundle_sha256"), "engine");
  const sys = parseSystemManifestCore(
    canonicalizeJcs({
      capcli_version: SYSTEM_MANIFEST_VERSION,
      limits: reqPlainObj(parsed, "limits"),
      blobs: reqPlainObj(parsed, "blobs"),
    }),
  );
  return {
    bundle_sha256: bundleSha,
    limits: sys.limits,
    blobs: sys.blobs,
    cells: Object.fromEntries(reqRecordOf(parsed, "cells").map(([id, cell]) => [id, decodeRegistryCell(cell)])),
    views: Object.fromEntries(reqRecordOf(parsed, "views").map(([id, view]) => [id, decodeRegistryView(view)])),
    resources: Object.fromEntries(reqRecordOf(parsed, "resources").map(([id, res]) => [id, decodeRegistryResource(res)])),
  };
}

export function toEngineRegistryCore(reg: RegistryJson): EngineRegistry {
  const cells: Record<string, EngineRegistryCell> = {};
  for (const [cid, c] of Object.entries(reg.cells)) {
    cells[cid] = {
      schemaVer: c.schema_ver,
      concurrency: c.concurrency,
      requiredRights: c.required_rights,
      stateSchema: c.state_schema,
      transitions: c.transitions,
      prefetch: c.prefetch ?? {},
      turnBudgetCeiling: c.turn_budget_ceiling ?? null,
      messages: Object.fromEntries(
        Object.entries(c.messages).map(([m, spec]) => [
          m,
          {
            schema: spec.schema,
            requireClean: spec.require_clean,
            requireRight: spec.require_right,
            transitions: spec.transitions ?? [],
            prefetch: spec.prefetch ?? {},
          },
        ]),
      ),
      subscribes: Object.fromEntries(
        Object.entries(c.subscribes).map(([t, spec]) => [
          t,
          {
            schema: spec.schema,
            requireClean: spec.require_clean,
            transitions: spec.transitions ?? [],
          },
        ]),
      ),
    };
  }
  const views: Record<string, EngineRegistryView> = {};
  for (const [vid, v] of Object.entries(reg.views)) {
    views[vid] = {
      keyCol: v.key_col,
      keyCell: v.key_cell,
      priorityCol: v.priority_col,
      optionalParams: v.optional_params,
      ...(v.params !== undefined ? { params: v.params } : {}),
      columns: v.columns,
      fenceCols: v.fence_cols,
      volatileCols: v.columns.filter((col) => col.field_class === "volatile").map((col) => col.name),
      secretCols: v.columns.filter((col) => col.field_class === "secret").map((col) => col.name),
    };
    Object.assign(views[vid], { rootOnly: v.root_only === true });
  }
  const resources: Record<string, EngineRegistryResource> = {};
  for (const [rid, r] of Object.entries(reg.resources)) {
    resources[rid] = {
      vaultRefs: r.vault_refs,
      operations: Object.fromEntries(
        Object.entries(r.operations).map(([op, spec]): readonly [string, EngineRegistryOp] => [
          op,
          {
            method: spec.method,
            path: spec.path,
            delivery: spec.delivery,
            idempotencyHeader: spec.idempotencyHeader,
            req: spec.req,
            res: spec.res,
            simMock: spec.simMock,
          },
        ]),
      ),
    };
  }
  return { bundleSha256: reg.bundle_sha256, cells, views, resources };
}

export const parseEngineRegistryCore = (rawJson: string): EngineRegistry => toEngineRegistryCore(parseRegistryJsonCore(rawJson));
