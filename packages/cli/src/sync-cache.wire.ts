import type { JcsObject } from "@capcli/protocol";
import { canonicalizeJcs, hmacSha256Hex } from "@capcli/sdk";
import type { DyffrFramePayload } from "@dyffr/cli";
import { type DyffrCryptoProvider, bindEntityPolicy, createCodec, projectSync } from "@dyffr/codec";
import { buildMerkleTrie, computeAttestation, parseHaveAttestation, verifyHaveAttestation } from "@dyffr/merkle";
import { assertVisible, createFieldsRegistry, formatToken, parseToken } from "@dyffr/viewsig";
import type { SyncCacheState } from "./surface.types";

export function openSyncCache(cacheDir: string): SyncCacheState {
  return { dbPath: `${cacheDir}/sync-cache.db`, readEpoch: 1, activeBundleSha: null };
}

export function buildCompactSyncFrame(
  cache: SyncCacheState,
  viewId: string,
  rows: readonly JcsObject[],
  keyCol: string,
  dyffrHmacKey: string,
  sinceToken?: string,
  haveToken?: string,
): DyffrFramePayload {
  const policy = bindEntityPolicy(viewId, { key: keyCol });
  const cryptoProvider: DyffrCryptoProvider = {
    algorithm: "hmac-sha256",
    hmac: (val: string): string => hmacSha256Hex(dyffrHmacKey, val),
  };
  const codec = createCodec(policy, { crypto: cryptoProvider });
  projectSync(policy, rows[0] ?? {}, cryptoProvider);
  const trie = buildMerkleTrie(cache.readEpoch, rows, keyCol);
  const att = computeAttestation(cache.readEpoch, rows, keyCol);
  const registry = createFieldsRegistry(viewId, [keyCol]);
  if (haveToken !== undefined) verifyHaveAttestation(parseHaveAttestation(haveToken), att);
  if (sinceToken !== undefined) {
    const parsed = parseToken(sinceToken);
    formatToken(parsed);
    assertVisible(policy, parsed.viewSig, { targetKey: keyCol, fieldsRegistry: registry });
  }
  return codec.encodeFrame("=", { trieRoot: trie.rootSha256, header: canonicalizeJcs({ viewId, keyCol }) });
}
