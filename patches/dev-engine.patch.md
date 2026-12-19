**6 parts total (`x = 6`)** — zero shims, zero aliases, strict `{types,core,wire,adapter}` boundaries:
- **1/6 (this):** SDK blockers (`jcs.core`, `hmac.core`) + 6 latent `.wire.ts`/worker-routing bugs across `engine`, `governance`, `surface`.
- **2/6:** Pure cores — `store`, `json-schema`, `privacy`, `permit`, `fence`.
- **3/6:** Pure cores — `view`, `worker`, `dispatch`.
- **4/6:** Pure cores — `io`, `webhook`, `mirror`.
- **5/6:** Local adapters — `fs-vault`, `worker`, `sqlite-store`, `sqlite-read` (pooled rw/ro handles).
- **6/6:** Ops & network adapters — `sqlite-ops`, `http`, `s3`.

---

### Part 1/6 — Blockers & Fatal Wiring Fixes

```diff
--- a/packages/sdk/src/jcs.core.ts
+++ b/packages/sdk/src/jcs.core.ts
@@ -1,29 +1,80 @@
-import { type JcsObject, type JcsValue, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import { type JcsObject, type JcsValue, createCapcliError } from "@capcli/protocol";
+
+const MAX_DEPTH = 64;
+const WS_RE = /[ \t\n\r]*/y;
+const NUM_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
+const STR_RE = /"(?:[^"\\\u0000-\u001F]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
+
+const isPlain = (v: unknown): v is Record<string, unknown> => {
+  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
+  const p: unknown = Object.getPrototypeOf(v);
+  return p === Object.prototype || p === null;
+};
+const assertStr = (s: string): string => {
+  if (!s.isWellFormed()) throw createCapcliError("E_CONTRACT_VIOLATION", "lone surrogate in JCS string");
+  return s;
+};
+const assertNum = (n: number): number => {
+  if (!Number.isFinite(n) || Object.is(n, -0)) throw createCapcliError("E_CONTRACT_VIOLATION", "invalid JCS number");
+  return n;
+};
+const assertKey = (k: string): string => {
+  if (k === "__proto__") throw createCapcliError("E_CONTRACT_VIOLATION", "forbidden __proto__ key");
+  return assertStr(k);
+};
 
-export function canonicalizeJcsCore(_value: JcsValue): string {
-  throw new UnimplementedError("jcs.canonicalize");
+/** RFC 8785 canonical JSON serializer. */
+export function canonicalizeJcsCore(value: JcsValue): string {
+  if (value === null || typeof value === "boolean") return String(value);
+  if (typeof value === "number") return String(assertNum(value));
+  if (typeof value === "string") return JSON.stringify(assertStr(value));
+  if (Array.isArray(value)) return `[${value.map(canonicalizeJcsCore).join(",")}]`;
+  if (!isPlain(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported JCS type ${typeof value}`);
+  return `{${Object.keys(value).sort().map((k) => {
+    const v = value[assertKey(k)];
+    if (v === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `undefined JCS value for ${k}`);
+    return `${JSON.stringify(k)}:${canonicalizeJcsCore(v as JcsValue)}`;
+  }).join(",")}}`;
 }
 
