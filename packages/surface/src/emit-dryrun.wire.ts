import type { EngineStore } from "@capcli/engine";
import { simulateTurn } from "@capcli/engine";
import type { EmitCommandOptions, VerbResult } from "@capcli/protocol";
import {
  type AuthenticatedPermit,
  DiagCode,
  type JcsValue,
  assertResolvedPayload,
  createCapcliError,
  parseJcs,
  toPrefetchedViewsMap,
} from "@capcli/protocol";
import { nowMs, resolveClientPayloadInput, sha256Hex } from "@capcli/runtime";
import { uploadWorkspaceBlob } from "./archive.wire.js";
import { type ResolvedFixtureTarget, fixtureViewIds } from "./emit-fixture.wire.js";
import { engineOptionsFor } from "./engine-options.wire.js";
import { projectDryRunMatch } from "./inspect-projection.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { hydrateBundleDir } from "./store.wire.js";
import type { SurfaceContext } from "./surface.types.js";

export function resolveInputValue(rawInput: string, ctx: SurfaceContext, scopeKey: string, store: EngineStore, upload: boolean): JcsValue {
  if (ctx.mode === "remote") {
    if (rawInput.startsWith("@"))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: "remote emit cannot reference server @file payloads",
        culprit: "caller",
      });
    return assertResolvedPayload(parseJcs(rawInput));
  }
  return resolveClientPayloadInput(rawInput, ctx.workspaceDir, upload ? (bytes) => uploadWorkspaceBlob(store, scopeKey, bytes) : undefined);
}

export function ensureActiveBundleDir(store: EngineStore, stateDir: string, bundleSha: string): string {
  const bundleDir = `${stateDir}/public/bundles/${bundleSha}`;
  hydrateBundleDir(store, bundleSha, bundleDir);
  return bundleDir;
}

export interface EmitContext {
  readonly store: EngineStore;
  readonly ctx: SurfaceContext;
  readonly auth: AuthenticatedPermit;
  readonly bundleSha: string;
  readonly scopeKey: string;
  readonly effectiveTarget: string;
  readonly payload: JcsValue;
  readonly fixResolved: ResolvedFixtureTarget | null;
  readonly opts: EmitCommandOptions;
}

export async function runDryRunEmit(emit: EmitContext): Promise<VerbResult> {
  const { store, ctx, auth, bundleSha, scopeKey, effectiveTarget, payload, fixResolved, opts } = emit;
  const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, bundleSha);
  let preStateOverride: JcsValue | undefined;
  let preStateSource: "override" | "fixture" | undefined;
  if (opts.state !== undefined) {
    preStateOverride = resolveInputValue(opts.state, ctx, scopeKey, store, false);
    preStateSource = "override";
  } else if (fixResolved !== null) {
    preStateOverride = fixResolved.fixture.state;
    preStateSource = "fixture";
  }
  const sim = await simulateTurn(
    store,
    bundleDir,
    {
      target: effectiveTarget,
      payload,
      permit_id: auth.id,
      scope_key: scopeKey,
      taint: fixResolved?.fixture.taint ?? auth.taint,
      pre_state_override: preStateOverride,
      pre_state_source: preStateSource,
      prefetched_override:
        fixResolved !== null ? toPrefetchedViewsMap(fixResolved.fixture.prefetched, sha256Hex, fixtureViewIds(fixResolved)) : undefined,
      source_schema_ver: fixResolved?.fixture.schema_ver,
      expected_epoch: opts.expectedEpoch,
      ts_override: fixResolved?.fixture.ts,
    },
    nowMs(),
    undefined,
    engineOptionsFor(store, ctx.stateDir, ctx.supervisor),
  );
  const outcome = fixResolved !== null ? projectDryRunMatch(fixResolved.fixture, sim) : sim;
  return {
    ok: true,
    verb: "emit",
    stateModified: false,
    data: toJcsObjectCore(outcome),
    presentation: { kind: "dry_run", value: outcome },
    nextCommand: `capcli emit ${effectiveTarget}${opts.fixture !== undefined ? ` --fixture ${opts.fixture}` : ""}`,
  };
}
