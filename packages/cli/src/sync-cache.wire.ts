import type { JcsObject } from "@capcli/protocol";
import { canonicalizeJcs, sha256Hex } from "@capcli/sdk";
import { bindEntityPolicy, createCodec, projectSync } from "@dyffr/codec";
import { buildMerkleTrie, computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
import { assertVisible, createFieldsRegistry, formatToken, parseToken } from "@dyffr/viewsig";
import { buildCompactSyncFrameCore, openSyncCacheCore } from "./fence-map.core";
import type { DyffrFramePayload, SyncCacheState } from "./surface.types";

export function openSyncCache(cacheDir: string): SyncCacheState {
  return openSyncCacheCore(cacheDir);
}

export function buildCompactSyncFrame(
  cache: SyncCacheState,
  viewId: string,
  rows: readonly JcsObject[],
  keyCol: string,
  dyffrHmacKey: Uint8Array,
  sinceToken?: string,
  haveToken?: string,
): DyffrFramePayload {
  const policy = bindEntityPolicy(viewId, { key: keyCol });
  const cryptoProvider = { hmac: (val: string): string => sha256Hex(val) };
  createCodec(policy, { crypto: cryptoProvider });
  projectSync(policy, rows[0] ?? {}, cryptoProvider);
  buildMerkleTrie(1, rows, keyCol);
  const att = computeAttestation(1, rows, keyCol);
  const registry = createFieldsRegistry();
  if (haveToken !== undefined) verifyHaveAttestation(parseHaveAttestation(haveToken), att);
  if (sinceToken !== undefined) {
    const parsed = parseToken(sinceToken);
    formatToken(parsed);
    assertVisible(policy, parsed.viewSig, { targetKey: keyCol, fieldsRegistry: registry });
  }
  return buildCompactSyncFrameCore(cache, viewId, rows, canonicalizeJcs({ keyCol, bytes: dyffrHmacKey.byteLength }), sinceToken);
}