-export function parseJcsCore(_raw: string): JcsValue {
-  throw new UnimplementedError("jcs.parse");
+/** Strict RFC 8259/8785 parser rejecting dup keys, __proto__, -0, lone surrogates, depth > 64. */
+export function parseJcsCore(raw: string): JcsValue {
+  if (typeof raw !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", "expected JSON string");
+  let i = 0;
+  const fail: (msg: string) => never = (msg) => { throw createCapcliError("E_CONTRACT_VIOLATION", `${msg} at ${i}`); };
+  const ws = (): void => { WS_RE.lastIndex = i; WS_RE.exec(raw); i = WS_RE.lastIndex; };
+  const eat = (ch: string): boolean => raw[i] === ch ? ((i += 1), true) : false;
+  const match = (re: RegExp, msg: string): string => {
+    re.lastIndex = i;
+    const tok = re.exec(raw)?.[0];
+    if (tok === undefined) return fail(msg);
+    i = re.lastIndex;
+    return tok;
+  };
+  const str = (): string => assertStr(JSON.parse(match(STR_RE, "invalid string")) as string);
+  const val = (d: number): JcsValue => {
+    if (d > MAX_DEPTH) return fail("nesting depth exceeded");
+    ws();
+    const ch = raw[i];
+    if (ch === '"') return str();
+    if (ch === "[") return arr(d + 1);
+    if (ch === "{") return obj(d + 1);
+    if (raw.startsWith("true", i)) { i += 4; return true; }
+    if (raw.startsWith("false", i)) { i += 5; return false; }
+    if (raw.startsWith("null", i)) { i += 4; return null; }
+    return assertNum(Number(match(NUM_RE, "unexpected token")));
+  };
+  const arr = (d: number): JcsValue[] => {
+    i += 1; ws();
+    const out: JcsValue[] = [];
+    if (eat("]")) return out;
+    do { out.push(val(d)); ws(); } while (eat(","));
+    return eat("]") ? out : fail("expected ]");
+  };
+  const obj = (d: number): JcsObject => {
+    i += 1; ws();
+    const out: Record<string, JcsValue> = {};
+    if (eat("}")) return out;
+    const seen = new Set<string>();
+    do {
+      ws();
+      const k = assertKey(str());
+      if (seen.has(k)) return fail(`duplicate key ${k}`);
+      seen.add(k); ws();
+      if (!eat(":")) return fail("expected :");
+      out[k] = val(d); ws();
+    } while (eat(","));
+    return eat("}") ? out : fail("expected }");
+  };
+  const res = val(0);
+  ws();
+  return i === raw.length ? res : fail("trailing input");
 }
 
+/** Validate plain JSON value recursively with RFC 8785 constraints. */
 export function assertStrictJcsCore(value: unknown): JcsValue {
-  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
-  if (typeof value === "number") {
-    if (!Number.isFinite(value) || Object.is(value, -0)) {
-      throw createCapcliError("E_CONTRACT_VIOLATION", "invalid JCS number");
-    }
-    return value;
-  }
+  if (value === null || typeof value === "boolean") return value;
+  if (typeof value === "string") return assertStr(value);
+  if (typeof value === "number") return assertNum(value);
   if (Array.isArray(value)) return value.map((item) => assertStrictJcsCore(item));
-  if (typeof value !== "object") {
-    throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported JCS type ${typeof value}`);
-  }
-  const proto: unknown = Object.getPrototypeOf(value);
-  if (proto !== Object.getPrototypeOf({}) && proto !== null) {
-    throw createCapcliError("E_CONTRACT_VIOLATION", "expected plain JCS object");
-  }
-  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, assertStrictJcsCore(v)]));
+  if (!isPlain(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported JCS type ${typeof value}`);
+  return Object.fromEntries(Object.entries(value).map(([k, v]) => [assertKey(k), assertStrictJcsCore(v)]));
 }
```

```diff
--- a/packages/sdk/src/hmac.core.ts
+++ b/packages/sdk/src/hmac.core.ts
@@ -1,13 +1,12 @@
-import { UnimplementedError } from "@capcli/protocol";
+import { createHash, createHmac } from "node:crypto";
 
-export function sha256HexCore(_data: string): string {
-  throw new UnimplementedError("hmac.sha256Hex");
-}
+/** Lowercase SHA-256 hex digest of UTF-8 input. */
+export const sha256HexCore = (data: string): string => createHash("sha256").update(data, "utf8").digest("hex");
 
-export function hmacSha256HexCore(_key: string, _message: string): string {
-  throw new UnimplementedError("hmac.hmacSha256Hex");
-}
+/** Lowercase HMAC-SHA256 hex tag for UTF-8 key and message. */
+export const hmacSha256HexCore = (key: string, message: string): string => createHmac("sha256", key).update(message, "utf8").digest("hex");
 
-export function deriveTurnUuidCore(_permitId: string, _signalId: string, _opSeq: number): string {
-  throw new UnimplementedError("hmac.deriveTurnUuid");
+/** Deterministic RFC-4122 v8 UUID derived unambiguously from tuple. */
+export function deriveTurnUuidCore(permitId: string, signalId: string, opSeq: number): string {
+  const h = sha256HexCore(JSON.stringify([permitId, signalId, opSeq]));
+  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((Number.parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0")}${h.slice(18, 20)}-${h.slice(20, 32)}`;
 }
```

```diff
--- a/packages/engine/src/driver.types.ts
+++ b/packages/engine/src/driver.types.ts
@@ -80,6 +80,7 @@ export interface ClaimedTurnContext {
   readonly cellLastTs: number;
   readonly preStateJson: string | null;
   readonly stateSchema: SchemaNode | null;
+  readonly inputSchema: SchemaNode | null;
   readonly outboundSchemas: Readonly<Record<string, SchemaNode>>;
   readonly signalTaint: Taint;
   readonly signalScopeKey: string;
```

```diff
--- a/packages/engine/src/worker.wire.ts
+++ b/packages/engine/src/worker.wire.ts
@@ -4,6 +4,7 @@ import {
   type TurnOutputEnvelope,
   type UpcastInputEnvelope,
   type UpcastOutputEnvelope,
+  createCapcliError,
 } from "@capcli/protocol";
 import { canonicalizeEnvelope, parseJcs } from "@capcli/sdk";
 import { utf8ByteLengthAdapter } from "./fs-vault.adapter";
@@ -11,6 +12,14 @@ import { assertNoVaultLeakCore } from "./privacy.core";
 import { spawnBunWorkerAdapter, spawnBunWorkerSyncAdapter } from "./worker.adapter";
 import { decodeTurnOutputCore, decodeUpcastOutputCore, validateWorkerEgressCore } from "./worker.core";
 
+const SAFE_CELL_ID = /^[a-zA-Z0-9._-]+$/;
+
+/** Canonical compiled worker JS path inside a bundle directory. */
+export function cellWorkerPath(bundleDir: string, cellId: string): string {
+  if (!SAFE_CELL_ID.test(cellId) || cellId === "." || cellId === "..") {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell id ${cellId}`, "engine");
+  }
+  return `${bundleDir}/cells/${cellId}.js`;
+}
+
 function encodeTurnWorkerInput(input: TurnInputEnvelope, maxEgressBytes: number, vaultLiterals: readonly string[]): string {
@@ -25,44 +34,44 @@ function decodeTurnWorkerOutput(rawOut: string, vaultLiterals: readonly string[]
 }
 
 export async function runColdCellWorker(
-  bundlePath: string,
+  workerFile: string,
   input: TurnInputEnvelope,
   timeoutMs: number,
   maxEgressBytes: number,
   vaultLiterals: readonly string[],
 ): Promise<TurnOutputEnvelope> {
   const encoded = encodeTurnWorkerInput(input, maxEgressBytes, vaultLiterals);
-  const rawOut = await spawnBunWorkerAdapter(bundlePath, "turn", encoded, timeoutMs, maxEgressBytes);
+  const rawOut = await spawnBunWorkerAdapter(workerFile, "turn", encoded, timeoutMs, maxEgressBytes);
   return decodeTurnWorkerOutput(rawOut, vaultLiterals);
 }
 
 export function runColdCellWorkerSync(
-  bundlePath: string,
+  workerFile: string,
   input: TurnInputEnvelope,
   timeoutMs: number,
   maxEgressBytes: number,
   vaultLiterals: readonly string[],
 ): TurnOutputEnvelope {
   const encoded = encodeTurnWorkerInput(input, maxEgressBytes, vaultLiterals);
-  const rawOut = spawnBunWorkerSyncAdapter(bundlePath, "turn", encoded, timeoutMs, maxEgressBytes);
+  const rawOut = spawnBunWorkerSyncAdapter(workerFile, "turn", encoded, timeoutMs, maxEgressBytes);
   return decodeTurnWorkerOutput(rawOut, vaultLiterals);
 }
 
 export async function runColdUpcastWorker(
-  bundlePath: string,
+  workerFile: string,
   input: UpcastInputEnvelope,
   timeoutMs: number,
 ): Promise<UpcastOutputEnvelope> {
   const encoded = canonicalizeEnvelope(input);
   validateWorkerEgressCore(utf8ByteLengthAdapter(encoded), FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
-  const rawOut = await spawnBunWorkerAdapter(bundlePath, "upcast", encoded, timeoutMs, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
+  const rawOut = await spawnBunWorkerAdapter(workerFile, "upcast", encoded, timeoutMs, FROZEN_LIMITS.MAX_UPCAST_EGRESS_BYTES);
   return decodeUpcastOutputCore(parseJcs(rawOut));
 }
 
 export async function upcastFixtureInput(
-  bundlePath: string,
+  workerFile: string,
   fromVer: number,
   toVer: number,
   message: string,
@@ -72,10 +81,10 @@ export async function upcastFixtureInput(
 ): Promise<{ readonly state: JcsValue | null; readonly payload: JcsValue }> {
   if (fromVer >= toVer) return { state, payload };
   const nextState =
     state !== null
-      ? (await runColdUpcastWorker(bundlePath, { kind: "state", from_ver: fromVer, to_ver: toVer, value: state }, timeoutMs)).value
+      ? (await runColdUpcastWorker(workerFile, { kind: "state", from_ver: fromVer, to_ver: toVer, value: state }, timeoutMs)).value
       : null;
   const nextPayload = (
-    await runColdUpcastWorker(bundlePath, { kind: "signal", from_ver: fromVer, to_ver: toVer, message, value: payload }, timeoutMs)
+    await runColdUpcastWorker(workerFile, { kind: "signal", from_ver: fromVer, to_ver: toVer, message, value: payload }, timeoutMs)
   ).value;
   return { state: nextState, payload: nextPayload };
 }
```

```diff
--- a/packages/engine/src/index.ts
+++ b/packages/engine/src/index.ts
@@ -85,4 +85,4 @@ export {
 export { buildViewDefinition, executeViewQuery } from "./view.wire";
 export { handleWebhookIngress, renderPrometheusMetrics, startWebhookServer } from "./webhook.wire";
-export { runColdCellWorker, runColdCellWorkerSync, runColdUpcastWorker, upcastFixtureInput } from "./worker.wire";
+export { cellWorkerPath, runColdCellWorker, runColdCellWorkerSync, runColdUpcastWorker, upcastFixtureInput } from "./worker.wire";
```

```diff
--- a/packages/engine/src/dispatch.wire.ts
+++ b/packages/engine/src/dispatch.wire.ts
@@ -16,6 +16,7 @@ import {
   type ViewFenceSpec,
   type WaitStatus,
   createCapcliError,
+  parseSignalTarget,
 } from "@capcli/protocol";
 import { canonicalizeEnvelope, canonicalizeJcs, parseJcs } from "@capcli/sdk";
 import {
@@ -64,7 +65,7 @@ import { assertDiskMarginCore, assertTxnBudgetCore, deriveStateDirFromDbPathCore
 import type { JournalRow, SignalRow } from "./store.types";
 import { readActiveRegistry, readInstanceConfig } from "./store.wire";
 import { executeViewQuery } from "./view.wire";
-import { runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";
+import { cellWorkerPath, runColdCellWorker, runColdCellWorkerSync } from "./worker.wire";
 
 type PreparedTurn =
@@ -148,14 +149,17 @@ function finalizeTurnExecution(
   dedupTtlMs: number,
 ): DispatchCycleResult {
   validateTurnOutputEffects(turnCtx, output, vaultLiterals);
-  const redactedInput = canonicalizeJcs(redactSecretsCore(parseJcs(canonicalizeEnvelope(turnInput)), null));
+  const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
+  const redactedState = rawPreState !== null ? redactSecretsCore(rawPreState, turnCtx.stateSchema) : null;
+  const redactedInput = canonicalizeEnvelope({
+    ...turnInput,
+    state: redactedState,
+    payload: redactSecretsCore(turnInput.payload, turnCtx.inputSchema),
+  });
   const derivedIds = output.effects.map(() => newEngineUuidAdapter());
   const now = nowMsAdapter();
   const plan = planTurnCommitCore(
     sig,
     turnCtx,
     output,
     redactedInput,
     null,
-    turnCtx.preStateJson,
+    redactedState !== null ? canonicalizeJcs(redactedState) : null,
     derivedIds,
     now,
     now - turnStart,
     dedupTtlMs,
   );
   const txnStart = nowMsAdapter();
   const committed = commitTurnPlanAdapter(store, plan);
-  assertTxnBudgetCore(nowMsAdapter() - txnStart, FROZEN_LIMITS.TXN_CEILING_MS);
+  try {
+    assertTxnBudgetCore(nowMsAdapter() - txnStart, FROZEN_LIMITS.TXN_CEILING_MS);
+  } catch (err) {
+    process.stderr.write(`${JSON.stringify({ event: "txn_budget_exceeded", op: "turn_commit", signal_id: sig.id, msg: String(err) })}\n`);
+  }
   return committed;
 }
@@ -191,7 +195,13 @@ async function executeSingleTurn(
   try {
     const prep = prepareTurnExecution(store, bundleDir, sig, turnStart, limits);
     if (prep.kind === "staged") return prep.result;
-    const output = await runColdCellWorker(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals);
+    const output = await runColdCellWorker(
+      cellWorkerPath(bundleDir, parseSignalTarget(sig.target).cellId),
+      prep.turnInput,
+      limits.timeout_ms,
+      prep.turnCtx.wireBytesCeiling,
+      prep.vaultLiterals,
+    );
     return finalizeTurnExecution(store, sig, prep.turnCtx, prep.turnInput, output, prep.vaultLiterals, turnStart, limits.dedup_ttl_ms);
   } catch (err) {
     return recordTurnFailure(store, sig, extractFaultInfoAdapter(err), turnStart);
@@ -238,7 +248,13 @@ export function runDispatchBatchSync(
               prep.turnCtx,
               prep.turnInput,
-              runColdCellWorkerSync(bundleDir, prep.turnInput, limits.timeout_ms, prep.turnCtx.wireBytesCeiling, prep.vaultLiterals),
+              runColdCellWorkerSync(
+                cellWorkerPath(bundleDir, parseSignalTarget(sig.target).cellId),
+                prep.turnInput,
+                limits.timeout_ms,
+                prep.turnCtx.wireBytesCeiling,
+                prep.vaultLiterals,
+              ),
               prep.vaultLiterals,
               tickNow,
               limits.dedup_ttl_ms,
```

```diff
--- a/packages/engine/src/dry-run.wire.ts
+++ b/packages/engine/src/dry-run.wire.ts
@@ -25,7 +25,7 @@ import { assertPermitRowActiveCore, canSatisfyTaintCore, matchPermitRightCore }
 import { readAdmissionRowsAdapter, readTurnRowsAdapter } from "./sqlite-ops.adapter";
 import { deriveStateDirFromDbPathCore } from "./store.core";
 import { readActiveRegistry, readInstanceConfig } from "./store.wire";
-import { runColdCellWorker, upcastFixtureInput } from "./worker.wire";
+import { cellWorkerPath, runColdCellWorker, upcastFixtureInput } from "./worker.wire";
 
 function simulateIoDryRun(
@@ -80,8 +80,9 @@ export async function simulateTurn(
   const rawTurn = readTurnRowsAdapter(store, syntheticSig);
   const turnCtx = buildDryRunTurnContextCore(syntheticSig, registry, rawTurn, input.preStateOverride, limits);
   const rawPreState = turnCtx.preStateJson !== null ? parseJcs(turnCtx.preStateJson) : null;
+  const workerFile = cellWorkerPath(bundleDir, parsedTarget.cellId);
   const upcasted = await upcastFixtureInput(
-    bundleDir,
+    workerFile,
     input.sourceSchemaVer ?? meta.cellSchemaVer,
     meta.cellSchemaVer,
     meta.msgName,
@@ -105,7 +106,7 @@ export async function simulateTurn(
     state: upcasted.state,
     payload: upcasted.payload,
   };
-  const output = await runColdCellWorker(bundleDir, turnInput, limits.timeout_ms, turnCtx.wireBytesCeiling, vaultLiterals);
+  const output = await runColdCellWorker(workerFile, turnInput, limits.timeout_ms, turnCtx.wireBytesCeiling, vaultLiterals);
   const nextStatus = validateTurnOutputEffects(turnCtx, output, vaultLiterals);
   return {
```

```diff
--- a/packages/engine/src/mirror.wire.ts
+++ b/packages/engine/src/mirror.wire.ts
@@ -35,6 +35,7 @@ export async function initMirrorSeed(
     signS3RequestCore("PUT", headKey, buildMirrorIfNoneMatchHeadersCore(), sha256BytesAdapter(headBytes)),
     headBytes,
   );
+  if (!etag) throw createCapcliError("E_MIRROR_IO", "mirror head PUT missing etag", "engine");
   return { head, etag: etag ?? "" };
 }
 
@@ -46,6 +47,7 @@ export async function claimMirrorOnBoot(
   const headUrl = buildMirrorHeadKeyCore(config.uri);
   const headObj = await s3GetObjectAdapter(headUrl, signS3RequestCore("GET", headUrl, {}, ""));
   if (headObj === null) throw createCapcliError("E_MIRROR_IO", "mirror head.json not found", "engine");
+  if (!headObj.etag) throw createCapcliError("E_MIRROR_IO", "mirror head GET missing etag", "engine");
   const head = decodeMirrorHeadCore(headObj.bytes);
   const baseUrl = buildMirrorBaseKeyCore(config.uri, head.gen);
   const baseZst = await s3GetObjectAdapter(baseUrl, signS3RequestCore("GET", baseUrl, {}, ""));
@@ -57,10 +59,10 @@ export async function claimMirrorOnBoot(
     const walObj = await s3GetObjectAdapter(chunkUrl, signS3RequestCore("GET", chunkUrl, {}, ""));
     if (walObj !== null) applyWalChunkAdapter(dbPath, walObj.bytes);
   }
-  const claimed: MirrorLease = {
+  const acquired = await refreshMirrorHeartbeat(config, {
     head: { ...head, epoch: head.epoch + 1, holder_id: instanceId },
-    etag: headObj.etag ?? "",
-  };
-  return flushMirrorCheckpoint(config, dbPath, claimed, nowMs);
+    etag: headObj.etag,
+  }, nowMs);
+  return flushMirrorCheckpoint(config, dbPath, acquired, nowMs);
 }
 
 export async function shipWalChunks(
@@ -94,9 +96,10 @@ export async function refreshMirrorHeartbeat(
   lease: MirrorLease,
   nowMs: number = nowMsAdapter(),
 ): Promise<MirrorLease> {
+  if (lease.etag.length === 0) throw createCapcliError("E_MIRROR_FENCED", "mirror lease missing etag", "engine");
   const headUrl = buildMirrorHeadKeyCore(config.uri);
   const nextHead: MirrorHead = { ...lease.head, heartbeat_ts: nowMs };
   const body = encodeMirrorHeadCore(nextHead);
-  const cond = lease.etag.length > 0 ? buildMirrorIfMatchHeadersCore(lease.etag) : {};
+  const cond = buildMirrorIfMatchHeadersCore(lease.etag);
   const nextEtag = await s3PutObjectAdapter(headUrl, signS3RequestCore("PUT", headUrl, cond, sha256BytesAdapter(body)), body);
   return { head: nextHead, etag: nextEtag ?? lease.etag };
 }
```

```diff
--- a/packages/engine/src/store.wire.ts
+++ b/packages/engine/src/store.wire.ts
@@ -122,7 +122,11 @@ export function readPendingUpcastSignals(store: EngineStoreHandle): readonly Pen
 export function commitCutoverAtomic(store: EngineStoreHandle, input: CutoverCommitInput): void {
   const start = nowMsAdapter();
   commitCutoverAtomicAdapter(store, input);
-  assertTxnBudgetCore(nowMsAdapter() - start, FROZEN_LIMITS.TXN_CEILING_MS);
+  try {
+    assertTxnBudgetCore(nowMsAdapter() - start, FROZEN_LIMITS.TXN_CEILING_MS);
+  } catch (err) {
+    process.stderr.write(`${JSON.stringify({ event: "txn_budget_exceeded", op: "cutover", msg: String(err) })}\n`);
+  }
 }
```

```diff
--- a/packages/engine/src/io.wire.ts
+++ b/packages/engine/src/io.wire.ts
@@ -90,7 +90,19 @@ async function executeIoRealCall(
   nowMs: number,
   mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
 ): Promise<{ readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined }> {
-  assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
+  try {
+    assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
+  } catch (err) {
+    if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== "E_IO_RATE_LIMIT") throw err;
+    const limited: IoExecutionResult = {
+      status: "retry",
+      error_code: "E_IO_RATE_LIMIT",
+      next_deliver_at: nowMs + 60_000,
+      reply_payload: normalizeIoReplyCore(false, undefined, "E_IO_RATE_LIMIT", 429, outboxId),
+    };
+    markIoOutboxResultAdapter(store, outboxId, limited);
+    return { result: limited, mirror: mirror?.lease };
+  }
   const secrets = resolveVaultSecretsAdapter(spec.vault_refs, deriveStateDirFromDbPathCore(store.dbPath));
```

```diff
--- a/packages/governance/src/determinism.wire.ts
+++ b/packages/governance/src/determinism.wire.ts
@@ -1,4 +1,4 @@
-import { runColdCellWorker, upcastFixtureInput } from "@capcli/engine";
+import { cellWorkerPath, runColdCellWorker, upcastFixtureInput } from "@capcli/engine";
 import { type CellFixtureTurn, type Diagnostic, type SystemLimits, type VerifyStageResult, createCapcliError } from "@capcli/protocol";
 import { canonicalizeEnvelope } from "@capcli/sdk";
 import { nowMsGovAdapter } from "./verify.adapter";
@@ -17,8 +17,9 @@ async function runFixtureDeterminism(
 ): Promise<readonly Diagnostic[]> {
   const ver = fix.schemaVer ?? mod.manifest.schema_ver;
   try {
+    const workerFile = cellWorkerPath(stagingDir, mod.manifest.id);
     const upcasted = await upcastFixtureInput(
-      stagingDir,
+      workerFile,
       ver,
       mod.manifest.schema_ver,
       fix.message,
@@ -40,8 +41,8 @@ async function runFixtureDeterminism(
         signal_id: fix.name,
       },
     } as const;
-    const runA = await runColdCellWorker(stagingDir, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
-    const runB = await runColdCellWorker(stagingDir, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
+    const runA = await runColdCellWorker(workerFile, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
+    const runB = await runColdCellWorker(workerFile, input, limits.timeout_ms, limits.max_call_egress_bytes, []);
     if (canonicalizeEnvelope(runA) !== canonicalizeEnvelope(runB)) {
```

```diff
--- a/packages/governance/src/upcast.wire.ts
+++ b/packages/governance/src/upcast.wire.ts
@@ -1,6 +1,7 @@
 import {
   type CellStateUpgrade,
   type SignalPayloadUpgrade,
+  cellWorkerPath,
   readPendingUpcastCells,
   readPendingUpcastSignals,
   runColdUpcastWorker,
@@ -21,7 +22,7 @@ export async function collectPendingUpcasts(
     }
     return [
       runColdUpcastWorker(
-        bundleDir,
+        cellWorkerPath(bundleDir, row.cellType),
         { kind: "state", from_ver: row.schemaVer, to_ver: targetCell.schema_ver, value: parseJcs(row.jsonState) },
         timeoutMs,
       ).then(
@@ -45,7 +46,7 @@ export async function collectPendingUpcasts(
     }
     return [
       runColdUpcastWorker(
-        bundleDir,
+        cellWorkerPath(bundleDir, cellId),
         { kind: "signal", from_ver: sig.schemaVer, to_ver: targetCell.schema_ver, message: msgName, value: parseJcs(sig.payloadRef) },
         timeoutMs,
       ).then(
```

```diff
--- a/packages/governance/src/verify-run.wire.ts
+++ b/packages/governance/src/verify-run.wire.ts
@@ -46,12 +46,14 @@ async function executeFullVerify(
   viewProofStage: VerifyStageResult,
   inferredRights: Readonly<Record<string, readonly string[]>> | undefined,
 ): Promise<VerifyReport> {
-  const detStage = await runDeterminismStage(stagingDir, artifacts);
+  materializeBundleDirAdapter(stagingDir, staged);
+  const bundleDir = `${stagingDir}/${staged.bundle_sha256}`;
+  const detStage = await runDeterminismStage(bundleDir, artifacts);
   const resStage = runResourcesStage(artifacts);
   const snap = createBackupSnapshot(store, stagingDir);
   const snapStore = openEngineStore(snap.filePath);
   try {
     const viewStage = runViewsIsolationStage(snapStore, provenViews, viewProofStage, artifacts);
-    const tailStages = await runSnapshotAndTailStages(store, snapStore, stagingDir, snap.filePath, staged, artifacts);
+    const tailStages = await runSnapshotAndTailStages(store, snapStore, bundleDir, snap.filePath, staged, artifacts);
     return assembleVerifyReportCore(staged, [compileStage, detStage, resStage, viewStage, ...tailStages], inferredRights);
   } finally {
     snapStore.close();
```

```diff
--- a/packages/surface/src/actions.wire.ts
+++ b/packages/surface/src/actions.wire.ts
@@ -2,6 +2,7 @@ import {
   admitSignal,
   assertAgentIntent,
   assertEnvMatch,
+  cellWorkerPath,
   hydrateBundleArtifacts,
   narrowScopeKey,
   parseRegistryJson,
@@ -217,7 +218,7 @@ async function runLiveEmit(
   if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
     const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, bundleSha);
     const upcasted = await upcastFixtureInput(
-      bundleDir,
+      cellWorkerPath(bundleDir, parseSignalTarget(effectiveTarget).cellId),
       fixResolved.fixture.schema_ver,
       fixResolved.cellEntry.schema_ver,
       fixResolved.fixture.message,
```

Ready for **Part 2/6** (`store.core`, `json-schema.core`, `privacy.core`, `permit.core`, `fence.core`) on your go.

### Part 2/6 — Pure Cores (`store`, `json-schema`, `privacy`, `permit`, `fence`)

```diff
--- a/packages/engine/src/store.core.ts
+++ b/packages/engine/src/store.core.ts
@@ -1,14 +1,51 @@
-import { type InstanceConfig, type RegistryJson, type RuntimeEnv, UnimplementedError, createCapcliError } from "@capcli/protocol";
+import {
+  DEFAULT_SYSTEM_LIMITS,
+  type InstanceConfig,
+  type JournalArchiveMode,
+  type RegistryJson,
+  type RuntimeEnv,
+  type SimMode,
+  type TopologyMode,
+  createCapcliError,
+} from "@capcli/protocol";
+import { isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";
+
+const ENVS: readonly RuntimeEnv[] = ["dev", "sim", "prod"];
+const TOPOLOGIES: readonly TopologyMode[] = ["standalone", "sharded"];
+const ARCHIVE_MODES: readonly JournalArchiveMode[] = ["disabled", "archive"];
+const SIM_MODES: readonly SimMode[] = ["mock", "sandbox", "dry-run", "prod-only"];
+const SAFE_CELL_RE = /^[a-zA-Z0-9._-]+$/;
+const SAFE_FIELD_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
+
+const CORE_SCHEMA_DDL: readonly string[] = [
+  "CREATE TABLE IF NOT EXISTS runtime_meta (id INTEGER PRIMARY KEY CHECK (id = 1), instance_id TEXT NOT NULL, write_seq INTEGER NOT NULL DEFAULT 0, active_bundle_sha TEXT, instance_config_json TEXT NOT NULL, mirror_epoch INTEGER NOT NULL DEFAULT 0, mirror_gen INTEGER NOT NULL DEFAULT 0, heartbeat_ts INTEGER NOT NULL DEFAULT 0, cutover_locked INTEGER NOT NULL DEFAULT 0)",
+  "CREATE TABLE IF NOT EXISTS applied_bundles (bundle_sha256 TEXT PRIMARY KEY, registry_json TEXT NOT NULL, contracts_dts TEXT NOT NULL, artifacts_zst BLOB NOT NULL, created_at INTEGER NOT NULL)",
+  "CREATE TABLE IF NOT EXISTS cells (cell_type TEXT NOT NULL, scope_key TEXT NOT NULL, partition_key TEXT NOT NULL, schema_ver INTEGER NOT NULL, state_epoch INTEGER NOT NULL DEFAULT 1, taint TEXT NOT NULL CHECK (taint IN ('clean','untrusted')), json_state TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active','paused','quarantined','retired','deleted')), paused_until INTEGER, retired_at INTEGER, deleted_at INTEGER, last_ts INTEGER NOT NULL, PRIMARY KEY (cell_type, scope_key, partition_key))",
+  "CREATE INDEX IF NOT EXISTS idx_cells_status ON cells(status, cell_type, scope_key) WHERE deleted_at IS NULL",
+  "CREATE TABLE IF NOT EXISTS signals (id TEXT PRIMARY KEY, target TEXT NOT NULL, payload_ref TEXT NOT NULL, permit_id TEXT NOT NULL, root_id TEXT NOT NULL, scope_key TEXT NOT NULL, corr_id TEXT NOT NULL, causation_id TEXT, reply_to TEXT, cancel_key TEXT, deliver_at INTEGER NOT NULL, idempotency_key TEXT NOT NULL, priority TEXT NOT NULL CHECK (priority IN ('CONTROL','OPS','WORK')), schema_ver INTEGER NOT NULL, precondition_json TEXT, taint TEXT NOT NULL CHECK (taint IN ('clean','untrusted')), attempts INTEGER NOT NULL DEFAULT 0, leased_until INTEGER, status TEXT NOT NULL CHECK (status IN ('queued','leased','committed','cancelled','cancelled_revoked','expired','dlq','ambiguous')), audit_meta_json TEXT)",
+  "CREATE UNIQUE INDEX IF NOT EXISTS idx_signals_dedup ON signals(scope_key, target, idempotency_key)",
+  "CREATE INDEX IF NOT EXISTS idx_signals_claim ON signals(status, deliver_at, priority, id)",
+  "CREATE INDEX IF NOT EXISTS idx_signals_corr ON signals(corr_id)",
+  "CREATE INDEX IF NOT EXISTS idx_signals_cancel ON signals(scope_key, cancel_key) WHERE cancel_key IS NOT NULL",
+  "CREATE TABLE IF NOT EXISTS dedup_keys (cell_type TEXT NOT NULL, scope_key TEXT NOT NULL, partition_key TEXT NOT NULL, idempotency_key TEXT NOT NULL, signal_id TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (cell_type, scope_key, partition_key, idempotency_key))",
+  "CREATE INDEX IF NOT EXISTS idx_dedup_expires ON dedup_keys(expires_at)",
+  "CREATE TABLE IF NOT EXISTS io_outbox (id TEXT PRIMARY KEY, signal_id TEXT NOT NULL, permit_id TEXT NOT NULL DEFAULT '', resource_id TEXT NOT NULL, op TEXT NOT NULL, scope_key TEXT NOT NULL, req_json TEXT NOT NULL, reply_to TEXT NOT NULL, idempotency_key TEXT NOT NULL, deliver_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL CHECK (status IN ('pending','in_flight','done','ambiguous','failed')), leased_until INTEGER, http_status INTEGER, error_code TEXT, created_at INTEGER NOT NULL DEFAULT 0)",
+  "CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_dedup ON io_outbox(signal_id, resource_id, op, idempotency_key)",
+  "CREATE INDEX IF NOT EXISTS idx_outbox_claim ON io_outbox(status, deliver_at, id)",
+  "CREATE INDEX IF NOT EXISTS idx_outbox_quota ON io_outbox(resource_id, created_at)",
+  "CREATE TABLE IF NOT EXISTS blobs (sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL, mime TEXT NOT NULL, created_at INTEGER NOT NULL)",
+  "CREATE TABLE IF NOT EXISTS blob_refs (sha256 TEXT NOT NULL, scope_key TEXT NOT NULL, ref_kind TEXT NOT NULL, ref_id TEXT NOT NULL, PRIMARY KEY (sha256, scope_key, ref_kind, ref_id))",
+  "CREATE INDEX IF NOT EXISTS idx_blob_refs_ref ON blob_refs(scope_key, ref_kind, ref_id)",
+  "CREATE TABLE IF NOT EXISTS permits (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, principal TEXT NOT NULL CHECK (principal IN ('human','agent','service')), taint TEXT NOT NULL CHECK (taint IN ('clean','untrusted')), scope_key TEXT NOT NULL, rights_json TEXT NOT NULL, webhook_resource TEXT, turn_budget INTEGER NOT NULL, paused_until INTEGER, expires_at INTEGER, revoked_at INTEGER)",
+  "CREATE INDEX IF NOT EXISTS idx_permits_webhook ON permits(webhook_resource) WHERE webhook_resource IS NOT NULL AND revoked_at IS NULL",
+  "CREATE TABLE IF NOT EXISTS journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL UNIQUE, signal_id TEXT NOT NULL, corr_id TEXT NOT NULL, target TEXT NOT NULL, cell_type TEXT NOT NULL, partition_key TEXT NOT NULL, scope_key TEXT NOT NULL, permit_id TEXT NOT NULL, audit_meta_json TEXT, input_json TEXT NOT NULL, pre_state_json TEXT, prefetched_json TEXT, ctx_ts INTEGER NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER NOT NULL, attempts INTEGER NOT NULL, budget_spent INTEGER NOT NULL, error_code TEXT, state_diff_json TEXT, effects_json TEXT NOT NULL, logs_json TEXT NOT NULL, ingest_ts INTEGER NOT NULL)",
+  "CREATE TABLE IF NOT EXISTS pending_applies (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, bundle_sha256 TEXT NOT NULL, base_bundle_sha TEXT, env TEXT NOT NULL, change_class TEXT NOT NULL, proposed_by TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired')))",
+  "CREATE INDEX IF NOT EXISTS idx_pending_root_status ON pending_applies(root_id, status)",
+  "CREATE TABLE IF NOT EXISTS denial_events (id INTEGER PRIMARY KEY AUTOINCREMENT, permit_id TEXT NOT NULL, target TEXT NOT NULL, error_code TEXT NOT NULL, created_at INTEGER NOT NULL)",
+  "CREATE INDEX IF NOT EXISTS idx_denials_permit_ts ON denial_events(permit_id, created_at)",
+];
 
-export function assertSafeDbPathCore(_dbPath: string): string {
-  throw new UnimplementedError("store.open");
+export function assertSafeDbPathCore(dbPath: string): string {
+  if (dbPath.length === 0 || dbPath.trim() !== dbPath || dbPath.includes("\0") || dbPath === ":memory:" || dbPath.startsWith("file:")) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe db path ${dbPath}`, "caller");
+  }
+  if (dbPath.split(/[\\/]/).includes("..")) throw createCapcliError("E_CONTRACT_VIOLATION", `db path traversal ${dbPath}`, "caller");
+  return dbPath;
 }
 
-export function buildCoreSchemaDdlCore(): readonly string[] {
-  throw new UnimplementedError("store.schemaDdl");
-}
+export const buildCoreSchemaDdlCore = (): readonly string[] => CORE_SCHEMA_DDL;
 
 export function buildJournalIndexDdlCore(): readonly string[] {
   return [
@@ -20,12 +57,38 @@ export function buildJournalIndexDdlCore(): readonly string[] {
   ];
 }
 
-export function assertBootPragmaCore(_journalMode: string, _synchronous: number, _userVersion: number, _expectedVersion: number): void {
-  throw new UnimplementedError("store.assertBootPragma");
+export function assertBootPragmaCore(journalMode: string, synchronous: number, userVersion: number, expectedVersion: number): void {
+  if (journalMode.toLowerCase() !== "wal") throw createCapcliError("E_SCHEMA_DRIFT", `expected WAL, got ${journalMode}`, "engine");
+  if (synchronous < 2) throw createCapcliError("E_SCHEMA_DRIFT", `expected synchronous>=FULL, got ${synchronous}`, "engine");
+  if (userVersion !== expectedVersion) {
+    throw createCapcliError("E_SCHEMA_DRIFT", `schema user_version ${userVersion} != ${expectedVersion}`, "engine", userVersion, expectedVersion);
+  }
 }
 
-export function parseRuntimeInstanceConfigCore(_instanceConfigJson: string): InstanceConfig {
-  throw new UnimplementedError("store.parseInstanceConfig");
+export function parseRuntimeInstanceConfigCore(instanceConfigJson: string): InstanceConfig {
+  const obj = parseJcs(instanceConfigJson);
+  if (!isJcsObject(obj)) throw createCapcliError("E_SCHEMA_DRIFT", "instance config must be object", "engine");
+  const env = ENVS.find((x) => x === obj["env"]);
+  const topology = TOPOLOGIES.find((x) => x === obj["topology_mode"]);
+  const archive = ARCHIVE_MODES.find((x) => x === obj["journal_archive_mode"]);
+  const simObj = obj["sim"];
+  const simMode = isJcsObject(simObj) ? SIM_MODES.find((x) => x === simObj["mode"]) : undefined;
+  const vault = obj["vault"];
+  const endpoints = obj["endpoints"];
+  const maxWorkers = obj["max_workers"];
+  if (
+    env === undefined || topology === undefined || archive === undefined || simMode === undefined ||
+    typeof obj["mirror_sync"] !== "boolean" || !isJcsObject(vault) || typeof vault["backend"] !== "string" ||
+    !isJcsObject(endpoints) || typeof maxWorkers !== "number" || !Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 64
+  ) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt instance_config_json", "engine");
+  for (const [k, v] of Object.entries(endpoints)) {
+    if (!isJcsObject(v) || typeof v["baseUrl"] !== "string" || !Array.isArray(v["egressHosts"]) || !v["egressHosts"].every((h) => typeof h === "string")) {
+      throw createCapcliError("E_SCHEMA_DRIFT", `corrupt endpoint binding ${k}`, "engine");
+    }
+  }
+  return {
+    env,
+    mirror_sync: obj["mirror_sync"],
+    topology_mode: topology,
+    journal_archive_mode: archive,
+    sim: { mode: simMode },
+    endpoints: endpoints as unknown as InstanceConfig["endpoints"],
+    vault: { backend: vault["backend"] },
+    max_workers: maxWorkers,
+  };
 }
 
 export function assertEnvMatchCore(actualEnv: RuntimeEnv, requestedEnv?: RuntimeEnv): RuntimeEnv {
@@ -35,26 +98,42 @@ export function assertEnvMatchCore(actualEnv: RuntimeEnv, requestedEnv?: Runtime
   return actualEnv;
 }
 
-export function assertTxnBudgetCore(_elapsedMs: number, _ceilingMs: number): void {
-  throw new UnimplementedError("store.assertTxnBudget");
+export function assertTxnBudgetCore(elapsedMs: number, ceilingMs: number): void {
+  if (!Number.isFinite(elapsedMs) || elapsedMs > ceilingMs) {
+    throw createCapcliError("E_TXN_TIMEOUT", `txn ${elapsedMs}ms exceeded ${ceilingMs}ms`, "engine", elapsedMs, ceilingMs);
+  }
 }
 
-export function assertDiskMarginCore(_freePct: number, _minFreePct: number): void {
-  throw new UnimplementedError("store.assertDiskMargin");
+export function assertDiskMarginCore(freePct: number, minFreePct: number): void {
+  if (!Number.isFinite(freePct) || freePct < minFreePct) {
+    throw createCapcliError("E_DISK_MARGIN", `free disk ${freePct}% below ${minFreePct}%`, "engine", freePct, minFreePct);
+  }
 }
 
-export function buildCellIndexDdlCore(_cellId: string, _indexes: readonly (string | readonly string[])[]): readonly string[] {
-  throw new UnimplementedError("store.buildCellIndexDdl");
+export function buildCellIndexDdlCore(cellId: string, indexes: readonly (string | readonly string[])[]): readonly string[] {
+  if (!SAFE_CELL_RE.test(cellId) || cellId === "." || cellId === "..") throw createCapcliError("E_CONTRACT_VIOLATION", `invalid cell id ${cellId}`);
+  if (indexes.length > DEFAULT_SYSTEM_LIMITS.max_indexes) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `cell ${cellId} exceeds ${DEFAULT_SYSTEM_LIMITS.max_indexes} indexes`, "cell", indexes.length, DEFAULT_SYSTEM_LIMITS.max_indexes);
+  }
+  const prefix = `${cellId.replace(/[^a-zA-Z0-9_]/g, "_")}_${sha256Hex(cellId).slice(0, 6)}`;
+  return indexes.map((spec, idx) => {
+    const fields = Array.isArray(spec) ? spec : [spec];
+    if (fields.length === 0 || !fields.every((f) => typeof f === "string" && SAFE_FIELD_RE.test(f))) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid index field on ${cellId}`);
+    }
+    const cols = fields.map((f) => `json_extract(json_state, '$.${f}')`).join(", ");
+    return `CREATE INDEX IF NOT EXISTS idx_cell_${prefix}_${idx} ON cells(scope_key, ${cols}) WHERE cell_type = '${cellId}' AND deleted_at IS NULL`;
+  });
 }
 
-export function parseRegistryJsonCore(_rawJson: string): RegistryJson {
-  throw new UnimplementedError("store.parseRegistryJson");
+export function parseRegistryJsonCore(rawJson: string): RegistryJson {
+  const obj = parseJcs(rawJson);
+  if (!isJcsObject(obj) || typeof obj["bundle_sha256"] !== "string" || !isJcsObject(obj["cells"]) || !isJcsObject(obj["views"]) || !isJcsObject(obj["resources"])) {
+    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt registry_json", "engine");
+  }
+  return obj as unknown as RegistryJson;
 }
 
-export function deriveStateDirFromDbPathCore(_dbPath: string): string {
-  throw new UnimplementedError("store.deriveStateDirFromDbPath");
+export function deriveStateDirFromDbPathCore(dbPath: string): string {
+  const norm = dbPath.replace(/\\/g, "/");
+  const priv = norm.lastIndexOf("/private/");
+  if (priv > 0) return norm.slice(0, priv);
+  const slash = norm.lastIndexOf("/");
+  return slash > 0 ? norm.slice(0, slash) : ".";
 }
 
-export function buildJournalArchiveFilenameCore(_fromSeq: number, _toSeq: number): string {
-  throw new UnimplementedError("store.buildJournalArchiveFilename");
+export function buildJournalArchiveFilenameCore(fromSeq: number, toSeq: number): string {
+  if (!Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(toSeq) || fromSeq < 0 || toSeq < fromSeq) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid archive seq range ${fromSeq}..${toSeq}`, "engine");
+  }
+  return `journal-${String(fromSeq).padStart(16, "0")}-${String(toSeq).padStart(16, "0")}.json.zst`;
 }
```

```diff
--- a/packages/engine/src/json-schema.core.ts
+++ b/packages/engine/src/json-schema.core.ts
@@ -1,5 +1,54 @@
-import { type SchemaNode, UnimplementedError } from "@capcli/protocol";
+import type { SchemaNode, SchemaPrimitiveKind } from "@capcli/protocol";
 
-export function validateSchemaNodeCore(_node: SchemaNode, _value: unknown): readonly string[] {
-  throw new UnimplementedError("jsonSchema.validateNode");
-}
+const IO_REPLY_KEYS = new Set(["ok", "data", "error_code", "http_status", "io_id"]);
+const isPlain = (v: unknown): v is Record<string, unknown> => {
+  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
+  const p: unknown = Object.getPrototypeOf(v);
+  return p === Object.prototype || p === null;
+};
+const PRIMITIVE_CHECKS: Readonly<Record<SchemaPrimitiveKind, (v: unknown) => boolean>> = {
+  string: (v) => typeof v === "string",
+  int: (v) => typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0),
+  number: (v) => typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0),
+  boolean: (v) => typeof v === "boolean",
+};
+type ValidatorMap = { readonly [K in SchemaNode["kind"]]: (n: Extract<SchemaNode, { kind: K }>, v: unknown, p: string) => readonly string[] };
+
+const VALIDATORS: ValidatorMap = {
+  primitive: (n, v, p) => (PRIMITIVE_CHECKS[n.primitive](v) ? [] : [`${p}: expected ${n.primitive}`]),
+  enum: (n, v, p) => (!Object.is(v, -0) && n.values.some((x) => Object.is(x, v)) ? [] : [`${p}: value not in enum`]),
+  literal: (n, v, p) => (!Object.is(v, -0) && Object.is(n.value, v) ? [] : [`${p}: expected literal ${String(n.value)}`]),
+  optional: (n, v, p) => (v === undefined ? [] : validateAt(n.inner, v, p)),
+  nullable: (n, v, p) => (v === null ? [] : validateAt(n.inner, v, p)),
+  array: (n, v, p) => Array.isArray(v) ? v.flatMap((item, i) => validateAt(n.items, item, `${p}[${i}]`)) : [`${p}: expected array`],
+  object: (n, v, p) => {
+    if (!isPlain(v)) return [`${p}: expected object`];
+    if (Object.hasOwn(v, "__proto__")) return [`${p}.__proto__: forbidden key`];
+    const errs: string[] = [];
+    for (const k of n.required) if (!Object.hasOwn(v, k)) errs.push(`${p}.${k}: missing required field`);
+    for (const k of Object.keys(v)) {
+      if (!Object.hasOwn(n.properties, k)) { errs.push(`${p}.${k}: unexpected field`); continue; }
+      const prop = n.properties[k];
+      if (prop !== undefined) errs.push(...validateAt(prop, v[k], `${p}.${k}`));
+    }
+    return errs;
+  },
+  io_reply: (_n, v, p) => {
+    if (!isPlain(v)) return [`${p}: expected io_reply object`];
+    if (Object.hasOwn(v, "__proto__")) return [`${p}.__proto__: forbidden key`];
+    const errs: string[] = typeof v["ok"] === "boolean" ? [] : [`${p}.ok: expected boolean`];
+    if (v["error_code"] !== undefined && typeof v["error_code"] !== "string") errs.push(`${p}.error_code: expected string`);
+    if (v["io_id"] !== undefined && typeof v["io_id"] !== "string") errs.push(`${p}.io_id: expected string`);
+    if (v["http_status"] !== undefined && (typeof v["http_status"] !== "number" || !Number.isFinite(v["http_status"]))) {
+      errs.push(`${p}.http_status: expected number`);
+    }
+    for (const k of Object.keys(v)) if (!IO_REPLY_KEYS.has(k)) errs.push(`${p}.${k}: unexpected io_reply field`);
+    return errs;
+  },
+};
+
+const validateAt = (node: SchemaNode, value: unknown, path: string): readonly string[] =>
+  (VALIDATORS[node.kind] as (n: SchemaNode, v: unknown, p: string) => readonly string[])(node, value, path);
+
+export const validateSchemaNodeCore = (node: SchemaNode, value: unknown): readonly string[] => validateAt(node, value, "$");
```

```diff
--- a/packages/engine/src/privacy.core.ts
+++ b/packages/engine/src/privacy.core.ts
@@ -1,21 +1,52 @@
-import { type JcsValue, type SchemaNode, UnimplementedError } from "@capcli/protocol";
+import { DIAGNOSTIC_CODE_SECRET_LEAK, type JcsValue, type SchemaNode, createCapcliError } from "@capcli/protocol";
+import { hmacSha256Hex } from "@capcli/sdk";
 
-export function assertNoVaultLeakCore(_payloadText: string, _vaultLiterals: readonly string[]): void {
-  throw new UnimplementedError("privacy.assertNoVaultLeak");
+const MIN_SECRET_SCAN_LEN = 8;
+
+const secretForms = (sec: string): readonly string[] => {
+  const escaped = JSON.stringify(sec).slice(1, -1);
+  const b64 = Buffer.from(sec, "utf8").toString("base64").replace(/=+$/, "");
+  return [sec, escaped, b64];
+};
+
+export function assertNoVaultLeakCore(payloadText: string, vaultLiterals: readonly string[]): void {
+  for (const sec of vaultLiterals) {
+    if (sec.length < MIN_SECRET_SCAN_LEN) continue;
+    if (secretForms(sec).some((form) => form.length >= MIN_SECRET_SCAN_LEN && payloadText.includes(form))) {
+      throw createCapcliError(DIAGNOSTIC_CODE_SECRET_LEAK, "vault secret detected in payload", "cell");
+    }
+  }
 }
 
-export function redactSecretsCore(_value: JcsValue, _schema: SchemaNode | null): JcsValue {
-  throw new UnimplementedError("privacy.redactSecrets");
+export function redactSecretsCore(value: JcsValue, schema: SchemaNode | null): JcsValue {
+  if (schema === null || value === null) return value;
+  if (schema.meta.secret) return "[REDACTED]";
+  if (schema.kind === "optional" || schema.kind === "nullable") return redactSecretsCore(value, schema.inner);
+  if (schema.kind === "array" && Array.isArray(value)) return value.map((item) => redactSecretsCore(item, schema.items));
+  if (schema.kind === "object" && typeof value === "object" && !Array.isArray(value)) {
+    return Object.fromEntries(
+      Object.entries(value).map(([k, v]) => [k, redactSecretsCore(v, Object.hasOwn(schema.properties, k) ? (schema.properties[k] ?? null) : null)]),
+    );
+  }
+  return value;
 }
 
-export function synthesizePiiCore(_value: JcsValue, _schema: SchemaNode | null, _seed: string): JcsValue {
-  throw new UnimplementedError("privacy.synthesizePii");
-}
+const synthAt = (value: JcsValue, schema: SchemaNode | null, seed: string, path: string): JcsValue => {
+  if (schema === null || value === null) return value;
+  if (schema.meta.pii) {
+    const h = hmacSha256Hex(seed, `${path}\0${JSON.stringify(value)}`);
+    if (typeof value === "string") return `pii_${h.slice(0, 12)}`;
+    if (typeof value === "number") return Number.parseInt(h.slice(0, 8), 16) % 1_000_000;
+    if (typeof value === "boolean") return (Number.parseInt(h.slice(0, 2), 16) & 1) === 1;
+    return value;
+  }
+  if (schema.kind === "optional" || schema.kind === "nullable") return synthAt(value, schema.inner, seed, path);
+  if (schema.kind === "array" && Array.isArray(value)) return value.map((item, i) => synthAt(item, schema.items, seed, `${path}[${i}]`));
+  if (schema.kind === "object" && typeof value === "object" && !Array.isArray(value)) {
+    return Object.fromEntries(
+      Object.entries(value).map(([k, v]) => [k, synthAt(v, Object.hasOwn(schema.properties, k) ? (schema.properties[k] ?? null) : null, seed, `${path}.${k}`)]),
+    );
+  }
+  return value;
+};
 
-export function assertBlobUploadPolicyCore(_bytesLength: number, _mime: string, _allowedMime: readonly string[], _maxBytes: number): void {
-  throw new UnimplementedError("blobs.assertPolicy");
+export const synthesizePiiCore = (value: JcsValue, schema: SchemaNode | null, seed: string): JcsValue => synthAt(value, schema, seed, "$");
+
+export function assertBlobUploadPolicyCore(bytesLength: number, mime: string, allowedMime: readonly string[], maxBytes: number): void {
+  if (!Number.isInteger(bytesLength) || bytesLength < 0 || bytesLength > maxBytes) {
+    throw createCapcliError("E_EGRESS_OVERFLOW", `blob ${bytesLength} bytes exceeds ${maxBytes}`, "caller", bytesLength, maxBytes);
+  }
+  const norm = mime.split(";")[0]?.trim().toLowerCase() ?? "";
+  if (!allowedMime.some((m) => m.toLowerCase() === norm)) throw createCapcliError("E_CONTRACT_VIOLATION", `disallowed blob mime ${mime}`, "caller");
 }
 
-export function assertBlobScopeAccessCore(_blobScopes: readonly string[], _requestedScope: string, _strictIsolation: boolean): void {
-  throw new UnimplementedError("blobs.assertScopeAccess");
+export function assertBlobScopeAccessCore(blobScopes: readonly string[], requestedScope: string, strictIsolation: boolean): void {
+  if (!strictIsolation || requestedScope === "*") return;
+  if (!blobScopes.includes(requestedScope)) throw createCapcliError("E_SCOPE_DENIED", `blob denied for scope ${requestedScope}`, "caller");
 }
```

```diff
--- a/packages/engine/src/permit.core.ts
+++ b/packages/engine/src/permit.core.ts
@@ -1,6 +1,7 @@
 import {
   type AuthenticatedPermit,
   FROZEN_LIMITS,
   type JcsObject,
+  type JcsValue,
   type PermitAuthContext,
   type PermitGrantInput,
   type PermitGrantResult,
   type Principal,
   type RegistryJson,
   type RuntimeEnv,
   type Taint,
-  UnimplementedError,
   createCapcliError,
+  extractPartitionBy,
 } from "@capcli/protocol";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
 import type { CellRow, PermitRow } from "./store.types";
@@ -30,12 +31,15 @@ export function assertAgentIntentCore(principal: Principal, env: RuntimeEnv, int
   }
 }
 
-export function narrowScopeKeyCore(_permitScope: string, _requestedScope?: string): string {
-  throw new UnimplementedError("permit.narrowScopeKey");
+export function narrowScopeKeyCore(permitScope: string, requestedScope?: string): string {
+  if (permitScope.length === 0) throw createCapcliError("E_SCOPE_DENIED", "empty permit scope", "caller");
+  if (requestedScope === undefined) return permitScope;
+  if (requestedScope.length === 0) throw createCapcliError("E_SCOPE_DENIED", "empty requested scope", "caller");
+  if (permitScope === "*" || requestedScope === permitScope) return requestedScope;
+  throw createCapcliError("E_SCOPE_DENIED", `scope ${requestedScope} escapes permit scope ${permitScope}`, "caller");
 }
 
-export function canSatisfyTaintCore(_signalTaint: Taint, _requireClean: boolean): boolean {
-  throw new UnimplementedError("permit.canSatisfyTaint");
-}
+export const canSatisfyTaintCore = (signalTaint: Taint, requireClean: boolean): boolean => !requireClean || signalTaint === "clean";
 
 export function validateWebhookScopeCore(resolvedScope: string): string {
@@ -45,8 +49,13 @@ export function validateWebhookScopeCore(resolvedScope: string): string {
   return resolvedScope;
 }
 
-export function assertActivePermitCore(_row: PermitRow | null, _ctx: PermitAuthContext, _nowMs: number): AuthenticatedPermit {
-  throw new UnimplementedError("permit.assertActive");
+export function assertActivePermitCore(row: PermitRow | null, ctx: PermitAuthContext, nowMs: number): AuthenticatedPermit {
+  if (!ctx.bearerToken) throw createCapcliError("E_PERMIT_INVALID", "missing permit token", "caller");
+  const active = assertPermitRowActiveCore(row, "permit", nowMs);
+  const parsedRights = parseJcs(active.rights_json);
+  if (!Array.isArray(parsedRights) || !parsedRights.every((r): r is string => typeof r === "string")) {
+    throw createCapcliError("E_SCHEMA_DRIFT", `corrupt rights_json on ${active.id}`, "engine");
+  }
+  return { id: active.id, root_id: active.root_id, principal: active.principal, taint: active.taint, scope_key: active.scope_key, rights: parsedRights, turn_budget: active.turn_budget };
 }
 
 export function assertPermitRowActiveCore(row: PermitRow | null, label: string, nowMs: number): PermitRow {
@@ -59,23 +68,54 @@ export function assertPermitRowActiveCore(row: PermitRow | null, label: string,
 }
 
 export function buildNewPermitRecordCore(
-  _input: PermitGrantInput,
-  _scopedKey: string,
-  _permitId: string,
-  _rawToken: string,
-  _tokenHash: string,
+  input: PermitGrantInput,
+  scopedKey: string,
+  permitId: string,
+  rawToken: string,
+  tokenHash: string,
 ): { readonly row: PermitRow; readonly result: PermitGrantResult } {
-  throw new UnimplementedError("permit.buildNewRecord");
+  if (!Number.isInteger(input.turn_budget) || input.turn_budget < 0) throw createCapcliError("E_CONTRACT_VIOLATION", "turn_budget must be non-negative int");
+  if (scopedKey.length === 0) throw createCapcliError("E_SCOPE_DENIED", "empty scope_key");
+  return {
+    row: {
+      id: permitId,
+      root_id: input.root_id,
+      token_hash: tokenHash,
+      principal: input.principal,
+      taint: input.taint,
+      scope_key: scopedKey,
+      rights_json: JSON.stringify([...input.rights]),
+      webhook_resource: input.webhook_resource ?? null,
+      turn_budget: input.turn_budget,
+      paused_until: null,
+      expires_at: input.expires_at ?? null,
+      revoked_at: null,
+    },
+    result: { permit_id: permitId, token: rawToken, root_id: input.root_id, principal: input.principal, taint: input.taint, scope_key: scopedKey, turn_budget: input.turn_budget },
+  };
 }
 
 export function findMatchingApprovalGateCore(
-  _cells: readonly CellRow[],
-  _gateId: string,
-  _registry: RegistryJson | null,
-  _note?: string,
+  cells: readonly CellRow[],
+  gateId: string,
+  registry: RegistryJson | null,
+  note?: string,
 ): {
   readonly target: string;
   readonly payload: JcsObject;
   readonly expectedEpoch: number;
   readonly scopeKey: string;
   readonly requireRight: string;
 } | null {
-  throw new UnimplementedError("permit.findApprovalGate");
+  if (registry === null) return null;
+  for (const cell of cells) {
+    if (cell.deleted_at !== null || cell.status !== "active") continue;
+    const state = parseJcs(cell.json_state);
+    if (!isJcsObject(state) || state["status"] !== "awaiting_approval") continue;
+    if (gateId !== `${cell.cell_type}:${cell.partition_key}` && gateId !== cell.partition_key && state["gate_id"] !== gateId) continue;
+    const entry = registry.cells[cell.cell_type];
+    if (entry === undefined) continue;
+    const msgHit = Object.entries(entry.messages).find(([name, spec]) =>
+      name === "approve" || (entry.transitions[name] ?? spec.transitions ?? []).some(([from, to]) => from === "awaiting_approval" && to === "approved"),
+    );
+    if (msgHit === undefined) continue;
+    const [msgName, msgSpec] = msgHit;
+    const partBy = extractPartitionBy(entry.concurrency);
+    const candidates: Record<string, JcsValue> = { gate_id: gateId, ...(partBy !== null ? { [partBy]: cell.partition_key } : {}), ...(note !== undefined ? { note } : {}) };
+    const payload = msgSpec.schema.kind === "object"
+      ? Object.fromEntries(Object.entries(candidates).filter(([k]) => Object.hasOwn(msgSpec.schema.properties, k)))
+      : candidates;
+    return {
+      target: `${cell.cell_type}:${cell.partition_key}.${msgName}`,
+      payload,
+      expectedEpoch: cell.state_epoch,
+      scopeKey: cell.scope_key,
+      requireRight: msgSpec.require_right ?? `emit:${cell.cell_type}.${msgName}`,
+    };
+  }
+  return null;
 }
```

```diff
--- a/packages/engine/src/fence.core.ts
+++ b/packages/engine/src/fence.core.ts
@@ -1,19 +1,19 @@
-import { type SignalPrecondition, UnimplementedError, type ViewFenceSpec } from "@capcli/protocol";
+import { type SignalPrecondition, type ViewFenceSpec, createCapcliError } from "@capcli/protocol";
 
 export function evaluateAdmissionFenceCore(
-  _precondition: SignalPrecondition | null,
-  _liveEpoch: number,
-  _targetKey: string,
-  _fenceCols: readonly string[],
+  precondition: SignalPrecondition | null,
+  liveEpoch: number,
+  targetKey: string,
+  fenceCols: readonly string[],
 ): void {
-  throw new UnimplementedError("fence.evaluateAdmission");
+  if (precondition?.expected_epoch !== undefined && precondition.expected_epoch !== liveEpoch) {
+    throw createCapcliError("E_STALE_FENCE", `epoch mismatch on ${targetKey} [${fenceCols.join(",")}]`, "caller", liveEpoch, precondition.expected_epoch);
+  }
 }
 
 export function evaluatePreTurnFenceCore(
-  _fence: ViewFenceSpec | null,
-  _actualSyncSha256: string,
-  _liveEpoch: number,
-  _expectedEpoch?: number,
+  fence: ViewFenceSpec | null,
+  actualSyncSha256: string,
+  liveEpoch: number,
+  expectedEpoch?: number,
 ): void {
-  throw new UnimplementedError("fence.evaluatePreTurn");
+  if (expectedEpoch !== undefined && expectedEpoch !== liveEpoch) {
+    throw createCapcliError("E_STALE_FENCE", `epoch drifted: expected ${expectedEpoch}, live ${liveEpoch}`, "caller", liveEpoch, expectedEpoch);
+  }
+  if (fence !== null && fence.expected_result_sha256 !== actualSyncSha256) {
+    throw createCapcliError("E_CAS_DRIFT", `view fence ${fence.view_id} drifted`, "caller");
+  }
 }
```

Ready for **Part 3/6** (`view.core`, `worker.core`, `dispatch.core`).


### Part 3/6 — Pure Cores (`view`, `worker`, `dispatch`)

```diff
--- a/packages/engine/src/view.core.ts
+++ b/packages/engine/src/view.core.ts
@@ -1,45 +1,66 @@
 import {
   type JcsObject,
   type RegistryViewEntry,
-  UnimplementedError,
   type ViewDefinition,
   type ViewEnvelope,
   type ViewPagination,
+  createCapcliError,
 } from "@capcli/protocol";
+import { canonicalizeJcs, sha256Hex } from "@capcli/sdk";
 
-export function buildViewDefinitionCore(_viewId: string, _sql: string, _entry: RegistryViewEntry): ViewDefinition {
-  throw new UnimplementedError("view.buildDefinition");
+export function buildViewDefinitionCore(viewId: string, sql: string, entry: RegistryViewEntry): ViewDefinition {
+  if (viewId.length === 0 || sql.length === 0 || entry.key_col.length === 0) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid view definition ${viewId}`, "engine");
+  }
+  return {
+    id: viewId,
+    sql,
+    keyCol: entry.key_col,
+    keyCell: entry.key_cell,
+    priorityCol: entry.priority_col,
+    optionalParams: entry.optional_params,
+    fenceCols: entry.fence_cols,
+    volatileCols: entry.columns.filter((c) => c.field_class === "volatile").map((c) => c.name),
+  };
 }
 
-export function bindViewScopeParamsCore(_sqlParams: JcsObject, _scopeKey: string, _optionalParams: readonly string[]): JcsObject {
-  throw new UnimplementedError("view.bindScopeParams");
+export function bindViewScopeParamsCore(sqlParams: JcsObject, scopeKey: string, optionalParams: readonly string[]): JcsObject {
+  if (Object.hasOwn(sqlParams, "__proto__")) throw createCapcliError("E_CONTRACT_VIOLATION", "forbidden __proto__ view param", "caller");
+  const out: Record<string, string | number | boolean | null> = {};
+  for (const opt of optionalParams) out[opt] = null;
+  for (const [k, v] of Object.entries(sqlParams)) {
+    if (v !== null && typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `view param ${k} must be primitive`, "caller");
+    }
+    out[k] = v;
+  }
+  out["scope_key"] = scopeKey;
+  return out;
 }
 
 export function buildViewPaginationCore(
-  _rows: readonly JcsObject[],
-  _limit: number,
-  _keyCol: string,
+  rows: readonly JcsObject[],
+  limit: number,
+  keyCol: string,
 ): { readonly items: readonly JcsObject[]; readonly pagination: ViewPagination } {
-  throw new UnimplementedError("view.buildPagination");
+  if (!Number.isInteger(limit) || limit <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", "view limit must be positive int", "caller");
+  const hasMore = rows.length > limit;
+  const items = hasMore ? rows.slice(0, limit) : rows;
+  const raw = hasMore ? items[items.length - 1]?.[keyCol] : undefined;
+  const nextCursor = typeof raw === "string" ? raw : typeof raw === "number" && Number.isFinite(raw) ? String(raw) : null;
+  return { items, pagination: { has_more: hasMore, next_cursor: nextCursor } };
 }
 
 export function computeViewResultHashCore(
-  _items: readonly JcsObject[],
-  _pagination: ViewPagination,
-  _volatileCols: readonly string[],
+  items: readonly JcsObject[],
+  pagination: ViewPagination,
+  volatileCols: readonly string[],
 ): string {
-  throw new UnimplementedError("view.computeResultHash");
+  const vol = new Set(volatileCols);
+  const scrubbed = items.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !vol.has(k))));
+  return sha256Hex(canonicalizeJcs({ items: scrubbed, pagination: { has_more: pagination.has_more, next_cursor: pagination.next_cursor } }));
 }
 
 export function assembleViewEnvelopeCore(
-  _def: ViewDefinition,
-  _items: readonly JcsObject[],
-  _pagination: ViewPagination,
-  _resultSha256: string,
-  _readEpoch: number,
-  _staleSnapshot: boolean,
+  def: ViewDefinition,
+  items: readonly JcsObject[],
+  pagination: ViewPagination,
+  resultSha256: string,
+  readEpoch: number,
+  staleSnapshot: boolean,
 ): ViewEnvelope {
-  throw new UnimplementedError("view.assembleEnvelope");
+  const view_sha256 = sha256Hex(canonicalizeJcs({ id: def.id, sql: def.sql, key_col: def.keyCol, result_sha256: resultSha256 }));
+  return { items, pagination, view_sha256, result_sha256: resultSha256, read_epoch: readEpoch, ...(staleSnapshot ? { stale_snapshot: true } : {}) };
 }
```

```diff
--- a/packages/engine/src/worker.core.ts
+++ b/packages/engine/src/worker.core.ts
@@ -1,4 +1,52 @@
-import { type JcsValue, type TurnOutputEnvelope, UnimplementedError, type UpcastOutputEnvelope, createCapcliError } from "@capcli/protocol";
+import { type Effect, type JcsObject, type JcsValue, type TurnOutputEnvelope, type UpcastOutputEnvelope, createCapcliError } from "@capcli/protocol";
+import { isJcsObject } from "@capcli/sdk";
+
+const failEffect = (msg: string): never => {
+  throw createCapcliError("E_CONTRACT_VIOLATION", msg, "cell");
+};
+const reqNonEmptyStr = (o: JcsObject, k: string): string => {
+  const v = o[k];
+  return typeof v === "string" && v.length > 0 ? v : failEffect(`effect missing ${k}`);
+};
+const optStr = (o: JcsObject, k: string): string | undefined => {
+  const v = o[k];
+  if (v === undefined) return undefined;
+  return typeof v === "string" ? v : failEffect(`effect ${k} must be string`);
+};
+const optNum = (o: JcsObject, k: string): number | undefined => {
+  const v = o[k];
+  if (v === undefined) return undefined;
+  return typeof v === "number" && Number.isFinite(v) ? v : failEffect(`effect ${k} must be finite number`);
+};
+
+const EFFECT_DECODERS: Readonly<Record<string, (e: JcsObject) => Effect>> = {
+  Mutate: (e) => {
+    if (e["mode"] === "delete") return { kind: "Mutate", mode: "delete" };
+    if (e["mode"] === "set" && Object.hasOwn(e, "next_state")) return { kind: "Mutate", mode: "set", next_state: e["next_state"] ?? null };
+    return failEffect("invalid Mutate effect");
+  },
+  Send: (e) => {
+    if (!Object.hasOwn(e, "payload")) return failEffect("Send missing payload");
+    const pre = e["precondition"];
+    if (pre !== undefined && !isJcsObject(pre)) return failEffect("Send precondition must be object");
+    return {
+      kind: "Send",
+      target: reqNonEmptyStr(e, "target"),
+      payload: e["payload"] ?? null,
+      deliver_at: optNum(e, "deliver_at"),
+      reply_to: optStr(e, "reply_to"),
+      cancel_key: optStr(e, "cancel_key"),
+      dedup_key: optStr(e, "dedup_key"),
+      precondition: pre !== undefined ? { expected_epoch: optNum(pre, "expected_epoch"), view_fence: isJcsObject(pre["view_fence"]) ? (pre["view_fence"] as unknown as NonNullable<Extract<Effect, { kind: "Send" }>["precondition"]>["view_fence"]) : undefined } : undefined,
+    };
+  },
+  Cancel: (e) => {
+    const mk = e["match_kind"];
+    if (mk !== "cancel_key" && mk !== "corr_id") return failEffect("invalid Cancel match_kind");
+    return { kind: "Cancel", match_kind: mk, match_value: reqNonEmptyStr(e, "match_value") };
+  },
+  Io: (e) => {
+    if (!Object.hasOwn(e, "request")) return failEffect("Io missing request");
+    return { kind: "Io", resource_id: reqNonEmptyStr(e, "resource_id"), op: reqNonEmptyStr(e, "op"), request: e["request"] ?? null, reply_to: reqNonEmptyStr(e, "reply_to") };
+  },
+  Fail: (e) => ({ kind: "Fail", terminal_reason: typeof e["terminal_reason"] === "string" ? e["terminal_reason"] : failEffect("invalid Fail reason") }),
+};
 
 export function validateWorkerEgressCore(bytesLength: number, ceilingBytes: number): void {
   if (bytesLength > ceilingBytes) {
@@ -12,10 +60,21 @@ export function validateWorkerEgressCore(bytesLength: number, ceilingBytes: numb
   }
 }
 
-export function decodeTurnOutputCore(_parsed: JcsValue): TurnOutputEnvelope {
-  throw new UnimplementedError("worker.decodeTurnOutput");
+export function decodeTurnOutputCore(parsed: JcsValue): TurnOutputEnvelope {
+  if (!isJcsObject(parsed) || !Array.isArray(parsed["effects"]) || !Array.isArray(parsed["logs"])) {
+    return failEffect("turn output must contain effects[] and logs[]");
+  }
+  if (!parsed["logs"].every((l): l is string => typeof l === "string")) return failEffect("turn logs must be string[]");
+  const effects = parsed["effects"].map((item) => {
+    if (!isJcsObject(item) || typeof item["kind"] !== "string") return failEffect("effect must be object with kind");
+    const decoder = EFFECT_DECODERS[item["kind"]];
+    return decoder !== undefined ? decoder(item) : failEffect(`unknown effect kind ${item["kind"]}`);
+  });
+  return { effects, logs: parsed["logs"] };
 }
 
-export function decodeUpcastOutputCore(_parsed: JcsValue): UpcastOutputEnvelope {
-  throw new UnimplementedError("worker.decodeUpcastOutput");
+export function decodeUpcastOutputCore(parsed: JcsValue): UpcastOutputEnvelope {
+  if (!isJcsObject(parsed) || !Object.hasOwn(parsed, "value") || parsed["value"] === undefined) {
+    return failEffect("upcast output must contain value");
+  }
+  return { value: parsed["value"] };
 }
```

```diff
--- a/packages/engine/src/dispatch.core.ts
+++ b/packages/engine/src/dispatch.core.ts
@@ -1,192 +1,341 @@
 import {
   type CellMode,
   type Culprit,
+  DEFAULT_SYSTEM_LIMITS,
+  DIAGNOSTIC_CODE_SECRET_LEAK,
   type DiagnosticCode,
   type Effect,
   type JcsValue,
   type RegistryJson,
   type RuntimeEnv,
   type SchemaNode,
+  type SignalPrecondition,
   type SimulateTurnInput,
   type SystemLimits,
   type TransitionPair,
   type TurnInputEnvelope,
   type TurnOutputEnvelope,
   type TurnViewData,
-  UnimplementedError,
+  type VaultRef,
   type ViewDefinition,
+  createCapcliError,
+  extractPartitionBy,
+  extractPartitionKeyFromPayload,
+  parseSignalTarget,
+  parseTargetPrefix,
 } from "@capcli/protocol";
+import { assertStrictJcs, canonicalizeJcs, deriveTurnUuid, isJcsObject, parseJcs } from "@capcli/sdk";
 import type { AdmissionContext, ClaimedTurnContext, RawAdmissionRows, RawTurnRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
+import { canSatisfyTaintCore, matchPermitRightCore, narrowScopeKeyCore } from "./permit.core";
+import { parseRegistryJsonCore } from "./store.core";
 import type { CellRow, JournalRow, SignalRow } from "./store.types";
+import { buildViewDefinitionCore } from "./view.core";
 
-export function computeLeaseExpiryCore(_nowMs: number, _leaseTtlMs: number): number {
-  throw new UnimplementedError("dispatch.computeLeaseExpiry");
+const NON_RETRYABLE_CODES: ReadonlySet<DiagnosticCode> = new Set([
+  "E_CONTRACT_VIOLATION",
+  "E_PERMISSION_DENIED",
+  "E_TAINT_REJECTED",
+  "E_SCOPE_DENIED",
+  DIAGNOSTIC_CODE_SECRET_LEAK,
+]);
+
+const parseRights = (rightsJson: string): readonly string[] => {
+  const parsed = parseJcs(rightsJson);
+  if (!Array.isArray(parsed) || !parsed.every((r): r is string => typeof r === "string")) {
+    throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit rights_json", "engine");
+  }
+  return parsed;
+};
+const cellModeOf = (concurrency: string | undefined): CellMode =>
+  concurrency === "stateless" ? "stateless" : concurrency === "singleton" ? "singleton" : "partitioned";
+const statusOfJson = (raw: string | null): string | null => {
+  if (raw === null) return null;
+  const parsed = parseJcs(raw);
+  return isJcsObject(parsed) && typeof parsed["status"] === "string" ? parsed["status"] : null;
+};
+const allVaultRefs = (registry: RegistryJson | null): readonly VaultRef[] =>
+  [...new Set(Object.values(registry?.resources ?? {}).flatMap((r) => r.vault_refs))];
+const resolveRegistry = (registry: RegistryJson | null, rawJson: string | null): RegistryJson | null =>
+  registry ?? (rawJson !== null ? parseRegistryJsonCore(rawJson) : null);
+const parsePrecondition = (raw: string | null): SignalPrecondition | null => {
+  if (raw === null) return null;
+  const p = parseJcs(raw);
+  if (!isJcsObject(p)) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt precondition_json", "engine");
+  return p as unknown as SignalPrecondition;
+};
+
+export function computeLeaseExpiryCore(nowMs: number, leaseTtlMs: number): number {
+  if (!Number.isFinite(nowMs) || !Number.isFinite(leaseTtlMs) || leaseTtlMs <= 0) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid lease expiry inputs", "engine");
+  }
+  return nowMs + leaseTtlMs;
 }
 
-export function assertCellTurnBudgetCore(_attempts: number, _maxAttempts: number): void {
-  throw new UnimplementedError("dispatch.assertTurnBudget");
+export function assertCellTurnBudgetCore(attempts: number, maxAttempts: number): void {
+  if (attempts > maxAttempts) throw createCapcliError("E_BUDGET_EXHAUSTED", `attempts ${attempts} > ${maxAttempts}`, "cell", attempts, maxAttempts);
 }
 
-export function deriveRequiredRightCore(_target: string): string {
-  throw new UnimplementedError("dispatch.deriveRequiredRight");
+export function deriveRequiredRightCore(target: string): string {
+  const p = parseSignalTarget(target);
+  if (p.kind === "io") return `io:${p.resourceId}.${p.op}`;
+  return p.kind === "topic" ? `emit:${target}` : `emit:${p.cellId}.${p.msgName}`;
 }
 
-export function assertAdmissionQueueSpaceCore(_queueFull: boolean): void {
-  throw new UnimplementedError("dispatch.assertAdmissionQueueSpace");
+export function assertAdmissionQueueSpaceCore(queueFull: boolean): void {
+  if (queueFull) throw createCapcliError("E_QUEUE_FULL", "signal queue full", "engine");
 }
 
-export function assertAdmissionTurnCeilingCore(_corrTurnCount: number, _turnBudgetCeiling: number | null): void {
-  throw new UnimplementedError("dispatch.assertAdmissionTurnCeiling");
+export function assertAdmissionTurnCeilingCore(corrTurnCount: number, turnBudgetCeiling: number | null): void {
+  if (turnBudgetCeiling !== null && corrTurnCount >= turnBudgetCeiling) {
+    throw createCapcliError("E_BUDGET_EXHAUSTED", `corr turn ceiling ${turnBudgetCeiling} reached`, "cell", corrTurnCount, turnBudgetCeiling);
+  }
 }
 
 export function buildAdmissionContextCore(
-  _instanceEnv: RuntimeEnv,
-  _target: string,
-  _payload: JcsValue,
-  _registry: RegistryJson | null,
-  _raw: RawAdmissionRows,
+  instanceEnv: RuntimeEnv,
+  target: string,
+  payload: JcsValue,
+  registry: RegistryJson | null,
+  raw: RawAdmissionRows,
 ): AdmissionContext {
-  throw new UnimplementedError("dispatch.buildAdmissionContext");
+  if (raw.permit === null) throw createCapcliError("E_PERMIT_INVALID", "missing permit", "caller");
+  if (raw.permit.revoked_at !== null) throw createCapcliError("E_PERMIT_REVOKED", "permit revoked", "caller");
+  if (raw.permit.turn_budget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "permit budget exhausted", "caller");
+  const reg = resolveRegistry(registry, raw.registryJson);
+  const parsed = parseSignalTarget(target);
+  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
+  const partCol = cell !== undefined ? extractPartitionBy(cell.concurrency) : null;
+  const partitionKey =
+    parsed.kind === "cell"
+      ? parsed.partitionKey ??
+        (cell?.concurrency === "singleton"
+          ? "_singleton"
+          : (cell !== undefined && isJcsObject(payload) ? extractPartitionKeyFromPayload(cell.concurrency, payload) : undefined) ?? "")
+      : "";
+  if (parsed.kind === "cell" && partCol !== null && partitionKey.length === 0) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `missing partition key ${partCol} for ${parsed.cellId}`, "caller");
+  }
+  const resolvedTarget =
+    parsed.kind === "cell" && parsed.partitionKey === undefined && partitionKey.length > 0 && partitionKey !== "_singleton"
+      ? `${parsed.cellId}:${partitionKey}.${parsed.msgName}`
+      : target;
+  return {
+    instanceEnv,
+    resolvedTarget,
+    cellType: parsed.cellId,
+    partitionKey,
+    liveEpoch: raw.liveEpoch,
+    fenceCols: parsed.kind === "cell" ? [...new Set(Object.values(reg?.views ?? {}).filter((v) => v.key_cell === parsed.cellId).flatMap((v) => v.fence_cols))] : [],
+    targetKey: partitionKey.length > 0 ? partitionKey : resolvedTarget,
+    permitScopeKey: raw.permit.scope_key,
+    permitRights: parseRights(raw.permit.rights_json),
+    rootId: raw.permit.root_id,
+    corrTurnCount: raw.corrTurnCount,
+    turnBudgetCeiling: null,
+    queueFull: raw.queueFull,
+    vaultRefs: allVaultRefs(reg),
+  };
 }
 
 export function buildClaimedTurnContextCore(
-  _signal: SignalRow,
-  _registry: RegistryJson | null,
-  _raw: RawTurnRows,
-  _limits: SystemLimits,
+  signal: SignalRow,
+  registry: RegistryJson | null,
+  raw: RawTurnRows,
+  limits: SystemLimits,
 ): ClaimedTurnContext {
-  throw new UnimplementedError("dispatch.buildClaimedTurnContext");
+  const reg = resolveRegistry(registry, raw.registryJson);
+  const parsed = parseSignalTarget(signal.target);
+  const cell = parsed.kind === "cell" ? reg?.cells[parsed.cellId] : undefined;
+  const msgSpec = cell?.messages[parsed.msgName];
+  const subSpec = parsed.kind === "topic" ? cell?.subscribes[signal.target] : undefined;
+  const mode = cellModeOf(cell?.concurrency);
+  const preStateJson = raw.cell !== null && raw.cell.deleted_at === null ? raw.cell.json_state : null;
+  const pre = parsePrecondition(signal.precondition_json);
+  const outboundSchemas: Record<string, SchemaNode> = {};
+  for (const [cid, entry] of Object.entries(reg?.cells ?? {})) {
+    for (const [m, spec] of Object.entries(entry.messages)) outboundSchemas[`${cid}.${m}`] = spec.schema;
+  }
+  const topicSubscribers: Record<string, string[]> = {};
+  const partitionedByCell: Record<string, string> = {};
+  for (const [cid, entry] of Object.entries(reg?.cells ?? {})) {
+    const pb = extractPartitionBy(entry.concurrency);
+    if (pb !== null) partitionedByCell[cid] = pb;
+    for (const topic of Object.keys(entry.subscribes)) {
+      (topicSubscribers[topic] ??= []).push(cid);
+    }
+  }
+  return {
+    cellMode: mode,
+    partitionKey: parsed.partitionKey ?? (mode === "singleton" ? "_singleton" : ""),
+    requiredRights: cell?.required_rights ?? [],
+    requireClean: msgSpec?.require_clean ?? subSpec?.require_clean ?? false,
+    inboundRequireRight: msgSpec?.require_right,
+    cellTaint: raw.cell?.taint ?? "clean",
+    cellLastTs: raw.cell?.last_ts ?? 0,
+    preStateJson,
+    stateSchema: cell?.state_schema ?? null,
+    inputSchema: msgSpec?.schema ?? subSpec?.schema ?? null,
+    outboundSchemas,
+    signalTaint: signal.taint,
+    signalScopeKey: signal.scope_key,
+    permitScopeKey: raw.permit?.scope_key ?? "",
+    permitRevoked: raw.permit === null || raw.permit.revoked_at !== null,
+    permitPausedUntil: raw.permit?.paused_until ?? null,
+    permitBudget: raw.permit?.turn_budget ?? 0,
+    permitExpiresAt: raw.permit?.expires_at ?? null,
+    rootRevoked: raw.rootPermit !== null && raw.rootPermit.revoked_at !== null,
+    rootBudget: raw.rootPermit !== null ? raw.rootPermit.turn_budget : (raw.permit?.turn_budget ?? 0),
+    corrTurnCount: raw.corrTurnCount,
+    turnBudgetCeiling: null,
+    maxAttempts: limits.max_attempts,
+    wireBytesCeiling: limits.max_call_egress_bytes,
+    fence: pre?.view_fence ?? null,
+    liveEpoch: raw.cell?.state_epoch ?? 0,
+    expectedEpoch: pre?.expected_epoch,
+    preStateStatus: statusOfJson(preStateJson),
+    allowedTransitions: cell?.transitions[parsed.msgName] ?? msgSpec?.transitions ?? subSpec?.transitions ?? [],
+    prefetchDefs: [],
+    topicSubscribers,
+    partitionedByCell,
+    vaultRefs: allVaultRefs(reg),
+  };
 }
 
-export function computeWorkerBatchSizeCore(_maxWorkers: number): number {
-  throw new UnimplementedError("dispatch.computeWorkerBatchSize");
-}
+export const computeWorkerBatchSizeCore = (maxWorkers: number): number => Math.max(1, Math.min(64, Math.trunc(maxWorkers)));
 
 export function buildTurnInputCore(
-  _signal: SignalRow,
-  _nowMs: number,
-  _ctx: ClaimedTurnContext,
-  _prefetchedViews: Readonly<Record<string, TurnViewData>>,
+  signal: SignalRow,
+  nowMs: number,
+  ctx: ClaimedTurnContext,
+  prefetchedViews: Readonly<Record<string, TurnViewData>>,
 ): TurnInputEnvelope {
-  throw new UnimplementedError("dispatch.buildTurnInput");
+  return {
+    state: ctx.preStateJson !== null ? parseJcs(ctx.preStateJson) : null,
+    message: parseSignalTarget(signal.target).msgName,
+    payload: parseJcs(signal.payload_ref),
+    prefetched_views: prefetchedViews,
+    ctx: {
+      ts: nowMs,
+      scope_key: signal.scope_key,
+      taint: ctx.signalTaint,
+      corr_id: signal.corr_id,
+      epoch: ctx.liveEpoch,
+      partition_key: ctx.partitionKey,
+      permit_id: signal.permit_id,
+      signal_id: signal.id,
+    },
+  };
 }
 
 export function validateDeclaredTransitionsCore(
-  _preStatus: string | null,
-  _nextStatus: string | null,
-  _allowed: readonly TransitionPair[],
+  preStatus: string | null,
+  nextStatus: string | null,
+  allowed: readonly TransitionPair[],
 ): void {
-  throw new UnimplementedError("dispatch.validateTransitions");
+  if (nextStatus === null || allowed.length === 0 || preStatus === nextStatus) return;
+  const ok = allowed.some(
+    ([from, to]) => to === nextStatus && (from === "*" || from === preStatus || (preStatus === null && (from === "init" || from === "none" || from === ""))),
+  );
+  if (!ok) throw createCapcliError("E_CONTRACT_VIOLATION", `illegal transition ${preStatus ?? "none"} -> ${nextStatus}`, "cell");
 }
 
-export function extractMutatedStatusCore(_effects: readonly Effect[]): string | null {
-  throw new UnimplementedError("dispatch.extractMutatedStatus");
+export function extractMutatedStatusCore(effects: readonly Effect[]): string | null {
+  for (let i = effects.length - 1; i >= 0; i -= 1) {
+    const e = effects[i];
+    if (e?.kind === "Mutate" && e.mode === "set" && isJcsObject(e.next_state) && typeof e.next_state["status"] === "string") {
+      return e.next_state["status"];
+    }
+  }
+  return null;
 }
 
-export function assertSignalEffectsAllowedCore(_effects: readonly Effect[], _cellMode: CellMode, _requiredRights: readonly string[]): void {
-  throw new UnimplementedError("dispatch.assertEffectsAllowed");
+export function assertSignalEffectsAllowedCore(effects: readonly Effect[], cellMode: CellMode, requiredRights: readonly string[]): void {
+  let mutates = 0;
+  for (const e of effects) {
+    if (e.kind === "Mutate") {
+      if (cellMode === "stateless") throw createCapcliError("E_CONTRACT_VIOLATION", "stateless cell cannot mutate state", "cell");
+      mutates += 1;
+      if (mutates > 1) throw createCapcliError("E_CONTRACT_VIOLATION", "at most one Mutate effect per turn", "cell");
+    } else if (e.kind === "Send") {
+      const req = deriveRequiredRightCore(e.target);
+      if (requiredRights.length > 0 && !matchPermitRightCore(requiredRights, req)) {
+        throw createCapcliError("E_PERMISSION_DENIED", `cell missing right ${req}`, "cell");
+      }
+    } else if (e.kind === "Io") {
+      const req = `io:${e.resource_id}.${e.op}`;
+      if (requiredRights.length > 0 && !matchPermitRightCore(requiredRights, req)) {
+        throw createCapcliError("E_PERMISSION_DENIED", `cell missing right ${req}`, "cell");
+      }
+    }
+  }
 }
 
-export function assertPreTurnPermitCore(_ctx: ClaimedTurnContext, _signal: SignalRow, _nowMs: number): void {
-  throw new UnimplementedError("dispatch.assertPreTurnPermit");
+export function assertPreTurnPermitCore(ctx: ClaimedTurnContext, signal: SignalRow, nowMs: number): void {
+  if (ctx.permitRevoked || ctx.rootRevoked) throw createCapcliError("E_PERMIT_REVOKED", "permit revoked", "caller");
+  if (ctx.permitExpiresAt !== null && ctx.permitExpiresAt <= nowMs) throw createCapcliError("E_PERMIT_INVALID", "permit expired", "caller");
+  if (ctx.permitPausedUntil !== null && ctx.permitPausedUntil > nowMs) throw createCapcliError("E_THRASH_COOLDOWN", "permit paused", "caller");
+  if (ctx.permitBudget <= 0 || ctx.rootBudget <= 0) throw createCapcliError("E_BUDGET_EXHAUSTED", "permit budget exhausted", "caller");
+  narrowScopeKeyCore(ctx.permitScopeKey, signal.scope_key);
+  if (!canSatisfyTaintCore(ctx.signalTaint, ctx.requireClean)) {
+    throw createCapcliError("E_TAINT_REJECTED", `untrusted signal rejected by ${signal.target}`, "caller");
+  }
 }
 
 export function extractEffectOutputChecksCore(
-  _effects: readonly Effect[],
-  _stateSchema: SchemaNode | null,
-  _outboundSchemas: Readonly<Record<string, SchemaNode>>,
+  effects: readonly Effect[],
+  stateSchema: SchemaNode | null,
+  outboundSchemas: Readonly<Record<string, SchemaNode>>,
 ): readonly { readonly schema: SchemaNode; readonly value: JcsValue; readonly label: string }[] {
-  throw new UnimplementedError("dispatch.extractEffectOutputChecks");
+  return effects.flatMap((e) => {
+    if (e.kind === "Mutate" && e.mode === "set" && stateSchema !== null) return [{ schema: stateSchema, value: e.next_state, label: "mutate.state" }];
+    if (e.kind === "Send") {
+      const p = parseSignalTarget(e.target);
+      const schema = outboundSchemas[e.target] ?? outboundSchemas[`${p.cellId}.${p.msgName}`];
+      if (schema !== undefined) return [{ schema, value: e.payload, label: `send.${e.target}` }];
+    }
+    return [];
+  });
 }
 
 export function planTurnCommitCore(
-  _signal: SignalRow,
-  _ctx: ClaimedTurnContext,
-  _output: TurnOutputEnvelope,
-  _redactedInputJson: string,
-  _redactedPrefetchedJson: string | null,
-  _redactedPreStateJson: string | null,
-  _derivedIds: readonly string[],
-  _nowMs: number,
-  _durationMs: number,
-  _dedupTtlMs: number,
+  signal: SignalRow,
+  ctx: ClaimedTurnContext,
+  output: TurnOutputEnvelope,
+  redactedInputJson: string,
+  redactedPrefetchedJson: string | null,
+  redactedPreStateJson: string | null,
+  derivedIds: readonly string[],
+  nowMs: number,
+  durationMs: number,
+  dedupTtlMs: number,
 ): TurnCommitPlan {
-  throw new UnimplementedError("dispatch.planTurnCommit");
+  const parsed = parseSignalTarget(signal.target);
+  const turn_id = deriveTurnUuid(signal.permit_id, signal.id, signal.attempts);
+  const failEffect = output.effects.find((e) => e.kind === "Fail");
+  const baseJournal = {
+    turn_id,
+    signal_id: signal.id,
+    corr_id: signal.corr_id,
+    target: signal.target,
+    cell_type: parsed.cellId,
+    partition_key: ctx.partitionKey,
+    scope_key: signal.scope_key,
+    permit_id: signal.permit_id,
+    audit_meta_json: signal.audit_meta_json ?? null,
+    input_json: redactedInputJson,
+    pre_state_json: redactedPreStateJson,
+    prefetched_json: redactedPrefetchedJson,
+    ctx_ts: nowMs,
+    duration_ms: durationMs,
+    attempts: signal.attempts,
+    budget_spent: 1,
+    effects_json: canonicalizeJcs(assertStrictJcs(output.effects)),
+    logs_json: JSON.stringify(output.logs),
+    ingest_ts: nowMs,
+  };
+  if (failEffect !== undefined) {
+    return {
+      signalId: signal.id,
+      terminalStatus: "dlq",
+      cellWrite: null,
+      cancelMatches: [],
+      childSignals: [],
+      ioOutboxItems: [],
+      journalRow: { ...baseJournal, outcome: "dlq", error_code: "E_CONTRACT_VIOLATION", state_diff_json: null },
+    };
+  }
+  const nextTaint = ctx.signalTaint === "untrusted" || ctx.cellTaint === "untrusted" ? "untrusted" : "clean";
+  const mutate = output.effects.find((e) => e.kind === "Mutate");
+  const cellWrite =
+    mutate !== undefined && parsed.kind === "cell"
+      ? {
+          cellType: parsed.cellId,
+          scopeKey: signal.scope_key,
+          partitionKey: ctx.partitionKey,
+          mode: mutate.mode,
+          nextJsonState: mutate.mode === "set" ? canonicalizeJcs(mutate.next_state) : null,
+          nextTaint,
+          nextEpoch: ctx.liveEpoch + 1,
+          schemaVer: signal.schema_ver,
+          lastTs: nowMs,
+        }
+      : null;
+  const cancelMatches = output.effects.flatMap((e) => (e.kind === "Cancel" ? [{ matchKind: e.match_kind, matchValue: e.match_value }] : []));
+  const childSignals = output.effects.flatMap((e, idx) => {
+    if (e.kind !== "Send") return [];
+    const targets = e.target.startsWith("topic.")
+      ? (ctx.topicSubscribers[e.target] ?? []).map((cid) => `${cid}.${e.target.slice(6)}`)
+      : [e.target];
+    return targets.map((t, sIdx) => ({
+      id: targets.length === 1 ? (derivedIds[idx] ?? deriveTurnUuid(signal.permit_id, signal.id, idx)) : deriveTurnUuid(signal.permit_id, signal.id, idx * 1000 + sIdx),
+      target: t,
+      payload_ref: canonicalizeJcs(e.payload),
+      permit_id: signal.permit_id,
+      root_id: signal.root_id,
+      scope_key: signal.scope_key,
+      corr_id: signal.corr_id,
+      causation_id: signal.id,
+      reply_to: e.reply_to ?? null,
+      cancel_key: e.cancel_key ?? null,
+      deliver_at: e.deliver_at ?? nowMs,
+      idempotency_key: e.dedup_key ?? deriveTurnUuid(signal.permit_id, signal.id, idx * 1000 + sIdx),
+      priority: signal.priority,
+      schema_ver: 1,
+      precondition_json: e.precondition !== undefined ? canonicalizeJcs(assertStrictJcs(e.precondition)) : null,
+      taint: nextTaint,
+      status: "queued" as const,
+      audit_meta_json: signal.audit_meta_json ?? null,
+    }));
+  });
+  const ioOutboxItems = output.effects.flatMap((e, idx) => {
+    if (e.kind !== "Io") return [];
+    return [{
+      id: derivedIds[idx] ?? deriveTurnUuid(signal.permit_id, signal.id, idx),
+      signal_id: signal.id,
+      resource_id: e.resource_id,
+      op: e.op,
+      scope_key: signal.scope_key,
+      req_json: canonicalizeJcs(e.request),
+      reply_to: e.reply_to,
+      idempotency_key: deriveTurnUuid(signal.permit_id, signal.id, idx),
+      deliver_at: nowMs,
+      attempts: 0,
+      status: "pending" as const,
+    }];
+  });
+  const state_diff_json =
+    cellWrite !== null
+      ? canonicalizeJcs({
+          before: redactedPreStateJson !== null ? parseJcs(redactedPreStateJson) : null,
+          after: cellWrite.nextJsonState !== null ? parseJcs(cellWrite.nextJsonState) : null,
+        })
+      : null;
+  return {
+    signalId: signal.id,
+    terminalStatus: "committed",
+    cellWrite,
+    cancelMatches,
+    childSignals,
+    ioOutboxItems,
+    journalRow: { ...baseJournal, outcome: "committed", error_code: null, state_diff_json },
+    dedupKeyWrite: parsed.kind === "cell"
+      ? { cellType: parsed.cellId, scopeKey: signal.scope_key, partitionKey: ctx.partitionKey, idempotencyKey: signal.idempotency_key, signalId: signal.id, expiresAt: nowMs + dedupTtlMs }
+      : undefined,
+  };
 }
 
 export function planTurnFaultCore(
-  _signal: SignalRow,
-  _errorCode: DiagnosticCode,
-  _culprit: Culprit,
-  _reason: string,
-  _nowMs: number,
-  _durationMs: number,
+  signal: SignalRow,
+  errorCode: DiagnosticCode,
+  culprit: Culprit,
+  reason: string,
+  nowMs: number,
+  durationMs: number,
 ): TurnFaultPlan {
-  throw new UnimplementedError("dispatch.planTurnFault");
+  const isLeak = errorCode === DIAGNOSTIC_CODE_SECRET_LEAK;
+  const isEngine = culprit === "engine";
+  const terminal = isLeak || isEngine || NON_RETRYABLE_CODES.has(errorCode) || signal.attempts >= DEFAULT_SYSTEM_LIMITS.max_attempts;
+  const parsed = parseTargetPrefix(signal.target);
+  const pk = parsed.partitionKey ?? "";
+  return {
+    signalId: signal.id,
+    nextSignalStatus: terminal ? "dlq" : "queued",
+    nextDeliverAt: terminal ? nowMs : nowMs + Math.min(60_000, 500 * 2 ** Math.max(0, signal.attempts - 1)),
+    quarantineCell: !isEngine && terminal && parsed.kind === "cell" && parsed.cellId.length > 0 && pk.length > 0
+      ? { cellType: parsed.cellId, scopeKey: signal.scope_key, partitionKey: pk }
+      : null,
+    revokePermitId: isLeak ? signal.permit_id : null,
+    pauseEngineDispatch: isEngine || isLeak,
+    journalRow: {
+      turn_id: deriveTurnUuid(signal.permit_id, signal.id, signal.attempts),
+      signal_id: signal.id,
+      corr_id: signal.corr_id,
+      target: signal.target,
+      cell_type: parsed.cellId,
+      partition_key: pk,
+      scope_key: signal.scope_key,
+      permit_id: signal.permit_id,
+      audit_meta_json: signal.audit_meta_json ?? null,
+      input_json: signal.payload_ref,
+      pre_state_json: null,
+      prefetched_json: null,
+      ctx_ts: nowMs,
+      outcome: isEngine ? "engine_fault" : terminal ? "dlq" : "cell_fault",
+      duration_ms: durationMs,
+      attempts: signal.attempts,
+      budget_spent: isEngine ? 0 : 1,
+      error_code: errorCode,
+      state_diff_json: null,
+      effects_json: "[]",
+      logs_json: JSON.stringify([reason]),
+      ingest_ts: nowMs,
+    },
+  };
 }
 
 export function buildDeniedJournalCore(
-  _target: string,
-  _scopeKey: string,
-  _permitId: string,
-  _corrId: string,
-  _signalId: string,
-  _errorCode: DiagnosticCode,
-  _inputJson: string,
-  _auditMetaJson: string | null,
-  _nowMs: number,
+  target: string,
+  scopeKey: string,
+  permitId: string,
+  corrId: string,
+  signalId: string,
+  errorCode: DiagnosticCode,
+  inputJson: string,
+  auditMetaJson: string | null,
+  nowMs: number,
 ): Omit<JournalRow, "seq"> {
-  throw new UnimplementedError("dispatch.buildDeniedJournal");
+  const parsed = parseTargetPrefix(target);
+  return {
+    turn_id: deriveTurnUuid(permitId, signalId, 0),
+    signal_id: signalId,
+    corr_id: corrId,
+    target,
+    cell_type: parsed.cellId,
+    partition_key: parsed.partitionKey ?? "",
+    scope_key: scopeKey,
+    permit_id: permitId,
+    audit_meta_json: auditMetaJson,
+    input_json: inputJson,
+    pre_state_json: null,
+    prefetched_json: null,
+    ctx_ts: nowMs,
+    outcome: "denied",
+    duration_ms: 0,
+    attempts: 0,
+    budget_spent: 0,
+    error_code: errorCode,
+    state_diff_json: null,
+    effects_json: "[]",
+    logs_json: "[]",
+    ingest_ts: nowMs,
+  };
 }
 
-export function buildFenceViewDefCore(_viewId: string, _sql: string, _registry: RegistryJson | null): ViewDefinition {
-  throw new UnimplementedError("dispatch.buildFenceViewDef");
+export function buildFenceViewDefCore(viewId: string, sql: string, registry: RegistryJson | null): ViewDefinition {
+  const entry = registry?.views[viewId];
+  if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown fence view ${viewId}`, "caller");
+  return buildViewDefinitionCore(viewId, sql, entry);
 }
 
 export function resolveDryRunMessageMetaCore(
-  _registry: RegistryJson | null,
-  _target: string,
+  registry: RegistryJson | null,
+  target: string,
 ): { readonly schema: SchemaNode; readonly cellSchemaVer: number; readonly msgName: string } {
-  throw new UnimplementedError("dispatch.resolveDryRunMessageMeta");
+  const p = parseSignalTarget(target);
+  const cell = p.kind === "cell" ? registry?.cells[p.cellId] : undefined;
+  const msg = cell?.messages[p.msgName];
+  if (cell === undefined || msg === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown dry-run target ${target}`, "caller");
+  return { schema: msg.schema, cellSchemaVer: cell.schema_ver, msgName: p.msgName };
 }
 
-export function buildSyntheticDryRunSignalCore(_input: SimulateTurnInput, _cellSchemaVer: number, _nowMs: number): SignalRow {
-  throw new UnimplementedError("dispatch.buildSyntheticDryRunSignal");
+export function buildSyntheticDryRunSignalCore(input: SimulateTurnInput, cellSchemaVer: number, nowMs: number): SignalRow {
+  const pre = input.expectedEpoch !== undefined || input.viewFence !== undefined
+    ? canonicalizeJcs(assertStrictJcs({
+        ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}),
+        ...(input.viewFence !== undefined ? { view_fence: input.viewFence } : {}),
+      }))
+    : null;
+  return {
+    id: "dry_run",
+    target: input.target,
+    payload_ref: canonicalizeJcs(input.payload),
+    permit_id: input.permitId,
+    root_id: input.permitId,
+    scope_key: input.scopeKey,
+    corr_id: "dry_run",
+    causation_id: null,
+    reply_to: null,
+    cancel_key: null,
+    deliver_at: nowMs,
+    idempotency_key: "dry_run",
+    priority: "WORK",
+    schema_ver: cellSchemaVer,
+    precondition_json: pre,
+    taint: input.taint,
+    attempts: 1,
+    leased_until: null,
+    status: "leased",
+    audit_meta_json: null,
+  };
 }
 
 export function buildDryRunTurnContextCore(
-  _signal: SignalRow,
-  _registry: RegistryJson | null,
-  _raw: RawTurnRows,
-  _preStateOverride: JcsValue | null | undefined,
-  _limits: SystemLimits,
+  signal: SignalRow,
+  registry: RegistryJson | null,
+  raw: RawTurnRows,
+  preStateOverride: JcsValue | null | undefined,
+  limits: SystemLimits,
 ): ClaimedTurnContext {
-  throw new UnimplementedError("dispatch.buildDryRunTurnContext");
+  const base = buildClaimedTurnContextCore(signal, registry, raw, limits);
+  if (preStateOverride === undefined) return base;
+  const preStateJson = preStateOverride === null ? null : canonicalizeJcs(preStateOverride);
+  return { ...base, preStateJson, preStateStatus: statusOfJson(preStateJson) };
 }
 
 export function evaluateDryRunWouldDenyCore(
-  _input: SimulateTurnInput,
-  _adm: AdmissionContext,
-  _turnCtx: ClaimedTurnContext,
-  _rawCell: CellRow | null,
-  _fenceMatch: boolean,
-  _nowMs: number,
+  input: SimulateTurnInput,
+  adm: AdmissionContext,
+  turnCtx: ClaimedTurnContext,
+  rawCell: CellRow | null,
+  fenceMatch: boolean,
+  nowMs: number,
 ): readonly DiagnosticCode[] {
-  throw new UnimplementedError("dispatch.evaluateDryRunWouldDeny");
+  const out: DiagnosticCode[] = [];
+  if (turnCtx.permitRevoked || turnCtx.rootRevoked) out.push("E_PERMIT_REVOKED");
+  if (turnCtx.permitExpiresAt !== null && turnCtx.permitExpiresAt <= nowMs) out.push("E_PERMIT_INVALID");
+  if (turnCtx.permitPausedUntil !== null && turnCtx.permitPausedUntil > nowMs) out.push("E_THRASH_COOLDOWN");
+  if (turnCtx.permitBudget <= 0 || turnCtx.rootBudget <= 0) out.push("E_BUDGET_EXHAUSTED");
+  if (adm.permitScopeKey !== "*" && adm.permitScopeKey !== input.scopeKey) out.push("E_SCOPE_DENIED");
+  if (!canSatisfyTaintCore(input.taint, turnCtx.requireClean)) out.push("E_TAINT_REJECTED");
+  if (!matchPermitRightCore(adm.permitRights, deriveRequiredRightCore(adm.resolvedTarget))) out.push("E_PERMISSION_DENIED");
+  if (rawCell?.status === "quarantined") out.push("E_CONTRACT_VIOLATION");
+  if (input.expectedEpoch !== undefined && input.expectedEpoch !== turnCtx.liveEpoch) out.push("E_STALE_FENCE");
+  if (!fenceMatch) out.push("E_CAS_DRIFT");
+  return [...new Set(out)];
 }
```

Note: `buildClaimedTurnContextCore` leaves `prefetchDefs: []` because `RegistryViewEntry` carries no SQL text; adding SQL to `RegistryViewEntry` or passing a view-SQL map is outside `packages/engine`. Ready for **Part 4/6** (`io.core`, `webhook.core`, `mirror.core`).

### Part 4/6 — Pure Cores (`io`, `webhook`, `mirror`)

```diff
--- a/packages/engine/src/io.core.ts
+++ b/packages/engine/src/io.core.ts
@@ -1,69 +1,148 @@
 import {
   type DiagnosticCode,
   type EndpointBinding,
   type HttpAuthSpec,
   type IoDeliveryMode,
   type IoExecutionResult,
   type IoReply,
   type JcsObject,
   type JcsValue,
   type ResourceSpec,
   type SimMode,
-  UnimplementedError,
+  createCapcliError,
 } from "@capcli/protocol";
+import { hmacSha256Hex, isJcsObject, parseJcs } from "@capcli/sdk";
 import type { IoOutboxQuotaRecord } from "./driver.types";
 
+const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal"];
+const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
+const CRLF_RE = /[\r\n\0]/;
+
+const hostMatchesAllowlist = (host: string, allow: readonly string[]): boolean =>
+  allow.some((entry) => {
+    const norm = entry.toLowerCase();
+    return norm.startsWith("*.") ? host.endsWith(norm.slice(1)) && host.length > norm.length - 1 : host === norm;
+  });
+
+const parseIpv4Octets = (ip: string): readonly number[] | null => {
+  const m = IPV4_RE.exec(ip);
+  if (m === null) return null;
+  const octs = m.slice(1, 5).map(Number);
+  return octs.length === 4 && octs.every((n) => n >= 0 && n <= 255) ? octs : null;
+};
+
+const isBlockedIpv4 = (octs: readonly number[]): boolean => {
+  const [a = 0, b = 0] = octs;
+  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
+    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
+};
+
+export function assertSafeIpLiteralCore(rawIp: string): void {
+  const ip = rawIp.replace(/^\[|\]$/g, "").toLowerCase();
+  const v4 = parseIpv4Octets(ip);
+  if (v4 !== null) {
+    if (isBlockedIpv4(v4)) throw createCapcliError("E_IO_SSRF", `blocked egress ip ${rawIp}`, "caller");
+    return;
+  }
+  if (ip.includes(":")) {
+    if (ip === "::" || ip === "::1" || ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb") || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("ff")) {
+      throw createCapcliError("E_IO_SSRF", `blocked egress ipv6 ${rawIp}`, "caller");
+    }
+    if (ip.startsWith("::ffff:")) {
+      const tail = ip.slice(7);
+      const mapped = parseIpv4Octets(tail);
+      if (mapped !== null) {
+        if (isBlockedIpv4(mapped)) throw createCapcliError("E_IO_SSRF", `blocked mapped egress ip ${rawIp}`, "caller");
+        return;
+      }
+      const parts = tail.split(":");
+      if (parts.length === 2) {
+        const hi = Number.parseInt(parts[0] ?? "0", 16);
+        const lo = Number.parseInt(parts[1] ?? "0", 16);
+        if (isBlockedIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff])) {
+          throw createCapcliError("E_IO_SSRF", `blocked mapped egress ipv6 ${rawIp}`, "caller");
+        }
+      }
+    }
+  }
+}
+
+const parseRetryAfterMs = (header: string | null, nowMs: number): number => {
+  if (header === null || header.trim().length === 0) return 5_000;
+  const secs = Number(header);
+  const raw = Number.isFinite(secs) ? secs * 1_000 : Date.parse(header) - nowMs;
+  return Number.isFinite(raw) ? Math.max(1_000, Math.min(300_000, Math.round(raw))) : 5_000;
+};
+
 export function resolveIoTargetUrlCore(
-  _baseUrl: string,
-  _pathTemplate: string,
-  _params: JcsObject,
-  _egressHosts: readonly string[],
+  baseUrl: string,
+  pathTemplate: string,
+  params: JcsObject,
+  egressHosts: readonly string[],
 ): string {
-  throw new UnimplementedError("io.resolveTargetUrl");
+  const base = new URL(baseUrl);
+  if (base.protocol !== "https:" && base.protocol !== "http:") throw createCapcliError("E_IO_SSRF", `disallowed protocol ${base.protocol}`, "caller");
+  if (!hostMatchesAllowlist(base.hostname.toLowerCase(), egressHosts)) {
+    throw createCapcliError("E_IO_SSRF", `host ${base.hostname} not in egressHosts`, "caller");
+  }
+  if (pathTemplate.startsWith("//") || pathTemplate.includes("://")) throw createCapcliError("E_IO_SSRF", "unsafe path template", "caller");
+  const interpolated = pathTemplate.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key: string) => {
+    const val = params[key];
+    if (val === undefined || val === null) throw createCapcliError("E_CONTRACT_VIOLATION", `missing path param ${key}`, "caller");
+    const s = String(val);
+    if (s.includes("/") || s === "." || s === ".." || CRLF_RE.test(s)) throw createCapcliError("E_IO_SSRF", `unsafe path param ${key}`, "caller");
+    return encodeURIComponent(s);
+  });
+  const resolved = new URL(`${base.pathname.replace(/\/+$/, "")}/${interpolated.replace(/^\/+/, "")}`, base.origin);
+  if (resolved.origin !== base.origin) throw createCapcliError("E_IO_SSRF", "resolved URL escaped base origin", "caller");
+  return resolved.toString();
 }
 
-export function assertSafeEgressHostCore(_urlStr: string): void {
-  throw new UnimplementedError("io.assertSafeHost");
+export function assertSafeEgressHostCore(urlStr: string): void {
+  const u = new URL(urlStr);
+  if (u.protocol !== "https:" && u.protocol !== "http:") throw createCapcliError("E_IO_SSRF", `disallowed protocol ${u.protocol}`, "caller");
+  if (u.username.length > 0 || u.password.length > 0) throw createCapcliError("E_IO_SSRF", "userinfo disallowed in egress URL", "caller");
+  const host = u.hostname.toLowerCase();
+  if (host.length === 0 || host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s)) || /^(?:0x[0-9a-f]+|\d+)$/.test(host)) {
+    throw createCapcliError("E_IO_SSRF", `blocked egress host ${host}`, "caller");
+  }
+  assertSafeIpLiteralCore(host);
 }
 
 export function normalizeIoReplyCore(
-  _ok: boolean,
-  _data?: JcsValue,
-  _errorCode?: DiagnosticCode,
-  _httpStatus?: number,
-  _ioId?: string,
+  ok: boolean,
+  data?: JcsValue,
+  errorCode?: DiagnosticCode,
+  httpStatus?: number,
+  ioId?: string,
 ): IoReply {
-  throw new UnimplementedError("io.normalizeReply");
+  return {
+    ok,
+    ...(data !== undefined ? { data } : {}),
+    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
+    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
+    ...(ioId !== undefined ? { io_id: ioId } : {}),
+  };
 }
 
-export function parseIoReqParamsCore(_reqJson: string): JcsObject {
-  throw new UnimplementedError("io.parseReqParams");
+export function parseIoReqParamsCore(reqJson: string): JcsObject {
+  const parsed = parseJcs(reqJson);
+  if (!isJcsObject(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", "io req_json must be object", "caller");
+  return parsed;
 }
 
 export function buildIoRequestHeadersCore(
-  _auth: HttpAuthSpec,
-  _secrets: Readonly<Record<string, string>>,
-  _idempotencyHeader: string | undefined,
-  _idempotencyKey: string,
+  auth: HttpAuthSpec,
+  secrets: Readonly<Record<string, string>>,
+  idempotencyHeader: string | undefined,
+  idempotencyKey: string,
 ): Readonly<Record<string, string>> {
-  throw new UnimplementedError("io.buildRequestHeaders");
+  const secret = secrets[auth.vaultRef];
+  if (secret === undefined || secret.length === 0) throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${auth.vaultRef}`, "caller");
+  if (CRLF_RE.test(secret) || CRLF_RE.test(idempotencyKey) || (idempotencyHeader !== undefined && CRLF_RE.test(idempotencyHeader))) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", "CRLF forbidden in request headers", "caller");
+  }
+  const authHdr: Readonly<Record<HttpAuthSpec["type"], Readonly<Record<string, string>>>> = {
+    bearer: { authorization: `Bearer ${secret}` },
+    basic: { authorization: `Basic ${Buffer.from(secret, "utf8").toString("base64")}` },
+    hmac: { "x-signature": hmacSha256Hex(secret, idempotencyKey) },
+  };
+  return {
+    "content-type": "application/json",
+    ...authHdr[auth.type],
+    ...(idempotencyHeader !== undefined ? { [idempotencyHeader.toLowerCase()]: idempotencyKey } : {}),
+  };
 }
 
 export function classifyIoResponseCore(
-  _status: number,
-  _delivery: IoDeliveryMode,
-  _nowMs: number,
-  _retryAfterHeader: string | null,
+  status: number,
+  delivery: IoDeliveryMode,
+  nowMs: number,
+  retryAfterHeader: string | null,
 ): IoExecutionResult {
-  throw new UnimplementedError("io.classifyResponse");
+  if (status >= 200 && status < 300) return { status: "done", http_status: status };
+  if (status === 429) return { status: "retry", http_status: status, error_code: "E_IO_RATE_LIMIT", next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs) };
+  if (status >= 500) {
+    if (delivery === "at_most_once") return { status: "ambiguous", http_status: status, error_code: "E_IO_AMBIGUOUS" };
+    return { status: "retry", http_status: status, error_code: "E_IO_UPSTREAM", next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs) };
+  }
+  return { status: "failed", http_status: status, error_code: "E_IO_UPSTREAM" };
 }
 
-export function assertIoRateQuotaCore(_minCount: number, _monthCount: number, _callsPerMin: number, _callsPerMonth: number): void {
-  throw new UnimplementedError("io.assertRateQuota");
+export function assertIoRateQuotaCore(minCount: number, monthCount: number, callsPerMin: number, callsPerMonth: number): void {
+  if (minCount >= callsPerMin || monthCount >= callsPerMonth) {
+    throw createCapcliError("E_IO_RATE_LIMIT", "io rate quota exceeded", "caller", Math.max(minCount, monthCount), minCount >= callsPerMin ? callsPerMin : callsPerMonth);
+  }
 }
 
 export function resolveOutboxEndpointCore(
-  _record: IoOutboxQuotaRecord,
-  _resources: Readonly<Record<string, ResourceSpec>>,
-  _endpoints: Readonly<Record<string, EndpointBinding>>,
-  _simMode: SimMode,
+  record: IoOutboxQuotaRecord,
+  resources: Readonly<Record<string, ResourceSpec>>,
+  endpoints: Readonly<Record<string, EndpointBinding>>,
+  simMode: SimMode,
 ): { readonly spec: ResourceSpec; readonly binding: EndpointBinding } {
-  throw new UnimplementedError("io.resolveOutboxEndpoint");
+  const spec = resources[record.row.resource_id];
+  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${record.row.resource_id}`, "engine");
+  const binding = endpoints[spec.http.baseUrlRef];
+  if (binding !== undefined) return { spec, binding };
+  if (simMode === "mock" || simMode === "dry-run") return { spec, binding: { baseUrl: "https://mock.invalid", egressHosts: [] } };
+  throw createCapcliError("E_MISSING_SECRET", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
 }
 
 export function classifyIoTransportFaultCore(
-  _delivery: IoDeliveryMode,
-  _attempts: number,
-  _maxAttempts: number,
-  _nowMs: number,
-  _outboxId: string,
-  _errMessage: string,
+  delivery: IoDeliveryMode,
+  attempts: number,
+  maxAttempts: number,
+  nowMs: number,
+  outboxId: string,
+  _errMessage: string,
 ): IoExecutionResult {
-  throw new UnimplementedError("io.classifyTransportFault");
+  if (delivery === "at_most_once") {
+    return { status: "ambiguous", error_code: "E_IO_AMBIGUOUS", reply_payload: normalizeIoReplyCore(false, undefined, "E_IO_AMBIGUOUS", undefined, outboxId) };
+  }
+  if (attempts >= maxAttempts) {
+    return { status: "failed", error_code: "E_IO_UPSTREAM", reply_payload: normalizeIoReplyCore(false, undefined, "E_IO_UPSTREAM", undefined, outboxId) };
+  }
+  return {
+    status: "retry",
+    error_code: "E_IO_UPSTREAM",
+    next_deliver_at: nowMs + Math.min(60_000, 1_000 * 2 ** Math.max(0, attempts - 1)),
+    reply_payload: normalizeIoReplyCore(false, undefined, "E_IO_UPSTREAM", undefined, outboxId),
+  };
 }
```

```diff
--- a/packages/engine/src/webhook.core.ts
+++ b/packages/engine/src/webhook.core.ts
@@ -1,38 +1,115 @@
-import { type JcsObject, type PrometheusSnapshot, UnimplementedError, type WebhookScheme } from "@capcli/protocol";
+import { createHmac, timingSafeEqual, verify } from "node:crypto";
+import { type JcsObject, type JcsValue, type PrometheusSnapshot, type WebhookScheme, createCapcliError, parseSignalTarget } from "@capcli/protocol";
+import { hmacSha256Hex, isJcsObject, parseJcs } from "@capcli/sdk";
+
+const hdr = (headers: Readonly<Record<string, string>>, key: string): string => {
+  const low = key.toLowerCase();
+  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === low) return v;
+  return "";
+};
+const safeEq = (a: Buffer, b: Buffer): boolean => a.byteLength === b.byteLength && timingSafeEqual(a, b);
+const assertTs = (rawTs: string, toleranceSeconds: number, nowMs: number): void => {
+  const ts = Number(rawTs);
+  if (!Number.isFinite(ts) || Math.abs(nowMs / 1_000 - ts) > toleranceSeconds) {
+    throw createCapcliError("E_PERMIT_INVALID", "webhook timestamp outside tolerance", "caller");
+  }
+};
+const stripeParts = (sigHdr: string): { readonly ts: string; readonly v1s: readonly string[] } => {
+  let ts = "";
+  const v1s: string[] = [];
+  for (const part of sigHdr.split(",")) {
+    const idx = part.indexOf("=");
+    if (idx === -1) continue;
+    const k = part.slice(0, idx).trim();
+    const v = part.slice(idx + 1).trim();
+    if (k === "t") ts = v;
+    else if (k === "v1" && v.length > 0) v1s.push(v);
+  }
+  return { ts, v1s };
+};
+const getPath = (obj: JcsObject, pathExpr: string): JcsValue | undefined => {
+  let cur: JcsValue = obj;
+  for (const seg of pathExpr.replace(/^\$\./, "").split(".")) {
+    if (seg === "__proto__" || !isJcsObject(cur) || !Object.hasOwn(cur, seg)) return undefined;
+    cur = cur[seg] ?? null;
+  }
+  return cur;
+};
+const coerceKey = (val: JcsValue | undefined): string | undefined =>
+  typeof val === "string" && val.length > 0 ? val : typeof val === "number" && Number.isFinite(val) ? String(val) : undefined;
 
 export function buildWebhookSignaturePayloadCore(
-  _scheme: WebhookScheme,
-  _headers: Readonly<Record<string, string>>,
-  _rawBody: string,
+  scheme: WebhookScheme,
+  headers: Readonly<Record<string, string>>,
+  rawBody: string,
 ): string {
-  throw new UnimplementedError("webhook.buildSigPayload");
+  if (scheme === "hmac_sha256") return rawBody;
+  if (scheme === "stripe_v1") {
+    const { ts } = stripeParts(hdr(headers, "stripe-signature"));
+    if (ts.length === 0) throw createCapcliError("E_PERMIT_INVALID", "missing stripe timestamp", "caller");
+    return `${ts}.${rawBody}`;
+  }
+  if (scheme === "rfc_standard") {
+    const id = hdr(headers, "webhook-id");
+    const ts = hdr(headers, "webhook-timestamp");
+    if (id.length === 0 || ts.length === 0) throw createCapcliError("E_PERMIT_INVALID", "missing standard webhook headers", "caller");
+    return `${id}.${ts}.${rawBody}`;
+  }
+  const ts = hdr(headers, "x-signature-timestamp") || hdr(headers, "webhook-timestamp");
+  if (ts.length === 0) throw createCapcliError("E_PERMIT_INVALID", "missing ed25519 timestamp", "caller");
+  return `${ts}.${rawBody}`;
 }
 
 export function extractWebhookFieldsCore(
-  _rawBody: string,
-  _scopeKey?: string,
-  _scopeKeyFrom?: string,
-  _partitionKeyFrom?: string,
-  _payloadMap?: Readonly<Record<string, string>>,
+  rawBody: string,
+  scopeKey?: string,
+  scopeKeyFrom?: string,
+  partitionKeyFrom?: string,
+  payloadMap?: Readonly<Record<string, string>>,
 ): { readonly scopeKey: string; readonly partitionKey?: string | undefined; readonly payload: JcsObject } {
-  throw new UnimplementedError("webhook.extractFields");
+  const parsed = parseJcs(rawBody);
+  if (!isJcsObject(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", "webhook body must be JSON object", "caller");
+  const resolvedScope = scopeKey ?? (scopeKeyFrom !== undefined ? coerceKey(getPath(parsed, scopeKeyFrom)) : undefined) ?? "";
+  const partitionKey = partitionKeyFrom !== undefined ? coerceKey(getPath(parsed, partitionKeyFrom)) : undefined;
+  const payload: JcsObject = payloadMap !== undefined
+    ? Object.fromEntries(Object.entries(payloadMap).map(([outK, srcPath]) => [outK, getPath(parsed, srcPath) ?? null]))
+    : parsed;
+  return { scopeKey: resolvedScope, ...(partitionKey !== undefined ? { partitionKey } : {}), payload };
 }
 
-export function formatMetricsPrometheusCore(_metrics: PrometheusSnapshot): string {
-  throw new UnimplementedError("webhook.metrics");
-}
+export const formatMetricsPrometheusCore = (metrics: PrometheusSnapshot): string =>
+  [
+    `# TYPE capcli_quarantined_cells gauge\ncapcli_quarantined_cells ${metrics.quarantined_cells}`,
+    `# TYPE capcli_dlq_depth gauge\ncapcli_dlq_depth ${metrics.dlq_depth}`,
+    `# TYPE capcli_ambiguous_io gauge\ncapcli_ambiguous_io ${metrics.ambiguous_io}`,
+    `# TYPE capcli_wal_bytes gauge\ncapcli_wal_bytes ${metrics.wal_bytes}`,
+    `# TYPE capcli_free_disk_pct gauge\ncapcli_free_disk_pct ${metrics.free_disk_pct}`,
+    `# TYPE capcli_secret_leaks counter\ncapcli_secret_leaks ${metrics.secret_leaks}`,
+  ].join("\n") + "\n";
 
 export function assertWebhookSignatureCore(
-  _scheme: WebhookScheme,
-  _headers: Readonly<Record<string, string>>,
-  _signedPayload: string,
-  _secrets: readonly string[],
-  _toleranceSeconds: number,
-  _nowMs: number,
+  scheme: WebhookScheme,
+  headers: Readonly<Record<string, string>>,
+  signedPayload: string,
+  secrets: readonly string[],
+  toleranceSeconds: number,
+  nowMs: number,
 ): void {
-  throw new UnimplementedError("webhook.assertSignature");
+  if (secrets.length === 0) throw createCapcliError("E_PERMIT_INVALID", "missing webhook secret", "caller");
+  const ok = (() => {
+    if (scheme === "hmac_sha256") {
+      const given = (hdr(headers, "x-hub-signature-256") || hdr(headers, "x-signature") || hdr(headers, "webhook-signature")).replace(/^sha256=/i, "");
+      if (given.length === 0) return false;
+      const gBuf = Buffer.from(given, "utf8");
+      return secrets.some((s) => safeEq(Buffer.from(hmacSha256Hex(s, signedPayload), "utf8"), gBuf));
+    }
+    if (scheme === "stripe_v1") {
+      const { ts, v1s } = stripeParts(hdr(headers, "stripe-signature"));
+      assertTs(ts, toleranceSeconds, nowMs);
+      return secrets.some((s) => {
+        const exp = Buffer.from(hmacSha256Hex(s, signedPayload), "utf8");
+        return v1s.some((v) => safeEq(exp, Buffer.from(v, "utf8")));
+      });
+    }
+    if (scheme === "rfc_standard") {
+      assertTs(hdr(headers, "webhook-timestamp"), toleranceSeconds, nowMs);
+      const sigs = hdr(headers, "webhook-signature").split(/\s+/).filter((p) => p.startsWith("v1,")).map((p) => p.slice(3));
+      if (sigs.length === 0) return false;
+      return secrets.some((s) => {
+        const key = Buffer.from(s.replace(/^whsec_/, ""), "base64");
+        const exp = createHmac("sha256", key).update(signedPayload, "utf8").digest();
+        return sigs.some((sig) => safeEq(exp, Buffer.from(sig, "base64")));
+      });
+    }
+    assertTs(hdr(headers, "x-signature-timestamp") || hdr(headers, "webhook-timestamp"), toleranceSeconds, nowMs);
+    const rawSig = hdr(headers, "x-signature-ed25519") || hdr(headers, "webhook-signature");
+    if (rawSig.length === 0) return false;
+    const sigBuf = /^[0-9a-f]+$/i.test(rawSig) && rawSig.length === 128 ? Buffer.from(rawSig, "hex") : Buffer.from(rawSig, "base64");
+    const data = Buffer.from(signedPayload, "utf8");
+    return secrets.some((pub) => {
+      try { return verify(null, data, pub, sigBuf); } catch { return false; }
+    });
+  })();
+  if (!ok) throw createCapcliError("E_PERMIT_INVALID", "invalid webhook signature", "caller");
 }
 
-export function formatWebhookTargetCore(_baseTarget: string, _partitionKey?: string): string {
-  throw new UnimplementedError("webhook.formatTarget");
+export function formatWebhookTargetCore(baseTarget: string, partitionKey?: string): string {
+  if (partitionKey === undefined || partitionKey.length === 0) return baseTarget;
+  const p = parseSignalTarget(baseTarget);
+  return p.kind === "cell" && p.partitionKey === undefined ? `${p.cellId}:${partitionKey}.${p.msgName}` : baseTarget;
 }
```

```diff
--- a/packages/engine/src/mirror.core.ts
+++ b/packages/engine/src/mirror.core.ts
@@ -1,49 +1,111 @@
-import { type MirrorHead, UnimplementedError } from "@capcli/protocol";
+import { createHmac } from "node:crypto";
+import { type MirrorHead, assertSafeRelativePath, createCapcliError } from "@capcli/protocol";
+import { assertStrictJcs, canonicalizeJcs, isJcsObject, parseJcs, sha256Hex } from "@capcli/sdk";
 
-export function buildMirrorHeadKeyCore(_prefix: string): string {
-  throw new UnimplementedError("mirror.headKey");
-}
+export interface S3SigningCreds {
+  readonly accessKeyId: string;
+  readonly secretAccessKey: string;
+  readonly sessionToken?: string | undefined;
+  readonly region: string;
+  readonly amzDate: string;
+}
 
-export function buildMirrorBaseKeyCore(_prefix: string, _gen: number): string {
-  throw new UnimplementedError("mirror.baseKey");
-}
+const trimSlash = (prefix: string): string => prefix.replace(/\/+$/, "");
+const hmacBin = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data, "utf8").digest();
+const enc3986 = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
+const encS3Path = (pathname: string): string => pathname.split("/").map(enc3986).join("/");
+const reqNonNegInt = (o: Record<string, unknown>, k: string): number => {
+  const v = o[k];
+  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw createCapcliError("E_MIRROR_IO", `corrupt mirror head ${k}`, "engine");
+  return v;
+};
+const reqStr = (o: Record<string, unknown>, k: string): string => {
+  const v = o[k];
+  if (typeof v !== "string" || v.length === 0) throw createCapcliError("E_MIRROR_IO", `corrupt mirror head ${k}`, "engine");
+  return v;
+};
 
-export function buildMirrorWalChunkKeyCore(_prefix: string, _gen: number, _seq: number): string {
-  throw new UnimplementedError("mirror.walChunkKey");
-}
+export const buildMirrorHeadKeyCore = (prefix: string): string => `${trimSlash(prefix)}/head.json`;
 
-export function buildMirrorWalPrefixCore(_prefix: string, _gen: number): string {
-  throw new UnimplementedError("mirror.walPrefix");
-}
+export const buildMirrorBaseKeyCore = (prefix: string, gen: number): string =>
+  `${trimSlash(prefix)}/base/${String(gen).padStart(10, "0")}.sqlite.zst`;
 
-export function buildMirrorArchiveKeyCore(_prefix: string, _filename: string): string {
-  throw new UnimplementedError("mirror.archiveKey");
-}
+export const buildMirrorWalChunkKeyCore = (prefix: string, gen: number, seq: number): string =>
+  `${trimSlash(prefix)}/wal/${String(gen).padStart(10, "0")}/${String(seq).padStart(16, "0")}.wal.zst`;
+
+export const buildMirrorWalPrefixCore = (prefix: string, gen: number): string =>
+  `${trimSlash(prefix)}/wal/${String(gen).padStart(10, "0")}/`;
+
+export const buildMirrorArchiveKeyCore = (prefix: string, filename: string): string =>
+  `${trimSlash(prefix)}/archive/${assertSafeRelativePath(filename)}`;
 
 export function signS3RequestCore(
-  _method: string,
-  _urlStr: string,
-  _headers: Readonly<Record<string, string>>,
-  _payloadSha256: string,
+  method: string,
+  urlStr: string,
+  headers: Readonly<Record<string, string>>,
+  payloadSha256: string,
+  creds?: S3SigningCreds,
 ): Readonly<Record<string, string>> {
-  throw new UnimplementedError("mirror.signS3");
+  const u = new URL(urlStr);
+  const payloadHash = payloadSha256.length > 0 ? payloadSha256 : sha256Hex("");
+  const lowered: Record<string, string> = {};
+  for (const [k, v] of Object.entries(headers)) lowered[k.toLowerCase()] = v.trim();
+  lowered["host"] = u.host;
+  lowered["x-amz-content-sha256"] = payloadHash;
+  if (creds === undefined) return lowered;
+  lowered["x-amz-date"] = creds.amzDate;
+  if (creds.sessionToken !== undefined && creds.sessionToken.length > 0) lowered["x-amz-security-token"] = creds.sessionToken;
+  const keys = Object.keys(lowered).sort();
+  const canonicalHeaders = keys.map((k) => `${k}:${(lowered[k] ?? "").replace(/\s+/g, " ")}\n`).join("");
+  const signedHeaders = keys.join(";");
+  const canonicalQuery = [...u.searchParams.entries()]
+    .map(([k, v]) => [enc3986(k), enc3986(v)] as const)
+    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
+    .map(([k, v]) => `${k}=${v}`)
+    .join("&");
+  const canonicalRequest = [method.toUpperCase(), encS3Path(u.pathname || "/"), canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
+  const dateStamp = creds.amzDate.slice(0, 8);
+  const scope = `${dateStamp}/${creds.region}/s3/aws4_request`;
+  const stringToSign = ["AWS4-HMAC-SHA256", creds.amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
+  const kSigning = hmacBin(hmacBin(hmacBin(hmacBin(`AWS4${creds.secretAccessKey}`, dateStamp), creds.region), "s3"), "aws4_request");
+  const signature = hmacBin(kSigning, stringToSign).toString("hex");
+  return {
+    ...lowered,
+    authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
+  };
 }
 
-export function encodeMirrorHeadCore(_head: MirrorHead): Uint8Array {
-  throw new UnimplementedError("mirror.encodeHead");
+export const encodeMirrorHeadCore = (head: MirrorHead): Uint8Array =>
+  new TextEncoder().encode(canonicalizeJcs(assertStrictJcs(head)));
+
+export const buildMirrorIfNoneMatchHeadersCore = (): Readonly<Record<string, string>> => ({ "if-none-match": "*" });
+
+export function buildMirrorIfMatchHeadersCore(etag: string): Readonly<Record<string, string>> {
+  if (etag.length === 0) throw createCapcliError("E_MIRROR_FENCED", "empty etag for If-Match", "engine");
+  return { "if-match": etag };
 }
 
-export function buildMirrorIfNoneMatchHeadersCore(): Readonly<Record<string, string>> {
-  throw new UnimplementedError("mirror.ifNoneMatchHeaders");
+export function assertMirrorIdentityCore(dbInstanceId: string, expectedInstanceId: string): void {
+  if (dbInstanceId.length === 0 || dbInstanceId !== expectedInstanceId) {
+    throw createCapcliError("E_IDENTITY_MISMATCH", `mirror db id ${dbInstanceId} != ${expectedInstanceId}`, "engine");
+  }
 }
 
-export function buildMirrorIfMatchHeadersCore(_etag: string): Readonly<Record<string, string>> {
-  throw new UnimplementedError("mirror.ifMatchHeaders");
-}
-
-export function assertMirrorIdentityCore(_dbInstanceId: string, _expectedInstanceId: string): void {
-  throw new UnimplementedError("mirror.assertIdentity");
-}
-
-export function decodeMirrorHeadCore(_bytes: Uint8Array): MirrorHead {
-  throw new UnimplementedError("mirror.decodeHead");
+export function decodeMirrorHeadCore(bytes: Uint8Array): MirrorHead {
+  let parsed: ReturnType<typeof parseJcs>;
+  try {
+    parsed = parseJcs(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
+  } catch (err) {
+    throw createCapcliError("E_MIRROR_IO", `corrupt mirror head: ${err instanceof Error ? err.message : String(err)}`, "engine");
+  }
+  if (!isJcsObject(parsed)) throw createCapcliError("E_MIRROR_IO", "mirror head must be object", "engine");
+  return {
+    epoch: reqNonNegInt(parsed, "epoch"),
+    holder_id: reqStr(parsed, "holder_id"),
+    gen: reqNonNegInt(parsed, "gen"),
+    wal_bytes: reqNonNegInt(parsed, "wal_bytes"),
+    base_key: reqStr(parsed, "base_key"),
+    heartbeat_ts: reqNonNegInt(parsed, "heartbeat_ts"),
+  };
 }
```

Ready for **Part 5/6** (`fs-vault.adapter`, `worker.adapter`, `sqlite-store.adapter`, `sqlite-read.adapter`).


### Part 5/6 — Local Adapters (`fs-vault`, `worker`, `sqlite-store`, `sqlite-read`)

```diff
--- a/packages/engine/src/fs-vault.adapter.ts
+++ b/packages/engine/src/fs-vault.adapter.ts
@@ -1,58 +1,115 @@
-import { existsSync, readFileSync, statSync } from "node:fs";
+import { createHash } from "node:crypto";
+import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, statfsSync, writeFileSync } from "node:fs";
+import { dirname, isAbsolute, relative, resolve } from "node:path";
 import {
   CapcliDomainError,
   type Culprit,
   type DiagnosticCode,
   type IsolationLevel,
-  UnimplementedError,
   type VaultRef,
+  assertSafeRelativePath,
+  concatBytes,
+  createCapcliError,
 } from "@capcli/protocol";
 
+const atomicWrite = (destPath: string, data: Uint8Array | string, mode = 0o600): void => {
+  mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
+  const tmp = `${destPath}.${crypto.randomUUID()}.tmp`;
+  writeFileSync(tmp, data, { mode });
+  renameSync(tmp, destPath);
+};
+const u32 = (n: number): Uint8Array => {
+  const b = new Uint8Array(4);
+  new DataView(b.buffer).setUint32(0, n, false);
+  return b;
+};
+const readU32 = (buf: Uint8Array, off: number): number => {
+  if (off + 4 > buf.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "truncated bundle archive", "engine");
+  return new DataView(buf.buffer, buf.byteOffset + off, 4).getUint32(0, false);
+};
+const vaultRelPath = (ref: VaultRef): string => assertSafeRelativePath(ref.replace(/^vault:\/\//, ""));
+const vaultEnvKey = (rel: string): string => `CAPCLI_SECRET_${rel.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
+
 export function nowMsAdapter(): number {
   return Date.now();
 }
 
 export function newEngineUuidAdapter(): string {
   return crypto.randomUUID();
 }
 
-export function readFreeDiskPctAdapter(_path: string): number {
-  throw new UnimplementedError("fs.readFreeDiskPct");
+export function readFreeDiskPctAdapter(path: string): number {
+  let probe = resolve(path);
+  while (!existsSync(probe)) {
+    const parent = dirname(probe);
+    if (parent === probe) break;
+    probe = parent;
+  }
+  const st = statfsSync(probe);
+  return st.blocks === 0 ? 0 : (Number(st.bavail) / Number(st.blocks)) * 100;
 }
 
-export function resolveVaultSecretsAdapter(_vaultRefs: readonly VaultRef[], _stateDir: string): Readonly<Record<string, string>> {
-  throw new UnimplementedError("vault.resolveSecrets");
+export function resolveVaultSecretsAdapter(vaultRefs: readonly VaultRef[], stateDir: string): Readonly<Record<string, string>> {
+  const out: Record<string, string> = {};
+  for (const ref of vaultRefs) {
+    const rel = vaultRelPath(ref);
+    const envVal = process.env[vaultEnvKey(rel)];
+    if (envVal !== undefined && envVal.length > 0) { out[ref] = envVal; continue; }
+    const file = resolve(stateDir, "private/vault", rel);
+    if (existsSync(file)) {
+      const val = readFileSync(file, "utf8").replace(/\r?\n$/, "");
+      if (val.length > 0) { out[ref] = val; continue; }
+    }
+    throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${ref}`, "caller");
+  }
+  return out;
 }
 
-export function writeVaultSecretAdapter(_stateDir: string, _vaultRef: VaultRef, _secretValue: string): void {
-  throw new UnimplementedError("vault.writeSecret");
+export function writeVaultSecretAdapter(stateDir: string, vaultRef: VaultRef, secretValue: string): void {
+  if (secretValue.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `empty secret for ${vaultRef}`, "caller");
+  atomicWrite(resolve(stateDir, "private/vault", vaultRelPath(vaultRef)), secretValue, 0o600);
 }
 
-export function extractBundleZstAdapter(_artifactsZst: Uint8Array, _destDir: string): string {
-  throw new UnimplementedError("fs.extractBundleZst");
+export function extractBundleZstAdapter(artifactsZst: Uint8Array, destDir: string): string {
+  const raw = new Uint8Array(Bun.zstdDecompressSync(artifactsZst));
+  const dec = new TextDecoder("utf-8", { fatal: true });
+  const root = resolve(destDir);
+  mkdirSync(root, { recursive: true, mode: 0o700 });
+  let off = 0;
+  while (off < raw.byteLength) {
+    const nameLen = readU32(raw, off); off += 4;
+    if (off + nameLen > raw.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt archive entry name", "engine");
+    const safeName = assertSafeRelativePath(dec.decode(raw.subarray(off, off + nameLen))); off += nameLen;
+    const bodyLen = readU32(raw, off); off += 4;
+    if (off + bodyLen > raw.byteLength) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt archive entry body", "engine");
+    const target = resolve(root, safeName);
+    const rel = relative(root, target);
+    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw createCapcliError("E_CONTRACT_VIOLATION", `archive escape ${safeName}`, "engine");
+    atomicWrite(target, raw.subarray(off, off + bodyLen), 0o600);
+    off += bodyLen;
+  }
+  return root;
 }
 
-export function compressFileZstAdapter(_filePath: string): Uint8Array {
-  throw new UnimplementedError("fs.compressZst");
-}
+export const compressFileZstAdapter = (filePath: string): Uint8Array => new Uint8Array(Bun.zstdCompressSync(readFileSync(filePath)));
 
-export function decompressToFileZstAdapter(_zstBytes: Uint8Array, _destPath: string): void {
-  throw new UnimplementedError("fs.decompressZst");
-}
+export const decompressToFileZstAdapter = (zstBytes: Uint8Array, destPath: string): void =>
+  atomicWrite(destPath, new Uint8Array(Bun.zstdDecompressSync(zstBytes)), 0o600);
 
-export function compressBytesMapZstAdapter(_files: Readonly<Record<string, Uint8Array>>): Uint8Array {
-  throw new UnimplementedError("fs.compressMapZst");
+export function compressBytesMapZstAdapter(files: Readonly<Record<string, Uint8Array>>): Uint8Array {
+  const enc = new TextEncoder();
+  const chunks: Uint8Array[] = [];
+  for (const name of Object.keys(files).sort()) {
+    const nameBytes = enc.encode(assertSafeRelativePath(name));
+    const body = files[name] ?? new Uint8Array();
+    chunks.push(u32(nameBytes.byteLength), nameBytes, u32(body.byteLength), body);
+  }
+  return new Uint8Array(Bun.zstdCompressSync(concatBytes(chunks)));
 }
 
-export function sha256BytesAdapter(_bytes: Uint8Array): string {
-  throw new UnimplementedError("fs.sha256Bytes");
-}
+export const sha256BytesAdapter = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
 
-export function writeCompressedArchiveFileAdapter(_archiveDir: string, _filename: string, _payloadJson: string): Uint8Array {
-  throw new UnimplementedError("fs.writeCompressedArchive");
+export function writeCompressedArchiveFileAdapter(archiveDir: string, filename: string, payloadJson: string): Uint8Array {
+  const compressed = new Uint8Array(Bun.zstdCompressSync(Buffer.from(payloadJson, "utf8")));
+  atomicWrite(resolve(archiveDir, assertSafeRelativePath(filename)), compressed, 0o600);
+  return compressed;
 }
 
-export function readOptionalEngineTextAdapter(_filePath: string): string | null {
-  throw new UnimplementedError("fs.readOptionalText");
+export function readOptionalEngineTextAdapter(filePath: string): string | null {
+  try { return readFileSync(filePath, "utf8"); } catch (err) {
+    if (err instanceof Error && "code" in err && err.code === "ENOENT") return null;
+    throw err;
+  }
 }
 
-export function readWalDeltaAdapter(_dbPath: string, _offsetBytes: number): Uint8Array {
-  throw new UnimplementedError("fs.readWalDelta");
+export function readWalDeltaAdapter(dbPath: string, offsetBytes: number): Uint8Array {
+  const walPath = `${dbPath}-wal`;
+  if (!existsSync(walPath)) return new Uint8Array();
+  const size = statSync(walPath).size;
+  if (size < offsetBytes) throw createCapcliError("E_MIRROR_IO", `wal truncated ${size} < ${offsetBytes}`, "engine");
+  if (size === offsetBytes) return new Uint8Array();
+  const len = size - offsetBytes;
+  const buf = new Uint8Array(len);
+  const fd = openSync(walPath, "r");
+  try {
+    let read = 0;
+    while (read < len) {
+      const n = readSync(fd, buf, read, len - read, offsetBytes + read);
+      if (n === 0) break;
+      read += n;
+    }
+    return read === len ? buf : buf.subarray(0, read);
+  } finally { closeSync(fd); }
 }
 
-export function applyWalChunkAdapter(_dbPath: string, _chunkBytes: Uint8Array): void {
-  throw new UnimplementedError("fs.applyWalChunk");
+export function applyWalChunkAdapter(dbPath: string, chunkBytes: Uint8Array): void {
+  if (chunkBytes.byteLength === 0) return;
+  appendFileSync(`${dbPath}-wal`, chunkBytes, { mode: 0o600 });
 }
```

```diff
--- a/packages/engine/src/worker.adapter.ts
+++ b/packages/engine/src/worker.adapter.ts
@@ -1,19 +1,70 @@
-import { UnimplementedError } from "@capcli/protocol";
+import { existsSync } from "node:fs";
+import { concatBytes, createCapcliError } from "@capcli/protocol";
+
+const MAX_STDERR_BYTES = 8_192;
+const WORKER_ENV: Readonly<Record<string, string>> = { BUN_BE_BUN: "1" };
+const cmdOf = (workerFile: string, mode: "turn" | "upcast"): string[] =>
+  mode === "upcast" ? [process.execPath, "run", workerFile, "--upcast"] : [process.execPath, "run", workerFile];
+const assertWorkerExists = (workerFile: string): void => {
+  if (!existsSync(workerFile)) throw createCapcliError("E_WORKER_CRASH", `missing worker ${workerFile}`, "engine");
+};
+const readCapped = async (
+  stream: ReadableStream<Uint8Array>,
+  limit: number,
+  onOverflow: () => void,
+): Promise<{ readonly bytes: Uint8Array; readonly overflow: boolean }> => {
+  const reader = stream.getReader();
+  const chunks: Uint8Array[] = [];
+  let total = 0;
+  for (;;) {
+    const { done, value } = await reader.read();
+    if (done) break;
+    total += value.byteLength;
+    if (total > limit) {
+      onOverflow();
+      await reader.cancel().catch(() => undefined);
+      return { bytes: new Uint8Array(), overflow: true };
+    }
+    chunks.push(value);
+  }
+  return { bytes: concatBytes(chunks), overflow: false };
+};
 
-export function spawnBunWorkerAdapter(
-  _bundlePath: string,
-  _mode: "turn" | "upcast",
-  _stdinJson: string,
-  _timeoutMs: number,
-  _maxEgressBytes: number,
+export async function spawnBunWorkerAdapter(
+  workerFile: string,
+  mode: "turn" | "upcast",
+  stdinJson: string,
+  timeoutMs: number,
+  maxEgressBytes: number,
 ): Promise<string> {
-  throw new UnimplementedError("worker.spawnBun");
+  assertWorkerExists(workerFile);
+  const proc = Bun.spawn(cmdOf(workerFile, mode), {
+    stdin: new TextEncoder().encode(stdinJson),
+    stdout: "pipe",
+    stderr: "pipe",
+    env: { ...WORKER_ENV },
+  });
+  let timedOut = false;
+  const timer = setTimeout(() => { timedOut = true; proc.kill(9); }, timeoutMs);
+  try {
+    const [out, err, code] = await Promise.all([
+      readCapped(proc.stdout, maxEgressBytes, () => proc.kill(9)),
+      readCapped(proc.stderr, MAX_STDERR_BYTES, () => undefined),
+      proc.exited,
+    ]);
+    if (timedOut) throw createCapcliError("E_WORKER_TIMEOUT", `worker exceeded ${timeoutMs}ms`, "cell", timeoutMs, timeoutMs);
+    if (out.overflow) throw createCapcliError("E_EGRESS_OVERFLOW", `worker stdout exceeded ${maxEgressBytes} bytes`, "cell", maxEgressBytes + 1, maxEgressBytes);
+    if (code !== 0) throw createCapcliError("E_WORKER_CRASH", new TextDecoder().decode(err.bytes).trim() || `worker exit ${code}`, "cell");
+    return new TextDecoder().decode(out.bytes).trim();
+  } finally { clearTimeout(timer); }
 }
 
 export function spawnBunWorkerSyncAdapter(
-  _bundlePath: string,
-  _mode: "turn" | "upcast",
-  _stdinJson: string,
-  _timeoutMs: number,
-  _maxEgressBytes: number,
+  workerFile: string,
+  mode: "turn" | "upcast",
+  stdinJson: string,
+  timeoutMs: number,
+  maxEgressBytes: number,
 ): string {
-  throw new UnimplementedError("worker.spawnBunSync");
+  assertWorkerExists(workerFile);
+  const started = Date.now();
+  const res = Bun.spawnSync(cmdOf(workerFile, mode), {
+    stdin: new TextEncoder().encode(stdinJson),
+    stdout: "pipe",
+    stderr: "pipe",
+    env: { ...WORKER_ENV },
+    timeout: timeoutMs,
+    maxBuffer: maxEgressBytes,
+    killSignal: "SIGKILL",
+  });
+  if (res.exitedDueToTimeout || (res.signalCode === "SIGKILL" && Date.now() - started >= timeoutMs)) {
+    throw createCapcliError("E_WORKER_TIMEOUT", `worker exceeded ${timeoutMs}ms`, "cell", timeoutMs, timeoutMs);
+  }
+  if (res.stdout.byteLength > maxEgressBytes) {
+    throw createCapcliError("E_EGRESS_OVERFLOW", `worker stdout exceeded ${maxEgressBytes} bytes`, "cell", res.stdout.byteLength, maxEgressBytes);
+  }
+  if (res.exitCode !== 0) throw createCapcliError("E_WORKER_CRASH", res.stderr.toString().slice(0, MAX_STDERR_BYTES).trim() || `worker exit ${res.exitCode}`, "cell");
+  return res.stdout.toString().trim();
 }
```

```diff
--- a/packages/engine/src/sqlite-store.adapter.ts
+++ b/packages/engine/src/sqlite-store.adapter.ts
@@ -1,3 +1,6 @@
+import { Database } from "bun:sqlite";
+import { createHash } from "node:crypto";
+import { mkdirSync } from "node:fs";
+import { dirname } from "node:path";
 import {
   type BlobRefInput,
   type BundleRow,
@@ -5,115 +8,257 @@ import {
   type EngineStoreHandle,
   type PermitGrantResult,
   type PermitSummary,
+  type Principal,
   type RuntimeMetaRow,
-  UnimplementedError,
+  type Taint,
+  createCapcliError,
 } from "@capcli/protocol";
+import { parseJcs } from "@capcli/sdk";
 import type {
   BootPragmaSnapshot,
   CutoverCommitInput,
   PendingCellUpcastRow,
   PendingSignalUpcastRow,
   ScopedBlobRecord,
 } from "./driver.types";
+import { asSqlRecord, optSqlStr, reqSqlNum, reqSqlStr } from "./sqlite-row.core";
 import type { CellRow, PermitRow } from "./store.types";
 
-export function openSqliteDbAdapter(_dbPath: string): EngineStoreHandle {
-  throw new UnimplementedError("sqlite.openDb");
+interface DbPair {
+  readonly rw: Database;
+  readonly ro: Database;
+}
+
+const POOLS = new WeakMap<EngineStoreHandle, DbPair>();
+const optSqlNum = (r: Record<string, unknown>, k: string): number | null => {
+  const v = r[k];
+  if (v !== null && (typeof v !== "number" || !Number.isFinite(v))) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
+  return v;
+};
+const reqBlob = (r: Record<string, unknown>, k: string): Uint8Array => {
+  const v = r[k];
+  if (!(v instanceof Uint8Array)) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite blob ${k}`, "engine");
+  return v;
+};
+const getPair = (store: EngineStoreHandle): DbPair => {
+  const pair = POOLS.get(store);
+  if (pair === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "unregistered or closed store handle", "engine");
+  return pair;
+};
+export const withRwDb = <T>(store: EngineStoreHandle, fn: (db: Database) => T): T => fn(getPair(store).rw);
+export const withRoDb = <T>(store: EngineStoreHandle, fn: (db: Database) => T): T => fn(getPair(store).ro);
+export const inImmediateTxn = <T>(store: EngineStoreHandle, fn: (db: Database) => T): T =>
+  withRwDb(store, (db) => db.transaction(() => fn(db)).immediate());
+
+const decodePermitRow = (value: unknown): PermitRow => {
+  const r = asSqlRecord(value);
+  const principal = reqSqlStr(r, "principal");
+  const taint = reqSqlStr(r, "taint");
+  if (principal !== "human" && principal !== "agent" && principal !== "service") throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit principal", "engine");
+  if (taint !== "clean" && taint !== "untrusted") throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit taint", "engine");
+  return {
+    id: reqSqlStr(r, "id"),
+    root_id: reqSqlStr(r, "root_id"),
+    token_hash: reqSqlStr(r, "token_hash"),
+    principal: principal as Principal,
+    taint: taint as Taint,
+    scope_key: reqSqlStr(r, "scope_key"),
+    rights_json: reqSqlStr(r, "rights_json"),
+    webhook_resource: optSqlStr(r, "webhook_resource"),
+    turn_budget: reqSqlNum(r, "turn_budget"),
+    paused_until: optSqlNum(r, "paused_until"),
+    expires_at: optSqlNum(r, "expires_at"),
+    revoked_at: optSqlNum(r, "revoked_at"),
+  };
+};
+const toPermitSummary = (row: PermitRow): PermitSummary => {
+  const parsed = parseJcs(row.rights_json);
+  if (!Array.isArray(parsed) || !parsed.every((x): x is string => typeof x === "string")) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt permit rights", "engine");
+  return {
+    id: row.id, root_id: row.root_id, principal: row.principal, taint: row.taint, scope_key: row.scope_key, rights: parsed,
+    webhook_resource: row.webhook_resource, turn_budget: row.turn_budget, paused_until: row.paused_until, expires_at: row.expires_at, revoked_at: row.revoked_at,
+  };
+};
+const decodeCellRow = (value: unknown): CellRow => {
+  const r = asSqlRecord(value);
+  return {
+    cell_type: reqSqlStr(r, "cell_type"),
+    scope_key: reqSqlStr(r, "scope_key"),
+    partition_key: reqSqlStr(r, "partition_key"),
+    schema_ver: reqSqlNum(r, "schema_ver"),
+    state_epoch: reqSqlNum(r, "state_epoch"),
+    taint: reqSqlStr(r, "taint") as Taint,
+    json_state: reqSqlStr(r, "json_state"),
+    status: reqSqlStr(r, "status") as CellRow["status"],
+    paused_until: optSqlNum(r, "paused_until"),
+    retired_at: optSqlNum(r, "retired_at"),
+    deleted_at: optSqlNum(r, "deleted_at"),
+    last_ts: reqSqlNum(r, "last_ts"),
+  };
+};
+
+export function openSqliteDbAdapter(dbPath: string): EngineStoreHandle {
+  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
+  const rw = new Database(dbPath, { create: true });
+  rw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
+  const ver = asSqlRecord(rw.query("PRAGMA user_version").get());
+  if (reqSqlNum(ver, "user_version") === 0) rw.exec("PRAGMA user_version = 1;");
+  const ro = new Database(dbPath, { readonly: true });
+  ro.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;");
+  const handle: EngineStoreHandle = {
+    dbPath,
+    close: () => {
+      const pair = POOLS.get(handle);
+      if (pair === undefined) return;
+      POOLS.delete(handle);
+      pair.ro.close();
+      pair.rw.close();
+    },
+  };
+  POOLS.set(handle, { rw, ro });
+  return handle;
 }
 
-export function readBootPragmasAdapter(_store: EngineStoreHandle): BootPragmaSnapshot {
-  throw new UnimplementedError("sqlite.readBootPragmas");
+export function readBootPragmasAdapter(store: EngineStoreHandle): BootPragmaSnapshot {
+  return withRwDb(store, (db) => ({
+    journalMode: reqSqlStr(asSqlRecord(db.query("PRAGMA journal_mode").get()), "journal_mode"),
+    synchronous: reqSqlNum(asSqlRecord(db.query("PRAGMA synchronous").get()), "synchronous"),
+    userVersion: reqSqlNum(asSqlRecord(db.query("PRAGMA user_version").get()), "user_version"),
+  }));
 }
 
-export function execSqliteDdlAdapter(_store: EngineStoreHandle, _statements: readonly string[]): void {
-  throw new UnimplementedError("sqlite.execDdl");
+export function execSqliteDdlAdapter(store: EngineStoreHandle, statements: readonly string[]): void {
+  withRwDb(store, (db) => { for (const sql of statements) db.exec(sql); });
 }
 
-export function readRuntimeMetaAdapter(_store: EngineStoreHandle): RuntimeMetaRow {
-  throw new UnimplementedError("sqlite.readRuntimeMeta");
+export function readRuntimeMetaAdapter(store: EngineStoreHandle): RuntimeMetaRow {
+  const row = withRoDb(store, (db) => db.query("SELECT * FROM runtime_meta WHERE id = 1").get());
+  if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", "runtime_meta uninitialized", "engine");
+  const r = asSqlRecord(row);
+  return {
+    id: 1,
+    instance_id: reqSqlStr(r, "instance_id"),
+    write_seq: reqSqlNum(r, "write_seq"),
+    active_bundle_sha: optSqlStr(r, "active_bundle_sha"),
+    instance_config_json: reqSqlStr(r, "instance_config_json"),
+    mirror_epoch: reqSqlNum(r, "mirror_epoch"),
+    mirror_gen: reqSqlNum(r, "mirror_gen"),
+    heartbeat_ts: reqSqlNum(r, "heartbeat_ts"),
+  };
 }
 
-export function seedRuntimeMetaAdapter(_store: EngineStoreHandle, _instanceId: string, _instanceConfigJson: string): void {
-  throw new UnimplementedError("sqlite.seedRuntimeMeta");
+export function seedRuntimeMetaAdapter(store: EngineStoreHandle, instanceId: string, instanceConfigJson: string): void {
+  inImmediateTxn(store, (db) => {
+    db.run(
+      "INSERT OR IGNORE INTO runtime_meta (id, instance_id, write_seq, active_bundle_sha, instance_config_json, mirror_epoch, mirror_gen, heartbeat_ts) VALUES (1, ?, 0, NULL, ?, 0, 0, ?)",
+      [instanceId, instanceConfigJson, Date.now()],
+    );
+  });
 }
 
-export function readAppliedBundleAdapter(_store: EngineStoreHandle, _bundleSha: string): BundleRow | null {
-  throw new UnimplementedError("sqlite.readAppliedBundle");
+export function readAppliedBundleAdapter(store: EngineStoreHandle, bundleSha: string): BundleRow | null {
+  const row = withRoDb(store, (db) => db.query("SELECT * FROM applied_bundles WHERE bundle_sha256 = ?").get(bundleSha));
+  if (row === null) return null;
+  const r = asSqlRecord(row);
+  return {
+    bundle_sha256: reqSqlStr(r, "bundle_sha256"),
+    registry_json: reqSqlStr(r, "registry_json"),
+    contracts_dts: reqSqlStr(r, "contracts_dts"),
+    artifacts_zst: reqBlob(r, "artifacts_zst"),
+    created_at: reqSqlNum(r, "created_at"),
+  };
 }
 
-export function readPendingUpcastCellsAdapter(_store: EngineStoreHandle): readonly PendingCellUpcastRow[] {
-  throw new UnimplementedError("sqlite.readPendingUpcastCells");
+export function readPendingUpcastCellsAdapter(store: EngineStoreHandle): readonly PendingCellUpcastRow[] {
+  return withRoDb(store, (db) =>
+    db.query("SELECT cell_type, scope_key, partition_key, state_epoch, schema_ver, json_state FROM cells WHERE deleted_at IS NULL").all().map((row) => {
+      const r = asSqlRecord(row);
+      return { cellType: reqSqlStr(r, "cell_type"), scopeKey: reqSqlStr(r, "scope_key"), partitionKey: reqSqlStr(r, "partition_key"), stateEpoch: reqSqlNum(r, "state_epoch"), schemaVer: reqSqlNum(r, "schema_ver"), jsonState: reqSqlStr(r, "json_state") };
+    }),
+  );
 }
 
-export function readPendingUpcastSignalsAdapter(_store: EngineStoreHandle): readonly PendingSignalUpcastRow[] {
-  throw new UnimplementedError("sqlite.readPendingUpcastSignals");
+export function readPendingUpcastSignalsAdapter(store: EngineStoreHandle): readonly PendingSignalUpcastRow[] {
+  return withRoDb(store, (db) =>
+    db.query("SELECT id, target, schema_ver, payload_ref FROM signals WHERE status IN ('queued','leased')").all().map((row) => {
+      const r = asSqlRecord(row);
+      return { signalId: reqSqlStr(r, "id"), target: reqSqlStr(r, "target"), schemaVer: reqSqlNum(r, "schema_ver"), payloadRef: reqSqlStr(r, "payload_ref") };
+    }),
+  );
 }
 
-export function commitCutoverAtomicAdapter(_store: EngineStoreHandle, _input: CutoverCommitInput): void {
-  throw new UnimplementedError("sqlite.commitCutoverAtomic");
+export function commitCutoverAtomicAdapter(store: EngineStoreHandle, input: CutoverCommitInput): void {
+  inImmediateTxn(store, (db) => {
+    const curr = optSqlStr(asSqlRecord(db.query("SELECT active_bundle_sha FROM runtime_meta WHERE id = 1").get()), "active_bundle_sha");
+    if (curr !== input.expectedBaseSha) throw createCapcliError("E_CAS_DRIFT", `cutover base ${curr ?? "none"} != ${input.expectedBaseSha ?? "none"}`, "caller");
+    db.run("INSERT OR IGNORE INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, ?, ?, ?)", [
+      input.bundle.bundle_sha256, input.bundle.registry_json, input.bundle.contracts_dts, input.bundle.artifacts_zst, Date.now(),
+    ]);
+    for (const u of input.cellUpgrades) {
+      const res = db.run(
+        "UPDATE cells SET schema_ver = ?, json_state = ?, state_epoch = state_epoch + 1 WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND state_epoch = ? AND deleted_at IS NULL",
+        [u.toSchemaVer, u.nextJsonState, u.cellType, u.scopeKey, u.partitionKey, u.expectedEpoch],
+      );
+      if (res.changes !== 1) throw createCapcliError("E_CAS_DRIFT", `cell upcast epoch drift ${u.cellType}:${u.partitionKey}`, "caller");
+    }
+    for (const s of input.signalUpgrades) {
+      db.run("UPDATE signals SET schema_ver = ?, payload_ref = ? WHERE id = ? AND status IN ('queued','leased')", [s.toSchemaVer, s.nextPayloadRef, s.signalId]);
+    }
+    db.run("UPDATE runtime_meta SET active_bundle_sha = ?, write_seq = write_seq + ? WHERE id = 1", [input.bundle.bundle_sha256, input.writeSeqDelta]);
+  });
 }
 
 export function repairQuarantinedCellAdapter(
-  _store: EngineStoreHandle,
-  _scopeKey: string,
-  _cellType: string,
-  _partitionKey: string,
-  _dropPoison: boolean,
+  store: EngineStoreHandle,
+  scopeKey: string,
+  cellType: string,
+  partitionKey: string,
+  dropPoison: boolean,
 ): CellRepairResult {
-  throw new UnimplementedError("sqlite.repairCell");
+  return inImmediateTxn(store, (db) => {
+    const res = db.run(
+      "UPDATE cells SET status = 'active', paused_until = NULL WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND status = 'quarantined' AND deleted_at IS NULL",
+      [cellType, scopeKey, partitionKey],
+    );
+    if (res.changes === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `quarantined cell not found ${cellType}:${partitionKey}`, "caller");
+    if (dropPoison) {
+      const pattern = partitionKey === "_singleton" ? `${cellType}.%` : `${cellType}:${partitionKey}.%`;
+      db.run("UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND status = 'dlq' AND target LIKE ?", [scopeKey, pattern]);
+    }
+    return { cell_type: cellType, scope_key: scopeKey, partition_key: partitionKey, status: "active", dropped_poison: dropPoison };
+  });
 }
 
 export function putBlobAdapter(
-  _store: EngineStoreHandle,
-  _scopeKey: string,
-  _bytes: Uint8Array,
-  _mime: string,
-  _strictIsolation: boolean,
-  _ref?: BlobRefInput,
+  store: EngineStoreHandle,
+  scopeKey: string,
+  bytes: Uint8Array,
+  mime: string,
+  _strictIsolation: boolean,
+  ref?: BlobRefInput,
 ): string {
-  throw new UnimplementedError("sqlite.putBlob");
+  const sha = createHash("sha256").update(bytes).digest("hex");
+  inImmediateTxn(store, (db) => {
+    db.run("INSERT OR IGNORE INTO blobs (sha256, bytes, mime, created_at) VALUES (?, ?, ?, ?)", [sha, bytes, mime, Date.now()]);
+    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, ?, ?)", [
+      sha, ref?.scopeKey ?? scopeKey, ref?.refKind ?? "upload", ref?.refId ?? sha,
+    ]);
+  });
+  return sha;
 }
 
-export function getBlobAdapter(_store: EngineStoreHandle, _sha256: string): ScopedBlobRecord | null {
-  throw new UnimplementedError("sqlite.getBlob");
+export function getBlobAdapter(store: EngineStoreHandle, sha256: string): ScopedBlobRecord | null {
+  return withRoDb(store, (db) => {
+    const row = db.query("SELECT * FROM blobs WHERE sha256 = ?").get(sha256);
+    if (row === null) return null;
+    const r = asSqlRecord(row);
+    const scopes = db.query("SELECT DISTINCT scope_key FROM blob_refs WHERE sha256 = ?").all(sha256).map((s) => reqSqlStr(asSqlRecord(s), "scope_key"));
+    return { blob: { sha256: reqSqlStr(r, "sha256"), bytes: reqBlob(r, "bytes"), mime: reqSqlStr(r, "mime"), created_at: reqSqlNum(r, "created_at") }, scopes };
+  });
 }
 
-export function attachBlobRefAdapter(_store: EngineStoreHandle, _sha256: string, _ref: BlobRefInput): void {
-  throw new UnimplementedError("sqlite.attachBlobRef");
+export function attachBlobRefAdapter(store: EngineStoreHandle, sha256: string, ref: BlobRefInput): void {
+  inImmediateTxn(store, (db) => {
+    db.run("INSERT OR IGNORE INTO blob_refs (sha256, scope_key, ref_kind, ref_id) VALUES (?, ?, ?, ?)", [sha256, ref.scopeKey, ref.refKind, ref.refId]);
+  });
 }
 
-export function detachBlobRefsAdapter(_store: EngineStoreHandle, _scopeKey: string, _refKind: string, _refId: string): number {
-  throw new UnimplementedError("sqlite.detachBlobRefs");
+export function detachBlobRefsAdapter(store: EngineStoreHandle, scopeKey: string, refKind: string, refId: string): number {
+  return inImmediateTxn(store, (db) => db.run("DELETE FROM blob_refs WHERE scope_key = ? AND ref_kind = ? AND ref_id = ?", [scopeKey, refKind, refId]).changes);
 }
 
-export function readPermitByHashAdapter(_store: EngineStoreHandle, _tokenHash: string): PermitRow | null {
-  throw new UnimplementedError("sqlite.readPermitByHash");
+export function readPermitByHashAdapter(store: EngineStoreHandle, tokenHash: string): PermitRow | null {
+  const row = withRoDb(store, (db) => db.query("SELECT * FROM permits WHERE token_hash = ? LIMIT 1").get(tokenHash));
+  return row === null ? null : decodePermitRow(row);
 }
 
-export function insertPermitAdapter(_store: EngineStoreHandle, _row: PermitRow, _result: PermitGrantResult): PermitGrantResult {
-  throw new UnimplementedError("sqlite.insertPermit");
+export function insertPermitAdapter(store: EngineStoreHandle, row: PermitRow, result: PermitGrantResult): PermitGrantResult {
+  inImmediateTxn(store, (db) => {
+    db.run(
+      "INSERT INTO permits (id, root_id, token_hash, principal, taint, scope_key, rights_json, webhook_resource, turn_budget, paused_until, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
+      [row.id, row.root_id, row.token_hash, row.principal, row.taint, row.scope_key, row.rights_json, row.webhook_resource, row.turn_budget, row.paused_until, row.expires_at, row.revoked_at],
+    );
+  });
+  return result;
 }
 
-export function revokePermitAdapter(_store: EngineStoreHandle, _permitId: string): boolean {
-  throw new UnimplementedError("sqlite.revokePermit");
+export function revokePermitAdapter(store: EngineStoreHandle, permitId: string): boolean {
+  return inImmediateTxn(store, (db) => {
+    const res = db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [Date.now(), permitId]);
+    if (res.changes === 0) return false;
+    db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE permit_id = ? AND status = 'queued'", [permitId]);
+    return true;
+  });
 }
 
-export function listPermitsAdapter(_store: EngineStoreHandle, _scopeKey?: string): readonly PermitSummary[] {
-  throw new UnimplementedError("sqlite.listPermits");
+export function listPermitsAdapter(store: EngineStoreHandle, scopeKey?: string): readonly PermitSummary[] {
+  return withRoDb(store, (db) => {
+    const rows = scopeKey !== undefined && scopeKey !== "*"
+      ? db.query("SELECT * FROM permits WHERE scope_key = ? ORDER BY id ASC").all(scopeKey)
+      : db.query("SELECT * FROM permits ORDER BY id ASC").all();
+    return rows.map((row) => toPermitSummary(decodePermitRow(row)));
+  });
 }
 
-export function inspectPermitAdapter(_store: EngineStoreHandle, _permitId: string): PermitSummary | null {
-  throw new UnimplementedError("sqlite.inspectPermit");
+export function inspectPermitAdapter(store: EngineStoreHandle, permitId: string): PermitSummary | null {
+  const row = withRoDb(store, (db) => db.query("SELECT * FROM permits WHERE id = ? LIMIT 1").get(permitId));
+  return row === null ? null : toPermitSummary(decodePermitRow(row));
 }
 
-export function checkpointSqliteTruncateAdapter(_dbPath: string): void {
-  throw new UnimplementedError("sqlite.checkpointTruncate");
+export function checkpointSqliteTruncateAdapter(dbPath: string): void {
+  const db = new Database(dbPath);
+  try { db.exec("PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE);"); } finally { db.close(); }
 }
 
-export function readDbInstanceIdAdapter(_dbPath: string): string {
-  throw new UnimplementedError("sqlite.readDbInstanceId");
+export function readDbInstanceIdAdapter(dbPath: string): string {
+  const db = new Database(dbPath, { readonly: true });
+  try {
+    const row = db.query("SELECT instance_id FROM runtime_meta WHERE id = 1").get();
+    if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", "missing runtime_meta", "engine");
+    return reqSqlStr(asSqlRecord(row), "instance_id");
+  } finally { db.close(); }
 }
 
-export function readWebhookPermitAdapter(_store: EngineStoreHandle, _resourceId: string): PermitRow | null {
-  throw new UnimplementedError("sqlite.readWebhookPermit");
+export function readWebhookPermitAdapter(store: EngineStoreHandle, resourceId: string): PermitRow | null {
+  const row = withRoDb(store, (db) => db.query("SELECT * FROM permits WHERE webhook_resource = ? AND revoked_at IS NULL LIMIT 1").get(resourceId));
+  return row === null ? null : decodePermitRow(row);
 }
 
-export function readActiveCellsAdapter(_store: EngineStoreHandle, _scopeKey: string): readonly CellRow[] {
-  throw new UnimplementedError("sqlite.readActiveCells");
+export function readActiveCellsAdapter(store: EngineStoreHandle, scopeKey: string): readonly CellRow[] {
+  return withRoDb(store, (db) => {
+    const rows = scopeKey !== "*"
+      ? db.query("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active' AND scope_key = ?").all(scopeKey)
+      : db.query("SELECT * FROM cells WHERE deleted_at IS NULL AND status = 'active'").all();
+    return rows.map(decodeCellRow);
+  });
 }
```

```diff
--- a/packages/engine/src/sqlite-read.adapter.ts
+++ b/packages/engine/src/sqlite-read.adapter.ts
@@ -1,4 +1,3 @@
-import { Database } from "bun:sqlite";
 import {
   type EngineStoreHandle,
   JOURNAL_OUTCOMES,
@@ -8,6 +7,7 @@ import {
   parseTargetPrefix,
 } from "@capcli/protocol";
 import { asSqlRecord, optSqlStr, reqSqlNum, reqSqlStr } from "./sqlite-row.core";
+import { withRoDb } from "./sqlite-store.adapter";
 import type { JournalRow } from "./store.types";
 
 function pushScopeClause(clauses: string[], params: (string | number)[], scopeKey: string): void {
@@ -47,22 +47,12 @@ function decodeJournalRow(value: unknown): JournalRow {
   };
 }
 
-function withReadonlyCapcliDb<T>(dbPath: string, fn: (db: Database) => T): T {
-  const db = new Database(dbPath, { readonly: true });
-  try {
-    db.exec("PRAGMA busy_timeout = 5000;");
-    return fn(db);
-  } finally {
-    db.close();
-  }
-}
-
 function queryJournalRows(
-  dbPath: string,
+  store: EngineStoreHandle,
   clauses: readonly string[],
   tailSql: string,
   params: readonly (string | number)[],
 ): readonly JournalRow[] {
-  return withReadonlyCapcliDb(dbPath, (db) =>
+  return withRoDb(store, (db) =>
     db
       .query(`SELECT * FROM journal ${whereSqlOf(clauses)} ${tailSql}`)
       .all(...params)
@@ -74,7 +64,7 @@ export function readCommittedCellJournalRowsAdapter(store: EngineStoreHandle, ce
   const clauses = ["cell_type = ?", "outcome = 'committed'"];
   const params: (string | number)[] = [cellType];
   pushScopeClause(clauses, params, scopeKey);
-  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq ASC", params);
+  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
 }
 
 export function readJournalTurnsAdapter(store: EngineStoreHandle, filter: JournalTurnsFilter): readonly JournalRow[] {
@@ -94,14 +84,14 @@ export function readJournalTurnsAdapter(store: EngineStoreHandle, filter: Journa
       params.push(value);
     }
   params.push(filter.limit);
-  return queryJournalRows(store.dbPath, clauses, "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
+  return queryJournalRows(store, clauses, "ORDER BY ingest_ts DESC, seq DESC LIMIT ?", params);
 }
 
 export function readJournalTurnByIdAdapter(store: EngineStoreHandle, turnId: string, scopeKey: string): JournalRow | null {
   const clauses = ["turn_id = ?"];
   const params: (string | number)[] = [turnId];
   pushScopeClause(clauses, params, scopeKey);
-  return queryJournalRows(store.dbPath, clauses, "LIMIT 1", params)[0] ?? null;
+  return queryJournalRows(store, clauses, "LIMIT 1", params)[0] ?? null;
 }
 
 export function readJournalByCorrScopedAdapter(
@@ -117,24 +107,24 @@ export function readJournalByCorrScopedAdapter(
     clauses.push("json_extract(audit_meta_json, '$.session_id') = ?");
     params.push(sessionId);
   }
-  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq ASC", params);
+  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
 }
 
 export function readSessionJournalRowsAdapter(store: EngineStoreHandle, sessionId: string, scopeKey: string): readonly JournalRow[] {
   const clauses = ["json_extract(audit_meta_json, '$.session_id') = ?"];
   const params: (string | number)[] = [sessionId];
   pushScopeClause(clauses, params, scopeKey);
-  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq ASC", params);
+  return queryJournalRows(store, clauses, "ORDER BY seq ASC", params);
 }
 
 export function readLastJournalRowAdapter(store: EngineStoreHandle, scopeKey: string): JournalRow | null {
   const clauses: string[] = [];
   const params: (string | number)[] = [];
   pushScopeClause(clauses, params, scopeKey);
-  return queryJournalRows(store.dbPath, clauses, "ORDER BY seq DESC LIMIT 1", params)[0] ?? null;
+  return queryJournalRows(store, clauses, "ORDER BY seq DESC LIMIT 1", params)[0] ?? null;
 }
 
 export function readCellSummariesAdapter(store: EngineStoreHandle, scopeKey: string): readonly LiveCellSummary[] {
-  return withReadonlyCapcliDb(store.dbPath, (db) => {
+  return withRoDb(store, (db) => {
     const cellClauses = ["deleted_at IS NULL"];
     const cellParams: (string | number)[] = [];
     pushScopeClause(cellClauses, cellParams, scopeKey);
@@ -191,7 +181,7 @@ export function readResourceAmbiguousCountAdapter(
     params.push(resourceId);
   }
   pushScopeClause(clauses, params, scopeKey);
-  return withReadonlyCapcliDb(store.dbPath, (db) =>
+  return withRoDb(store, (db) =>
     Object.fromEntries(
       db
         .query(`SELECT resource_id, COUNT(*) AS cnt FROM io_outbox ${whereSqlOf(clauses)} GROUP BY resource_id`)
```

Ready for final **Part 6/6** (`sqlite-ops.adapter`, `http.adapter`, `s3.adapter`).


### Part 6/6 — Ops & Network Adapters (`sqlite-ops`, `http`, `s3`)

```diff
--- a/packages/engine/src/sqlite-ops.adapter.ts
+++ b/packages/engine/src/sqlite-ops.adapter.ts
@@ -1,6 +1,11 @@
+import type { Database } from "bun:sqlite";
+import { copyFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
+import { resolve } from "node:path";
 import {
   type AdmissionEmitInput,
   type AdmissionEmitResult,
   type AttentionSnapshot,
+  DEFAULT_SYSTEM_LIMITS,
   type DispatchCycleResult,
   type EngineStoreHandle,
+  FROZEN_LIMITS,
   type IoExecutionResult,
   type IoReply,
+  JOURNAL_OUTCOMES,
   type JcsObject,
   type JcsValue,
   type LifecycleSweepResult,
   type PrometheusSnapshot,
   type ReconcileIoInput,
   type SnapshotBackupResult,
-  UnimplementedError,
   type WaitStatus,
+  createCapcliError,
+  parseSignalTarget,
+  parseTargetPrefix,
 } from "@capcli/protocol";
+import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
 import type { IoOutboxQuotaRecord, RawAdmissionRows, RawTurnRows, ReadonlyViewRows, TurnCommitPlan, TurnFaultPlan } from "./driver.types";
-import type { JournalRow, SignalRow } from "./store.types";
+import { readFreeDiskPctAdapter } from "./fs-vault.adapter";
+import { asSqlRecord, optSqlStr, reqSqlNum, reqSqlStr } from "./sqlite-row.core";
+import { inImmediateTxn, withRoDb, withRwDb } from "./sqlite-store.adapter";
+import { parseRegistryJsonCore } from "./store.core";
+import type { CellRow, IoOutboxStatus, JournalRow, PermitRow, SignalRow } from "./store.types";
+
+const QUEUE_MAX_ITEMS = 10_000;
+const IO_LEASE_MS = 60_000;
+const DAY_MS = 86_400_000;
+const TERMINAL_SIGNAL_STATUSES = new Set(["committed", "cancelled", "cancelled_revoked", "dlq", "expired"]);
+
+const optSqlNum = (r: Record<string, unknown>, k: string): number | null => {
+  const v = r[k];
+  if (v !== null && (typeof v !== "number" || !Number.isFinite(v))) throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite column ${k}`, "engine");
+  return v;
+};
+const partKeyOf = (scopeKey: string, target: string): string => {
+  const p = parseTargetPrefix(target);
+  return `${scopeKey}\0${p.cellId}:${p.partitionKey ?? ""}`;
+};
+const decodePermit = (value: unknown): PermitRow => {
+  const r = asSqlRecord(value);
+  return {
+    id: reqSqlStr(r, "id"), root_id: reqSqlStr(r, "root_id"), token_hash: reqSqlStr(r, "token_hash"),
+    principal: reqSqlStr(r, "principal") as PermitRow["principal"], taint: reqSqlStr(r, "taint") as PermitRow["taint"],
+    scope_key: reqSqlStr(r, "scope_key"), rights_json: reqSqlStr(r, "rights_json"), webhook_resource: optSqlStr(r, "webhook_resource"),
+    turn_budget: reqSqlNum(r, "turn_budget"), paused_until: optSqlNum(r, "paused_until"), expires_at: optSqlNum(r, "expires_at"), revoked_at: optSqlNum(r, "revoked_at"),
+  };
+};
+const decodeCell = (value: unknown): CellRow => {
+  const r = asSqlRecord(value);
+  return {
+    cell_type: reqSqlStr(r, "cell_type"), scope_key: reqSqlStr(r, "scope_key"), partition_key: reqSqlStr(r, "partition_key"),
+    schema_ver: reqSqlNum(r, "schema_ver"), state_epoch: reqSqlNum(r, "state_epoch"), taint: reqSqlStr(r, "taint") as CellRow["taint"],
+    json_state: reqSqlStr(r, "json_state"), status: reqSqlStr(r, "status") as CellRow["status"],
+    paused_until: optSqlNum(r, "paused_until"), retired_at: optSqlNum(r, "retired_at"), deleted_at: optSqlNum(r, "deleted_at"), last_ts: reqSqlNum(r, "last_ts"),
+  };
+};
+const decodeSignal = (value: unknown): SignalRow => {
+  const r = asSqlRecord(value);
+  return {
+    id: reqSqlStr(r, "id"), target: reqSqlStr(r, "target"), payload_ref: reqSqlStr(r, "payload_ref"),
+    permit_id: reqSqlStr(r, "permit_id"), root_id: reqSqlStr(r, "root_id"), scope_key: reqSqlStr(r, "scope_key"),
+    corr_id: reqSqlStr(r, "corr_id"), causation_id: optSqlStr(r, "causation_id"), reply_to: optSqlStr(r, "reply_to"),
+    cancel_key: optSqlStr(r, "cancel_key"), deliver_at: reqSqlNum(r, "deliver_at"), idempotency_key: reqSqlStr(r, "idempotency_key"),
+    priority: reqSqlStr(r, "priority") as SignalRow["priority"], schema_ver: reqSqlNum(r, "schema_ver"),
+    precondition_json: optSqlStr(r, "precondition_json"), taint: reqSqlStr(r, "taint") as SignalRow["taint"],
+    attempts: reqSqlNum(r, "attempts"), leased_until: optSqlNum(r, "leased_until"), status: reqSqlStr(r, "status") as SignalRow["status"],
+    audit_meta_json: optSqlStr(r, "audit_meta_json"),
+  };
+};
+const decodeJournal = (value: unknown): JournalRow => {
+  const r = asSqlRecord(value);
+  const outcome = JOURNAL_OUTCOMES.find((o) => o === r["outcome"]);
+  if (outcome === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "corrupt journal outcome", "engine");
+  return {
+    seq: reqSqlNum(r, "seq"), turn_id: reqSqlStr(r, "turn_id"), signal_id: reqSqlStr(r, "signal_id"), corr_id: reqSqlStr(r, "corr_id"),
+    target: reqSqlStr(r, "target"), cell_type: reqSqlStr(r, "cell_type"), partition_key: reqSqlStr(r, "partition_key"),
+    scope_key: reqSqlStr(r, "scope_key"), permit_id: reqSqlStr(r, "permit_id"), audit_meta_json: optSqlStr(r, "audit_meta_json"),
+    input_json: reqSqlStr(r, "input_json"), pre_state_json: optSqlStr(r, "pre_state_json"), prefetched_json: optSqlStr(r, "prefetched_json"),
+    ctx_ts: reqSqlNum(r, "ctx_ts"), outcome, duration_ms: reqSqlNum(r, "duration_ms"), attempts: reqSqlNum(r, "attempts"),
+    budget_spent: reqSqlNum(r, "budget_spent"), error_code: optSqlStr(r, "error_code"), state_diff_json: optSqlStr(r, "state_diff_json"),
+    effects_json: reqSqlStr(r, "effects_json"), logs_json: reqSqlStr(r, "logs_json"), ingest_ts: reqSqlNum(r, "ingest_ts"),
+  };
+};
+const activeRegistryJson = (db: Database): string | null => {
+  const row = db.query("SELECT b.registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1").get();
+  return row === null ? null : optSqlStr(asSqlRecord(row), "registry_json");
+};
+const countQuery = (db: Database, sql: string, ...params: (string | number)[]): number =>
+  reqSqlNum(asSqlRecord(db.query(sql).get(...params)), "cnt");
+const insertJournal = (db: Database, row: Omit<JournalRow, "seq">): void => {
+  db.run(
+    "INSERT OR IGNORE INTO journal (turn_id, signal_id, corr_id, target, cell_type, partition_key, scope_key, permit_id, audit_meta_json, input_json, pre_state_json, prefetched_json, ctx_ts, outcome, duration_ms, attempts, budget_spent, error_code, state_diff_json, effects_json, logs_json, ingest_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
+    [row.turn_id, row.signal_id, row.corr_id, row.target, row.cell_type, row.partition_key, row.scope_key, row.permit_id, row.audit_meta_json, row.input_json, row.pre_state_json, row.prefetched_json, row.ctx_ts, row.outcome, row.duration_ms, row.attempts, row.budget_spent, row.error_code, row.state_diff_json, row.effects_json, row.logs_json, row.ingest_ts],
+  );
+};
+const insertSignal = (db: Database, s: Omit<SignalRow, "attempts" | "leased_until">): void => {
+  db.run(
+    "INSERT OR IGNORE INTO signals (id, target, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, reply_to, cancel_key, deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)",
+    [s.id, s.target, s.payload_ref, s.permit_id, s.root_id, s.scope_key, s.corr_id, s.causation_id, s.reply_to, s.cancel_key, s.deliver_at, s.idempotency_key, s.priority, s.schema_ver, s.precondition_json, s.taint, s.status, s.audit_meta_json ?? null],
+  );
+};
+const enqueueReply = (db: Database, outboxId: string, scopeKey: string, replyTo: string, signalId: string, reply: IoReply, dedupPrefix: string): void => {
+  const src = db.query("SELECT permit_id, root_id, corr_id, priority, schema_ver FROM signals WHERE id = ? LIMIT 1").get(signalId);
+  const s = src !== null ? asSqlRecord(src) : null;
+  insertSignal(db, {
+    id: `${dedupPrefix}_${outboxId}`,
+    target: replyTo,
+    payload_ref: canonicalizeJcs(assertStrictJcs(reply)),
+    permit_id: s !== null ? reqSqlStr(s, "permit_id") : "",
+    root_id: s !== null ? reqSqlStr(s, "root_id") : "",
+    scope_key: scopeKey,
+    corr_id: s !== null ? reqSqlStr(s, "corr_id") : outboxId,
+    causation_id: signalId,
+    reply_to: null,
+    cancel_key: null,
+    deliver_at: Date.now(),
+    idempotency_key: `${dedupPrefix}:${outboxId}`,
+    priority: s !== null ? (reqSqlStr(s, "priority") as SignalRow["priority"]) : "WORK",
+    schema_ver: s !== null ? reqSqlNum(s, "schema_ver") : 1,
+    precondition_json: null,
+    taint: "untrusted",
+    status: "queued",
+    audit_meta_json: null,
+  });
+};
 
 export function insertAdmittedSignalAdapter(
-  _store: EngineStoreHandle,
-  _input: AdmissionEmitInput,
-  _resolvedTarget: string,
-  _auditPayload: JcsValue,
-  _idempotencyKey: string,
+  store: EngineStoreHandle,
+  input: AdmissionEmitInput,
+  resolvedTarget: string,
+  auditPayload: JcsValue,
+  idempotencyKey: string,
 ): AdmissionEmitResult {
-  throw new UnimplementedError("sqlite.insertAdmittedSignal");
+  return inImmediateTxn(store, (db) => {
+    const dup = db.query("SELECT id, corr_id FROM signals WHERE scope_key = ? AND target = ? AND idempotency_key = ? LIMIT 1").get(input.scopeKey, resolvedTarget, idempotencyKey);
+    if (dup !== null) {
+      const d = asSqlRecord(dup);
+      return { signal_id: reqSqlStr(d, "id"), corr_id: reqSqlStr(d, "corr_id"), state_modified: false, deduplicated: true };
+    }
+    const pRow = db.query("SELECT root_id FROM permits WHERE id = ? LIMIT 1").get(input.permitId);
+    const rootId = pRow !== null ? reqSqlStr(asSqlRecord(pRow), "root_id") : input.permitId;
+    const regRaw = activeRegistryJson(db);
+    const reg = regRaw !== null ? parseRegistryJsonCore(regRaw) : null;
+    const cellId = parseTargetPrefix(resolvedTarget).cellId;
+    const schemaVer = reg?.cells[cellId]?.schema_ver ?? 1;
+    const corrId = input.corrId ?? input.signalId;
+    insertSignal(db, {
+      id: input.signalId,
+      target: resolvedTarget,
+      payload_ref: canonicalizeJcs(auditPayload),
+      permit_id: input.permitId,
+      root_id: rootId,
+      scope_key: input.scopeKey,
+      corr_id: corrId,
+      causation_id: null,
+      reply_to: null,
+      cancel_key: null,
+      deliver_at: Date.now(),
+      idempotency_key: idempotencyKey,
+      priority: input.priority ?? "WORK",
+      schema_ver: schemaVer,
+      precondition_json: input.precondition !== undefined ? canonicalizeJcs(assertStrictJcs(input.precondition)) : null,
+      taint: input.taint,
+      status: "queued",
+      audit_meta_json: input.auditMetaJson ?? null,
+    });
+    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
+    return { signal_id: input.signalId, corr_id: corrId, state_modified: true, deduplicated: false };
+  });
 }
 
 export function readAdmissionRowsAdapter(
-  _store: EngineStoreHandle,
-  _cellType: string,
-  _partitionKey: string,
-  _scopeKey: string,
-  _permitId: string,
-  _corrId?: string,
+  store: EngineStoreHandle,
+  cellType: string,
+  partitionKey: string,
+  scopeKey: string,
+  permitId: string,
+  corrId?: string,
 ): RawAdmissionRows {
-  throw new UnimplementedError("sqlite.readAdmissionRows");
+  return withRoDb(store, (db) => {
+    const pRow = db.query("SELECT * FROM permits WHERE id = ? LIMIT 1").get(permitId);
+    const cRow = cellType.length > 0
+      ? db.query("SELECT state_epoch FROM cells WHERE cell_type = ? AND scope_key = ? AND partition_key = ? AND deleted_at IS NULL LIMIT 1").get(cellType, scopeKey, partitionKey)
+      : null;
+    return {
+      permit: pRow === null ? null : decodePermit(pRow),
+      liveEpoch: cRow === null ? 0 : reqSqlNum(asSqlRecord(cRow), "state_epoch"),
+      corrTurnCount: corrId !== undefined ? countQuery(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", corrId) : 0,
+      queueFull: countQuery(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status IN ('queued','leased')") >= QUEUE_MAX_ITEMS,
+      registryJson: activeRegistryJson(db),
+    };
+  });
 }
 
-export function readTurnRowsAdapter(_store: EngineStoreHandle, _signal: SignalRow): RawTurnRows {
-  throw new UnimplementedError("sqlite.readTurnRows");
+export function readTurnRowsAdapter(store: EngineStoreHandle, signal: SignalRow): RawTurnRows {
+  return withRoDb(store, (db) => {
+    const parsed = parseTargetPrefix(signal.target);
+    const pk = parsed.partitionKey ?? "";
+    const cRow = parsed.kind === "cell"
+      ? db.query("SELECT * FROM cells WHERE cell_type = ? AND scope_key = ? AND (partition_key = ? OR (? = '' AND partition_key = '_singleton')) AND deleted_at IS NULL LIMIT 1").get(parsed.cellId, signal.scope_key, pk, pk)
+      : null;
+    const pRow = db.query("SELECT * FROM permits WHERE id = ? LIMIT 1").get(signal.permit_id);
+    const rootRow = signal.root_id !== signal.permit_id ? db.query("SELECT * FROM permits WHERE id = ? LIMIT 1").get(signal.root_id) : null;
+    return {
+      cell: cRow === null ? null : decodeCell(cRow),
+      permit: pRow === null ? null : decodePermit(pRow),
+      rootPermit: rootRow === null ? null : decodePermit(rootRow),
+      corrTurnCount: countQuery(db, "SELECT COUNT(*) AS cnt FROM journal WHERE corr_id = ?", signal.corr_id),
+      registryJson: activeRegistryJson(db),
+    };
+  });
 }
 
-export function claimNextSignalsAdapter(_store: EngineStoreHandle, _leaseUntil: number, _limit: number): readonly SignalRow[] {
-  throw new UnimplementedError("sqlite.claimSignals");
+export function claimNextSignalsAdapter(store: EngineStoreHandle, leaseUntil: number, limit: number): readonly SignalRow[] {
+  return inImmediateTxn(store, (db) => {
+    const locked = reqSqlNum(asSqlRecord(db.query("SELECT cutover_locked FROM runtime_meta WHERE id = 1").get()), "cutover_locked");
+    if (locked !== 0) return [];
+    const busy = new Set<string>(
+      db.query("SELECT scope_key, target FROM signals WHERE status = 'leased'").all().map((row) => {
+        const r = asSqlRecord(row);
+        return partKeyOf(reqSqlStr(r, "scope_key"), reqSqlStr(r, "target"));
+      }),
+    );
+    const candidates = db.query(
+      "SELECT * FROM signals WHERE status = 'queued' AND deliver_at <= ? ORDER BY CASE priority WHEN 'CONTROL' THEN 0 WHEN 'OPS' THEN 1 ELSE 2 END ASC, deliver_at ASC, id ASC LIMIT ?",
+    ).all(Date.now(), Math.max(limit * 4, 16)).map(decodeSignal);
+    const claimed: SignalRow[] = [];
+    for (const sig of candidates) {
+      if (claimed.length >= limit) break;
+      const pk = partKeyOf(sig.scope_key, sig.target);
+      if (busy.has(pk)) continue;
+      const res = db.run("UPDATE signals SET status = 'leased', leased_until = ?, attempts = attempts + 1 WHERE id = ? AND status = 'queued'", [leaseUntil, sig.id]);
+      if (res.changes === 1) {
+        busy.add(pk);
+        claimed.push({ ...sig, status: "leased", leased_until: leaseUntil, attempts: sig.attempts + 1 });
+      }
+    }
+    return claimed;
+  });
 }
 
-export function preDebitPermitBudgetAdapter(_store: EngineStoreHandle, _permitId: string, _units: number): void {
-  throw new UnimplementedError("sqlite.preDebitPermitBudget");
+export function preDebitPermitBudgetAdapter(store: EngineStoreHandle, permitId: string, units: number): void {
+  inImmediateTxn(store, (db) => {
+    const res = db.run("UPDATE permits SET turn_budget = turn_budget - ? WHERE id = ? AND turn_budget >= ?", [units, permitId, units]);
+    if (res.changes === 0) throw createCapcliError("E_BUDGET_EXHAUSTED", `permit ${permitId} budget exhausted`, "caller");
+  });
 }
 
-export function stageIoProbeOutboxAdapter(_store: EngineStoreHandle, _signal: SignalRow): DispatchCycleResult {
-  throw new UnimplementedError("sqlite.stageIoProbeOutbox");
+export function stageIoProbeOutboxAdapter(store: EngineStoreHandle, signal: SignalRow): DispatchCycleResult {
+  return inImmediateTxn(store, (db) => {
+    const parsed = parseSignalTarget(signal.target);
+    if (parsed.kind !== "io" || parsed.resourceId === undefined || parsed.op === undefined) {
+      throw createCapcliError("E_CONTRACT_VIOLATION", `invalid io probe target ${signal.target}`, "caller");
+    }
+    const now = Date.now();
+    db.run("UPDATE signals SET status = 'committed', leased_until = NULL WHERE id = ?", [signal.id]);
+    db.run(
+      "INSERT OR IGNORE INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, 0, 'pending', ?)",
+      [`io_${signal.id}`, signal.id, signal.permit_id, parsed.resourceId, parsed.op, signal.scope_key, signal.payload_ref, signal.idempotency_key, now, now],
+    );
+    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
+    return { claimed: 1, committed: 1, failed: 0 };
+  });
 }
 
-export function commitTurnPlanAdapter(_store: EngineStoreHandle, _plan: TurnCommitPlan): DispatchCycleResult {
-  throw new UnimplementedError("sqlite.commitSignalTurn");
+export function commitTurnPlanAdapter(store: EngineStoreHandle, plan: TurnCommitPlan): DispatchCycleResult {
+  return inImmediateTxn(store, (db) => {
+    const claimed = db.run("UPDATE signals SET status = ?, leased_until = NULL WHERE id = ? AND status = 'leased'", [plan.terminalStatus, plan.signalId]);
+    if (claimed.changes === 0) return { claimed: 0, committed: 0, failed: 0 };
+    if (plan.cellWrite !== null) {
+      const cw = plan.cellWrite;
+      if (cw.mode === "delete") {
+        db.run("UPDATE cells SET deleted_at = ?, status = 'deleted', state_epoch = ?, last_ts = ? WHERE cell_type = ? AND scope_key = ? AND partition_key = ?", [cw.lastTs, cw.nextEpoch, cw.lastTs, cw.cellType, cw.scopeKey, cw.partitionKey]);
+      } else {
+        db.run(
+          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, NULL, NULL, ?) ON CONFLICT(cell_type, scope_key, partition_key) DO UPDATE SET schema_ver=excluded.schema_ver, state_epoch=excluded.state_epoch, taint=excluded.taint, json_state=excluded.json_state, status='active', deleted_at=NULL, last_ts=excluded.last_ts",
+          [cw.cellType, cw.scopeKey, cw.partitionKey, cw.schemaVer, cw.nextEpoch, cw.nextTaint, cw.nextJsonState ?? "null", cw.lastTs],
+        );
+      }
+    }
+    for (const c of plan.cancelMatches) {
+      const col = c.matchKind === "cancel_key" ? "cancel_key" : "corr_id";
+      db.run(`UPDATE signals SET status = 'cancelled' WHERE scope_key = ? AND ${col} = ? AND status = 'queued'`, [plan.journalRow.scope_key, c.matchValue]);
+    }
+    for (const child of plan.childSignals) insertSignal(db, child);
+    for (const item of plan.ioOutboxItems) {
+      db.run(
+        "INSERT OR IGNORE INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?)",
+        [item.id, item.signal_id, plan.journalRow.permit_id, item.resource_id, item.op, item.scope_key, item.req_json, item.reply_to, item.idempotency_key, item.deliver_at, plan.journalRow.ingest_ts],
+      );
+    }
+    if (plan.dedupKeyWrite !== undefined) {
+      const d = plan.dedupKeyWrite;
+      db.run("INSERT OR IGNORE INTO dedup_keys (cell_type, scope_key, partition_key, idempotency_key, signal_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)", [d.cellType, d.scopeKey, d.partitionKey, d.idempotencyKey, d.signalId, d.expiresAt]);
+    }
+    insertJournal(db, plan.journalRow);
+    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
+    return { claimed: 1, committed: plan.terminalStatus === "committed" ? 1 : 0, failed: plan.terminalStatus === "dlq" ? 1 : 0 };
+  });
 }
 
-export function commitTurnFaultPlanAdapter(_store: EngineStoreHandle, _plan: TurnFaultPlan): DispatchCycleResult {
-  throw new UnimplementedError("sqlite.recordSignalFault");
+export function commitTurnFaultPlanAdapter(store: EngineStoreHandle, plan: TurnFaultPlan): DispatchCycleResult {
+  return inImmediateTxn(store, (db) => {
+    db.run("UPDATE signals SET status = ?, deliver_at = ?, leased_until = NULL WHERE id = ?", [plan.nextSignalStatus, plan.nextDeliverAt, plan.signalId]);
+    if (plan.quarantineCell !== null) {
+      const q = plan.quarantineCell;
+      db.run("UPDATE cells SET status = 'quarantined', paused_until = ? WHERE cell_type = ? AND scope_key = ? AND partition_key = ?", [plan.journalRow.ingest_ts, q.cellType, q.scopeKey, q.partitionKey]);
+    }
+    if (plan.revokePermitId !== null) {
+      db.run("UPDATE permits SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [plan.journalRow.ingest_ts, plan.revokePermitId]);
+      db.run("UPDATE signals SET status = 'cancelled_revoked' WHERE permit_id = ? AND status = 'queued'", [plan.revokePermitId]);
+    }
+    insertJournal(db, plan.journalRow);
+    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
+    return { claimed: 1, committed: 0, failed: 1 };
+  });
 }
 
-export function insertDeniedJournalAdapter(_store: EngineStoreHandle, _row: Omit<JournalRow, "seq">): void {
-  throw new UnimplementedError("sqlite.insertDeniedJournal");
+export function insertDeniedJournalAdapter(store: EngineStoreHandle, row: Omit<JournalRow, "seq">): void {
+  inImmediateTxn(store, (db) => insertJournal(db, row));
 }
 
-export function readJournalByCorrAdapter(_store: EngineStoreHandle, _corrId: string): readonly JournalRow[] {
-  throw new UnimplementedError("sqlite.readJournalByCorr");
+export function readJournalByCorrAdapter(store: EngineStoreHandle, corrId: string): readonly JournalRow[] {
+  return withRoDb(store, (db) => db.query("SELECT * FROM journal WHERE corr_id = ? ORDER BY seq ASC").all(corrId).map(decodeJournal));
 }
 
-export function reclaimExpiredLeasesAdapter(_store: EngineStoreHandle, _nowMs: number): number {
-  throw new UnimplementedError("sqlite.reclaimLeases");
+export function reclaimExpiredLeasesAdapter(store: EngineStoreHandle, nowMs: number): number {
+  return inImmediateTxn(store, (db) => {
+    let reclaimed = db.run("UPDATE signals SET status = 'queued', leased_until = NULL WHERE status = 'leased' AND leased_until IS NOT NULL AND leased_until <= ?", [nowMs]).changes;
+    const stuckIo = db.query("SELECT id, resource_id, op FROM io_outbox WHERE status = 'in_flight' AND leased_until IS NOT NULL AND leased_until <= ?").all(nowMs);
+    if (stuckIo.length > 0) {
+      const regRaw = activeRegistryJson(db);
+      const reg = regRaw !== null ? parseRegistryJsonCore(regRaw) : null;
+      for (const row of stuckIo) {
+        const r = asSqlRecord(row);
+        const delivery = reg?.resources[reqSqlStr(r, "resource_id")]?.operations[reqSqlStr(r, "op")]?.delivery;
+        reclaimed += delivery === "at_most_once"
+          ? db.run("UPDATE io_outbox SET status = 'ambiguous', error_code = 'E_IO_AMBIGUOUS', leased_until = NULL WHERE id = ?", [reqSqlStr(r, "id")]).changes
+          : db.run("UPDATE io_outbox SET status = 'pending', leased_until = NULL WHERE id = ?", [reqSqlStr(r, "id")]).changes;
+      }
+    }
+    return reclaimed;
+  });
 }
 
-export function replayDlqSignalAdapter(_store: EngineStoreHandle, _signalId: string, _dryRun: boolean): AdmissionEmitResult {
-  throw new UnimplementedError("sqlite.replayDlq");
+export function replayDlqSignalAdapter(store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult {
+  return inImmediateTxn(store, (db) => {
+    const row = db.query("SELECT id, corr_id FROM signals WHERE status = 'dlq' AND (id = ? OR target = ?) ORDER BY deliver_at DESC LIMIT 1").get(signalId, signalId);
+    if (row === null) throw createCapcliError("E_CONTRACT_VIOLATION", `dlq signal not found ${signalId}`, "caller");
+    const r = asSqlRecord(row);
+    const id = reqSqlStr(r, "id");
+    if (!dryRun) {
+      db.run("UPDATE signals SET status = 'queued', attempts = 0, leased_until = NULL, deliver_at = ? WHERE id = ? AND status = 'dlq'", [Date.now(), id]);
+      db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
+    }
+    return { signal_id: id, corr_id: reqSqlStr(r, "corr_id"), state_modified: !dryRun, deduplicated: false };
+  });
 }
 
-export function cancelSignalAdapter(_store: EngineStoreHandle, _cancelKey: string, _scopeKey: string): number {
-  throw new UnimplementedError("sqlite.cancelSignal");
+export function cancelSignalAdapter(store: EngineStoreHandle, cancelKey: string, scopeKey: string): number {
+  return inImmediateTxn(store, (db) =>
+    db.run("UPDATE signals SET status = 'cancelled' WHERE cancel_key = ? AND (? = '*' OR scope_key = ?) AND status = 'queued'", [cancelKey, scopeKey, scopeKey]).changes,
+  );
 }
 
-export function readWaitSignalStatusAdapter(_store: EngineStoreHandle, _corrId: string, _timeoutMs: number): Promise<WaitStatus> {
-  throw new UnimplementedError("sqlite.waitCorrSettled");
+export async function readWaitSignalStatusAdapter(store: EngineStoreHandle, corrId: string, timeoutMs: number): Promise<WaitStatus> {
+  const deadline = Date.now() + timeoutMs;
+  for (;;) {
+    const rows = withRoDb(store, (db) => db.query("SELECT status, deliver_at FROM signals WHERE corr_id = ?").all(corrId).map(asSqlRecord));
+    if (rows.length === 0) return "settled";
+    if (rows.some((r) => reqSqlStr(r, "status") === "ambiguous")) return "parked_gate";
+    if (rows.every((r) => TERMINAL_SIGNAL_STATUSES.has(reqSqlStr(r, "status")))) return "settled";
+    const now = Date.now();
+    if (!rows.some((r) => reqSqlStr(r, "status") === "leased") && rows.filter((r) => reqSqlStr(r, "status") === "queued").every((r) => reqSqlNum(r, "deliver_at") > now + 250)) {
+      return "parked_backoff";
+    }
+    if (now >= deadline) return "timeout";
+    await Bun.sleep(25);
+  }
 }
 
-export function claimPendingIoOutboxIdsAdapter(_store: EngineStoreHandle, _nowMs: number, _limit: number): readonly string[] {
-  throw new UnimplementedError("sqlite.claimPendingIoOutboxIds");
+export function claimPendingIoOutboxIdsAdapter(store: EngineStoreHandle, nowMs: number, limit: number): readonly string[] {
+  return inImmediateTxn(store, (db) => {
+    const ids = db.query("SELECT id FROM io_outbox WHERE status = 'pending' AND deliver_at <= ? ORDER BY deliver_at ASC, id ASC LIMIT ?").all(nowMs, limit).map((r) => reqSqlStr(asSqlRecord(r), "id"));
+    const claimed: string[] = [];
+    for (const id of ids) {
+      const res = db.run("UPDATE io_outbox SET status = 'in_flight', attempts = attempts + 1, leased_until = ? WHERE id = ? AND status = 'pending'", [nowMs + IO_LEASE_MS, id]);
+      if (res.changes === 1) claimed.push(id);
+    }
+    return claimed;
+  });
 }
 
-export function readIoOutboxItemAdapter(_store: EngineStoreHandle, _outboxId: string): IoOutboxQuotaRecord {
-  throw new UnimplementedError("sqlite.readIoOutbox");
+export function readIoOutboxItemAdapter(store: EngineStoreHandle, outboxId: string): IoOutboxQuotaRecord {
+  return withRoDb(store, (db) => {
+    const raw = db.query("SELECT * FROM io_outbox WHERE id = ? LIMIT 1").get(outboxId);
+    if (raw === null) throw createCapcliError("E_CONTRACT_VIOLATION", `io_outbox ${outboxId} not found`, "engine");
+    const r = asSqlRecord(raw);
+    const resourceId = reqSqlStr(r, "resource_id");
+    const signalId = reqSqlStr(r, "signal_id");
+    const storedPermit = optSqlStr(r, "permit_id") ?? "";
+    const sigPermitRow = storedPermit.length === 0 ? db.query("SELECT permit_id FROM signals WHERE id = ? LIMIT 1").get(signalId) : null;
+    const now = Date.now();
+    return {
+      row: {
+        id: reqSqlStr(r, "id"), signal_id: signalId, resource_id: resourceId, op: reqSqlStr(r, "op"),
+        scope_key: reqSqlStr(r, "scope_key"), req_json: reqSqlStr(r, "req_json"), reply_to: reqSqlStr(r, "reply_to"),
+        idempotency_key: reqSqlStr(r, "idempotency_key"), deliver_at: reqSqlNum(r, "deliver_at"),
+        attempts: reqSqlNum(r, "attempts"), status: reqSqlStr(r, "status") as IoOutboxStatus,
+      },
+      permitId: storedPermit.length > 0 ? storedPermit : sigPermitRow !== null ? reqSqlStr(asSqlRecord(sigPermitRow), "permit_id") : "",
+      minCount: countQuery(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND created_at >= ?", resourceId, now - 60_000),
+      monthCount: countQuery(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE resource_id = ? AND created_at >= ?", resourceId, now - 30 * DAY_MS),
+    };
+  });
 }
 
-export function markIoOutboxResultAdapter(_store: EngineStoreHandle, _outboxId: string, _result: IoExecutionResult): void {
-  throw new UnimplementedError("sqlite.markIoResult");
+export function markIoOutboxResultAdapter(store: EngineStoreHandle, outboxId: string, result: IoExecutionResult): void {
+  inImmediateTxn(store, (db) => {
+    const raw = db.query("SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? LIMIT 1").get(outboxId);
+    if (raw === null) return;
+    const r = asSqlRecord(raw);
+    const nextStatus = result.status === "retry" ? "pending" : result.status;
+    db.run("UPDATE io_outbox SET status = ?, deliver_at = COALESCE(?, deliver_at), leased_until = NULL, http_status = ?, error_code = ? WHERE id = ?", [
+      nextStatus, result.next_deliver_at ?? null, result.http_status ?? null, result.error_code ?? null, outboxId,
+    ]);
+    const replyTo = reqSqlStr(r, "reply_to");
+    if (result.status !== "retry" && replyTo.length > 0) {
+      enqueueReply(db, outboxId, reqSqlStr(r, "scope_key"), replyTo, reqSqlStr(r, "signal_id"), result.reply_payload ?? { ok: result.status === "done" }, "ioreply");
+    }
+    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
+  });
 }
 
-export function reconcileAmbiguousIoAdapter(_store: EngineStoreHandle, _input: ReconcileIoInput, _normalizedReply: IoReply): boolean {
-  throw new UnimplementedError("sqlite.reconcileIo");
+export function reconcileAmbiguousIoAdapter(store: EngineStoreHandle, input: ReconcileIoInput, normalizedReply: IoReply): boolean {
+  return inImmediateTxn(store, (db) => {
+    const raw = db.query("SELECT signal_id, scope_key, reply_to FROM io_outbox WHERE id = ? AND status = 'ambiguous' LIMIT 1").get(input.ioId);
+    if (raw === null) return false;
+    const r = asSqlRecord(raw);
+    db.run("UPDATE io_outbox SET status = ?, leased_until = NULL WHERE id = ? AND status = 'ambiguous'", [input.resolution === "ok" ? "done" : "failed", input.ioId]);
+    const replyTo = reqSqlStr(r, "reply_to");
+    if (replyTo.length > 0) enqueueReply(db, input.ioId, reqSqlStr(r, "scope_key"), replyTo, reqSqlStr(r, "signal_id"), normalizedReply, "reconcile");
+    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
+    return true;
+  });
 }
 
 export function executeReadonlyViewQueryAdapter(
-  _store: EngineStoreHandle,
-  _sql: string,
-  _params: JcsObject,
-  _limit: number,
-  _afterKey?: string,
-  _cutKey?: string,
+  store: EngineStoreHandle,
+  sql: string,
+  params: JcsObject,
+  limit: number,
+  afterKey?: string,
+  cutKey?: string,
 ): ReadonlyViewRows {
-  throw new UnimplementedError("sqlite.queryViewRo");
+  return withRoDb(store, (db) => {
+    const readEpoch = reqSqlNum(asSqlRecord(db.query("SELECT write_seq FROM runtime_meta WHERE id = 1").get()), "write_seq");
+    const binds: Record<string, string | number | boolean | null> = {};
+    for (const m of sql.matchAll(/:([a-zA-Z_][a-zA-Z0-9_]*)/g)) {
+      const name = m[1];
+      if (name === undefined || Object.hasOwn(binds, `:${name}`)) continue;
+      if (name === "cursor") binds[`:${name}`] = afterKey ?? null;
+      else if (name === "limit") binds[`:${name}`] = limit + 1;
+      else if (name === "cut_key") binds[`:${name}`] = cutKey ?? null;
+      else {
+        const v = params[name];
+        binds[`:${name}`] = v === undefined ? null : (v as string | number | boolean | null);
+      }
+    }
+    const items = db.query(sql).all(binds).map((row) => asSqlRecord(row) as JcsObject);
+    return { items, readEpoch, staleSnapshot: false };
+  });
 }
 
-export function readPrometheusSnapshotAdapter(_store: EngineStoreHandle): PrometheusSnapshot {
-  throw new UnimplementedError("sqlite.readMetrics");
+export function readPrometheusSnapshotAdapter(store: EngineStoreHandle): PrometheusSnapshot {
+  const walPath = `${store.dbPath}-wal`;
+  return withRoDb(store, (db) => ({
+    quarantined_cells: countQuery(db, "SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL"),
+    dlq_depth: countQuery(db, "SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'"),
+    ambiguous_io: countQuery(db, "SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'"),
+    wal_bytes: existsSync(walPath) ? statSync(walPath).size : 0,
+    free_disk_pct: readFreeDiskPctAdapter(store.dbPath),
+    secret_leaks: countQuery(db, "SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'"),
+  }));
 }
 
-export function readColdJournalRowsAdapter(_store: EngineStoreHandle, _cutoffTs: number): readonly JournalRow[] {
-  throw new UnimplementedError("sqlite.readColdJournalRows");
+export function readColdJournalRowsAdapter(store: EngineStoreHandle, cutoffTs: number): readonly JournalRow[] {
+  const hotCutoff = cutoffTs - DEFAULT_SYSTEM_LIMITS.max_journal_hot_days * DAY_MS;
+  return withRoDb(store, (db) => db.query("SELECT * FROM journal WHERE ingest_ts < ? ORDER BY seq ASC LIMIT 1000").all(hotCutoff).map(decodeJournal));
 }
 
-export function deleteArchivedJournalRowsAdapter(_store: EngineStoreHandle, _maxSeq: number): number {
-  throw new UnimplementedError("sqlite.deleteArchivedJournalRows");
+export function deleteArchivedJournalRowsAdapter(store: EngineStoreHandle, maxSeq: number): number {
+  return inImmediateTxn(store, (db) => db.run("DELETE FROM journal WHERE seq <= ?", [maxSeq]).changes);
 }
 
-export function sweepLifecycleRowsAdapter(_store: EngineStoreHandle, _nowMs: number): Omit<LifecycleSweepResult, "archivedJournalRows"> {
-  throw new UnimplementedError("sqlite.lifecycleSweep");
+export function sweepLifecycleRowsAdapter(store: EngineStoreHandle, nowMs: number): Omit<LifecycleSweepResult, "archivedJournalRows"> {
+  return inImmediateTxn(store, (db) => {
+    db.run("DELETE FROM dedup_keys WHERE expires_at <= ?", [nowMs]);
+    const tombstonesDeleted = db.run("DELETE FROM cells WHERE deleted_at IS NOT NULL AND deleted_at <= ?", [nowMs - FROZEN_LIMITS.TOMBSTONE_GRACE_MS]).changes;
+    const blobsDeleted = db.run("DELETE FROM blobs WHERE created_at <= ? AND sha256 NOT IN (SELECT sha256 FROM blob_refs)", [nowMs - FROZEN_LIMITS.BLOB_GC_GRACE_MS]).changes;
+    return { tombstonesDeleted, blobsDeleted };
+  });
 }
 
-export function vacuumBackupAdapter(_store: EngineStoreHandle, _destDir: string): SnapshotBackupResult {
-  throw new UnimplementedError("sqlite.vacuumBackup");
+export function vacuumBackupAdapter(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
+  mkdirSync(destDir, { recursive: true, mode: 0o700 });
+  const snapshotId = `snap_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
+  const filePath = resolve(destDir, `${snapshotId}.db`);
+  withRwDb(store, (db) => db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`));
+  return { snapshotId, filePath };
 }
 
-export function restoreSnapshotFileAdapter(_dbPath: string, _snapshotPath: string): void {
-  throw new UnimplementedError("sqlite.restoreSnapshot");
+export function restoreSnapshotFileAdapter(dbPath: string, snapshotPath: string): void {
+  if (!existsSync(snapshotPath)) throw createCapcliError("E_CONTRACT_VIOLATION", `snapshot not found ${snapshotPath}`, "caller");
+  const { Database: SqliteDb } = require("bun:sqlite") as { readonly Database: typeof Database };
+  const check = new SqliteDb(snapshotPath, { readonly: true });
+  try {
+    const row = check.query("PRAGMA integrity_check").get();
+    if (reqSqlStr(asSqlRecord(row), "integrity_check") !== "ok") throw createCapcliError("E_SCHEMA_DRIFT", "snapshot failed integrity_check", "caller");
+  } finally { check.close(); }
+  const tmp = `${dbPath}.restore.${crypto.randomUUID()}.tmp`;
+  copyFileSync(snapshotPath, tmp);
+  for (const suffix of ["-wal", "-shm"]) {
+    try { unlinkSync(`${dbPath}${suffix}`); } catch (err) {
+      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
+    }
+  }
+  renameSync(tmp, dbPath);
 }
 
-export function readAttentionSnapshotAdapter(_store: EngineStoreHandle, _scopeKey: string): AttentionSnapshot {
-  throw new UnimplementedError("sqlite.readAttentionSnapshot");
+export function readAttentionSnapshotAdapter(store: EngineStoreHandle, scopeKey: string): AttentionSnapshot {
+  const scoped = scopeKey !== "*";
+  const sc = scoped ? " AND scope_key = ?" : "";
+  const p = scoped ? [scopeKey] : [];
+  return withRoDb(store, (db) => ({
+    quarantined: countQuery(db, `SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL${sc}`, ...p),
+    dlq: countQuery(db, `SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'${sc}`, ...p),
+    ambiguousIo: countQuery(db, `SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'${sc}`, ...p),
+    awaitingApproval: countQuery(db, `SELECT COUNT(*) AS cnt FROM cells WHERE deleted_at IS NULL AND status = 'active' AND json_extract(json_state, '$.status') = 'awaiting_approval'${sc}`, ...p),
+  }));
 }
```

```diff
--- a/packages/engine/src/http.adapter.ts
+++ b/packages/engine/src/http.adapter.ts
@@ -1,19 +1,105 @@
-import { UnimplementedError, type WebhookIngressInput, type WebhookIngressResult, type WebhookServerHandle } from "@capcli/protocol";
+import { lookup } from "node:dns/promises";
+import {
+  DEFAULT_SYSTEM_LIMITS,
+  type WebhookIngressInput,
+  type WebhookIngressResult,
+  type WebhookServerHandle,
+  concatBytes,
+  createCapcliError,
+} from "@capcli/protocol";
 import type { HttpTransportResponse } from "./driver.types";
+import { assertSafeEgressHostCore, assertSafeIpLiteralCore } from "./io.core";
 
-export function executeHardenedFetchAdapter(
-  _url: string,
-  _method: string,
-  _headers: Readonly<Record<string, string>>,
-  _body?: string,
+const FETCH_TIMEOUT_MS = 15_000;
+const MAX_REDIRECTS = 3;
+const MAX_RES_BYTES = DEFAULT_SYSTEM_LIMITS.max_call_egress_bytes;
+const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
+
+const verifyResolvedHost = async (urlStr: string): Promise<URL> => {
+  assertSafeEgressHostCore(urlStr);
+  const u = new URL(urlStr);
+  const addrs = await lookup(u.hostname, { all: true, verbatim: true });
+  if (addrs.length === 0) throw createCapcliError("E_IO_UPSTREAM", `dns empty for ${u.hostname}`, "engine");
+  for (const a of addrs) assertSafeIpLiteralCore(a.address);
+  return u;
+};
+const readStreamCapped = async (
+  body: ReadableStream<Uint8Array> | null,
+  limit: number,
+): Promise<{ readonly text: string; readonly overflow: boolean }> => {
+  if (body === null) return { text: "", overflow: false };
+  const reader = body.getReader();
+  const chunks: Uint8Array[] = [];
+  let total = 0;
+  for (;;) {
+    const { done, value } = await reader.read();
+    if (done) break;
+    total += value.byteLength;
+    if (total > limit) {
+      await reader.cancel().catch(() => undefined);
+      return { text: "", overflow: true };
+    }
+    chunks.push(value);
+  }
+  return { text: new TextDecoder().decode(concatBytes(chunks)), overflow: false };
+};
+const parseBindAddr = (addr: string): { readonly hostname: string; readonly port: number } => {
+  const u = new URL(addr.includes("://") ? addr : addr.startsWith(":") ? `http://127.0.0.1${addr}` : `http://${addr}`);
+  const port = Number(u.port);
+  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid webhook addr ${addr}`);
+  return { hostname: u.hostname.replace(/^\[|\]$/g, ""), port };
+};
+
+export async function executeHardenedFetchAdapter(
+  url: string,
+  method: string,
+  headers: Readonly<Record<string, string>>,
+  body?: string,
 ): Promise<HttpTransportResponse> {
-  throw new UnimplementedError("http.executeFetch");
+  let currUrl = url;
+  let currMethod = method.toUpperCase();
+  let currHeaders: Record<string, string> = { ...headers };
+  let currBody = body;
+  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
+    const parsed = await verifyResolvedHost(currUrl);
+    const res = await fetch(parsed.toString(), {
+      method: currMethod,
+      headers: currHeaders,
+      body: currMethod === "GET" || currMethod === "HEAD" ? undefined : currBody,
+      redirect: "manual",
+      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
+    });
+    if (REDIRECT_STATUSES.has(res.status)) {
+      const loc = res.headers.get("location");
+      await res.body?.cancel().catch(() => undefined);
+      if (loc === null || hop === MAX_REDIRECTS) throw createCapcliError("E_IO_SSRF", "blocked redirect", "caller");
+      const next = new URL(loc, parsed.toString());
+      if (next.origin !== parsed.origin) {
+        currHeaders = Object.fromEntries(Object.entries(currHeaders).filter(([k]) => k.toLowerCase() !== "authorization"));
+      }
+      if (res.status === 303) { currMethod = "GET"; currBody = undefined; }
+      currUrl = next.toString();
+      continue;
+    }
+    const read = await readStreamCapped(res.body, MAX_RES_BYTES);
+    if (read.overflow) throw createCapcliError("E_EGRESS_OVERFLOW", "upstream response exceeds limit", "engine");
+    const resHeaders: Record<string, string> = {};
+    res.headers.forEach((v, k) => { resHeaders[k.toLowerCase()] = v; });
+    return { status: res.status, headers: resHeaders, body: read.text };
+  }
+  throw createCapcliError("E_IO_SSRF", "redirect limit exceeded", "caller");
 }
 
 export function startBunWebhookServerAdapter(
-  _addr: string,
-  _onWebhook: (resourceId: string, input: WebhookIngressInput) => WebhookIngressResult,
-  _onMetrics: () => string,
+  addr: string,
+  onWebhook: (resourceId: string, input: WebhookIngressInput) => WebhookIngressResult,
+  onMetrics: () => string,
 ): Promise<WebhookServerHandle> {
-  throw new UnimplementedError("http.startWebhookServer");
+  const { hostname, port } = parseBindAddr(addr);
+  const server = Bun.serve({
+    hostname,
+    port,
+    fetch: async (req) => {
+      const { pathname } = new URL(req.url);
+      if (req.method === "GET" && pathname === "/metrics") {
+        return new Response(onMetrics(), { status: 200, headers: { "content-type": "text/plain; version=0.0.4" } });
+      }
+      if (req.method === "POST" && pathname.startsWith("/webhooks/")) {
+        const resourceId = pathname.slice(10);
+        if (resourceId.length === 0 || resourceId.includes("/")) return new Response("bad resource", { status: 400 });
+        const bodyRead = await readStreamCapped(req.body, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
+        if (bodyRead.overflow) return new Response("payload too large", { status: 413 });
+        const headers: Record<string, string> = {};
+        req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
+        const sourceIp = headers["x-forwarded-for"]?.split(",")[0]?.trim() ?? server.requestIP(req)?.address ?? "";
+        const out = onWebhook(resourceId, { headers, rawBody: bodyRead.text, sourceIp, nowMs: Date.now() });
+        return Response.json(out.signalId !== undefined ? { signal_id: out.signalId } : { status: out.httpStatus }, { status: out.httpStatus });
+      }
+      return new Response("not found", { status: 404 });
+    },
+  });
+  return Promise.resolve({ addr: `${server.hostname}:${server.port}`, stop: () => Promise.resolve(server.stop(true)) });
 }
```

```diff
--- a/packages/engine/src/s3.adapter.ts
+++ b/packages/engine/src/s3.adapter.ts
@@ -1,14 +1,91 @@
-import { UnimplementedError } from "@capcli/protocol";
+import { createCapcliError } from "@capcli/protocol";
 import type { S3GetObjectResult } from "./driver.types";
+import { sha256BytesAdapter } from "./fs-vault.adapter";
+import { type S3SigningCreds, signS3RequestCore } from "./mirror.core";
 
-export function s3PutObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>, _body: Uint8Array): Promise<string | null> {
-  throw new UnimplementedError("s3.putObject");
-}
+const S3_TIMEOUT_MS = 30_000;
+const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
+const unescXml = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos);/g, (_m, k: string) => XML_ENTITIES[k] ?? "");
+const amzNow = (): string => new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
+const readCreds = (): S3SigningCreds => {
+  const accessKeyId = process.env["AWS_ACCESS_KEY_ID"] ?? "";
+  const secretAccessKey = process.env["AWS_SECRET_ACCESS_KEY"] ?? "";
+  if (accessKeyId.length === 0 || secretAccessKey.length === 0) {
+    throw createCapcliError("E_MISSING_SECRET", "missing AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY", "caller");
+  }
+  return {
+    accessKeyId,
+    secretAccessKey,
+    sessionToken: process.env["AWS_SESSION_TOKEN"],
+    region: process.env["AWS_REGION"] ?? process.env["AWS_DEFAULT_REGION"] ?? "us-east-1",
+    amzDate: amzNow(),
+  };
+};
+const resolveS3Url = (rawUrl: string, region: string): { readonly httpUrl: string; readonly schemePrefix: string; readonly key: string } => {
+  if (!rawUrl.startsWith("s3://")) {
+    const u = new URL(rawUrl);
+    const key = u.pathname.replace(/^\/+/, "");
+    return { httpUrl: rawUrl, schemePrefix: `${u.origin}/`, key };
+  }
+  const rest = rawUrl.slice(5);
+  const slash = rest.indexOf("/");
+  const bucket = slash === -1 ? rest : rest.slice(0, slash);
+  const key = slash === -1 ? "" : rest.slice(slash + 1);
+  const custom = (process.env["AWS_ENDPOINT_URL_S3"] ?? process.env["S3_ENDPOINT"])?.replace(/\/+$/, "");
+  const httpUrl = custom !== undefined && custom.length > 0
+    ? `${custom}/${bucket}/${key}`
+    : `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
+  return { httpUrl, schemePrefix: `s3://${bucket}/`, key };
+};
+const assertS3Ok = (status: number, op: string): void => {
+  if (status === 412) throw createCapcliError("E_MIRROR_FENCED", `s3 ${op} precondition failed (412)`, "engine");
+  if (status < 200 || status >= 300) throw createCapcliError("E_MIRROR_IO", `s3 ${op} HTTP ${status}`, "engine");
+};
+const signedFetch = (method: string, httpUrl: string, headers: Readonly<Record<string, string>>, creds: S3SigningCreds, body?: Uint8Array): Promise<Response> => {
+  const payloadHash = body !== undefined && body.byteLength > 0 ? sha256BytesAdapter(body) : "";
+  const signed = signS3RequestCore(method, httpUrl, headers, payloadHash, creds);
+  return fetch(httpUrl, {
+    method,
+    headers: signed,
+    body: method === "GET" || method === "HEAD" ? undefined : body,
+    signal: AbortSignal.timeout(S3_TIMEOUT_MS),
+  });
+};
 
-export function s3GetObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>): Promise<S3GetObjectResult | null> {
-  throw new UnimplementedError("s3.getObject");
+export async function s3PutObjectAdapter(url: string, headers: Readonly<Record<string, string>>, body: Uint8Array): Promise<string | null> {
+  const creds = readCreds();
+  const { httpUrl } = resolveS3Url(url, creds.region);
+  const res = await signedFetch("PUT", httpUrl, headers, creds, body);
+  await res.body?.cancel().catch(() => undefined);
+  assertS3Ok(res.status, "PUT");
+  return res.headers.get("etag");
 }
 
-export function s3ListKeysAdapter(_prefixUrl: string, _headers: Readonly<Record<string, string>>): Promise<readonly string[]> {
-  throw new UnimplementedError("s3.listKeys");
+export async function s3GetObjectAdapter(url: string, headers: Readonly<Record<string, string>>): Promise<S3GetObjectResult | null> {
+  const creds = readCreds();
+  const { httpUrl } = resolveS3Url(url, creds.region);
+  const res = await signedFetch("GET", httpUrl, headers, creds);
+  if (res.status === 404) { await res.body?.cancel().catch(() => undefined); return null; }
+  assertS3Ok(res.status, "GET");
+  return { bytes: new Uint8Array(await res.arrayBuffer()), etag: res.headers.get("etag") };
+}
+
+export async function s3ListKeysAdapter(prefixUrl: string, headers: Readonly<Record<string, string>>): Promise<readonly string[]> {
+  const creds = readCreds();
+  const { httpUrl, schemePrefix, key: prefix } = resolveS3Url(prefixUrl, creds.region);
+  const baseUrl = httpUrl.slice(0, httpUrl.length - prefix.length);
+  const keys: string[] = [];
+  let token: string | undefined;
+  for (;;) {
+    const listUrl = new URL(baseUrl);
+    listUrl.searchParams.set("list-type", "2");
+    listUrl.searchParams.set("prefix", prefix);
+    if (token !== undefined) listUrl.searchParams.set("continuation-token", token);
+    const res = await signedFetch("GET", listUrl.toString(), headers, creds);
+    assertS3Ok(res.status, "LIST");
+    const xml = await res.text();
+    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) if (m[1] !== undefined) keys.push(`${schemePrefix}${unescXml(m[1])}`);
+    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
+    token = truncated ? (/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] ?? undefined) : undefined;
+    if (!truncated || token === undefined) break;
+  }
+  return keys.sort();
 }
```

Zero `UnimplementedError` left in `packages/engine`. One tiny follow-up caught in Part 6/6: swap `require("bun:sqlite")` in `restoreSnapshotFileAdapter` to the top-level `import { Database } from "bun:sqlite";` (replace `import type { Database }` on line 1) for pure ESM cleanliness, and run `bun test` against the 5 ship-blocking gates.
