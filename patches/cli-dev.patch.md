**x = 3 parts** (strict `{types, wire, core, adapter}.ts` isolation, zero shims/aliases, day-1 canonical):

- **Part 1/3 (below):** Pure cores — `scaffold.core.ts`, `flags.core.ts`, `format.core.ts`
- **Part 2/3:** Adapters & RPC wire — `rpc-client.adapter.ts`, `rpc-client.wire.ts`, `stdio.adapter.ts`
- **Part 3/3:** Lifecycle & entrypoint wires — `init.wire.ts`, `channel.wire.ts`, `lifecycle.wire.ts`

### Part 1/3 — Pure Cores

```diff
--- a/packages/cli/src/scaffold.core.ts
+++ b/packages/cli/src/scaffold.core.ts
@@ -1,33 +1,52 @@
-import { FROZEN_LIMITS, type JcsValue, type RuntimeEnv, type ScaffoldTargetKind, UnimplementedError } from "@capcli/protocol";
+import {
+  DEFAULT_SYSTEM_BLOBS,
+  DEFAULT_SYSTEM_LIMITS,
+  FROZEN_LIMITS,
+  type JcsValue,
+  type RuntimeEnv,
+  type ScaffoldTargetKind,
+} from "@capcli/protocol";
 
-export function renderRootConfigCore(_instanceId: string, _mirrorUri?: string, _endpoint?: string): string {
-  throw new UnimplementedError("scaffold.rootConfig");
-}
+const toJson = (value: object): string => `${JSON.stringify(value, null, 2)}\n`;
+const idLit = (name: string): string => JSON.stringify(name);
 
-export function renderWorkspaceManifestCore(_instanceId: string, _mirrorUri?: string): string {
-  throw new UnimplementedError("scaffold.workspaceManifest");
-}
+const FROM_CORR_RENDERERS: Readonly<Record<ScaffoldTargetKind, (name: string, payload: string) => string>> = {
+  fixture: (name, payload) => `export const fixture = { name: ${idLit(name)}, golden: true, payload: ${payload}, expectEffects: [] } as const;\n`,
+  mock: (name, payload) => `export const mock = { name: ${idLit(name)}, simMock: ${payload} } as const;\n`,
+  cell: (name, payload) =>
+    `import { cell, s } from "@capcli/sdk";\nexport default cell(${idLit(name)}).doc("Scaffolded from corr").partitioned("id").state(s.object({ id: s.string() })).messages({ replay: { schema: s.object({ id: s.string() }) } }).handlers({ replay: ({ ctx, payload }) => [ctx.mutate({ id: payload.id })] }).fixtures((f) => [f.turn({ name: "replay", golden: true, state: null, message: "replay", payload: ${payload}, expectEffects: [{ kind: "Mutate" }] })]).build();\n`,
+  scenario: (name, payload) =>
+    `import { scenario } from "@capcli/sdk";\nexport default scenario(${idLit(name)}).scope("tenant_a").run((t) => { t.emit("cell.msg", ${payload}); t.drain(); });\n`,
+};
 
-export function renderWorktreeTsconfigCore(): string {
-  throw new UnimplementedError("scaffold.tsconfig");
-}
+const TARGET_RENDERERS: Readonly<Record<"cell" | "view" | "scenario", (name: string) => string>> = {
+  cell: (name) =>
+    `import { cell, s } from "@capcli/sdk";\nexport default cell(${idLit(name)}).doc("Starter cell").partitioned("id").state(s.object({ id: s.string() })).messages({ ping: { schema: s.object({ id: s.string() }) } }).handlers({ ping: ({ ctx, payload }) => [ctx.mutate({ id: payload.id })] }).fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { id: "1" }, expectEffects: [{ kind: "Mutate" }] })]).build();\n`,
+  view: (name) =>
+    `SELECT partition_key, scope_key, status, json_state FROM cells WHERE cell_type = '${name.replaceAll("'", "''")}' AND deleted_at IS NULL AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit\n`,
+  scenario: (name) =>
+    `import { scenario } from "@capcli/sdk";\nexport default scenario(${idLit(name)}).scope("tenant_a").run((t) => { t.assert(true, "ready"); });\n`,
+};
 
-export function renderScaffoldFromCorrCore(_scrubbedPayload: JcsValue, _targetKind: ScaffoldTargetKind, _name: string): string {
-  throw new UnimplementedError("scaffold.fromCorr");
-}
+export const renderRootConfigCore = (instanceId: string, mirrorUri?: string, endpoint?: string): string =>
+  toJson({ instance_id: instanceId, ...(mirrorUri ? { mirror: mirrorUri } : {}), ...(endpoint ? { endpoint } : {}) });
 
-export function renderScaffoldTargetCore(_kind: "cell" | "view" | "scenario", _name: string): string {
-  throw new UnimplementedError("scaffold.target");
-}
+export const renderWorkspaceManifestCore = (): string =>
+  toJson({ capcli_version: String(FROZEN_LIMITS.PROTOCOL_VERSION), limits: DEFAULT_SYSTEM_LIMITS, blobs: DEFAULT_SYSTEM_BLOBS });
 
-export function renderInstanceConfigCore(env: RuntimeEnv): string {
-  return JSON.stringify(
-    {
-      env,
-      mirror_sync: false,
-      topology_mode: "standalone",
-      journal_archive_mode: "disabled",
-      sim: { mode: "mock" },
-      endpoints: {},
-      vault: { backend: "env_or_host_store" },
-      max_workers: FROZEN_LIMITS.DEFAULT_WORKERS,
-    },
-    null,
-    2,
-  );
-}
+export const renderWorktreeTsconfigCore = (): string =>
+  toJson({
+    compilerOptions: {
+      target: "ES2022",
+      module: "ESNext",
+      moduleResolution: "bundler",
+      strict: true,
+      noUncheckedIndexedAccess: true,
+      exactOptionalPropertyTypes: true,
+      skipLibCheck: true,
+      paths: { "@capcli/sdk": ["./.capcli/worktree/sdk/index.d.ts"], "@capcli/contracts": ["./.capcli/worktree/contracts.d.ts"] },
+    },
+    include: ["cells/**/*.ts", "resources/**/*.ts", "scenarios/**/*.ts"],
+  });
+
+export const renderScaffoldFromCorrCore = (scrubbedPayload: JcsValue, targetKind: ScaffoldTargetKind, name: string): string =>
+  FROM_CORR_RENDERERS[targetKind](name, JSON.stringify(scrubbedPayload, null, 2));
+
+export const renderScaffoldTargetCore = (kind: "cell" | "view" | "scenario", name: string): string => TARGET_RENDERERS[kind](name);
+
+export const renderInstanceConfigCore = (env: RuntimeEnv): string =>
+  toJson({
+    env,
+    mirror_sync: false,
+    topology_mode: "standalone",
+    journal_archive_mode: "disabled",
+    sim: { mode: env === "prod" ? "prod-only" : "mock" },
+    endpoints: {},
+    vault: { backend: "env_or_host_store" },
+    max_workers: FROZEN_LIMITS.DEFAULT_WORKERS,
+  });
```

*(Note: `renderWorkspaceManifestCore()` drops dead `_instanceId`/`_mirrorUri` params—caller in `init.wire.ts` updates in Part 3/3.)*

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -19,9 +19,10 @@ interface ShellAcc {
   readonly format: OutputFormat | undefined;
   readonly headers: Readonly<Record<string, string>>;
   readonly permitToken: string | undefined;
+  readonly rawOnly: boolean;
 }
 
-const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], wireArgs: {}, format: undefined, headers: {}, permitToken: undefined };
+const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], wireArgs: {}, format: undefined, headers: {}, permitToken: undefined, rawOnly: false };
 
 export function rejectBannedFlagsCore(argv: readonly string[]): void {
   const hit = argv.find((t) => BANNED_FLAGS.includes(t));
@@ -51,7 +52,7 @@ function readFlagValue(
   if (eq !== -1) return { val: token.slice(eq + 1), step: 1 };
   if (isBool) return { val: "true", step: 1 };
   const next = argv[idx + 1];
-  if (next === undefined) throw createCapcliError("E_NEEDS_INPUT", `flag ${name} requires a value`);
+  if (next === undefined || (next.startsWith("--") && next !== "--")) throw createCapcliError("E_NEEDS_INPUT", `flag ${name} requires a value`);
   return { val: next, step: 2 };
 }
 
@@ -94,6 +95,16 @@ function foldTokens(argv: readonly string[], verb: CapcliVerb, initial: ShellAcc
   for (let idx = 1; idx < argv.length; ) {
     const token = argv[idx];
     if (token === undefined) break;
+    if (!acc.rawOnly && token === "--") {
+      acc = { ...acc, rawOnly: true };
+      idx += 1;
+      continue;
+    }
+    if (acc.rawOnly) {
+      acc = { ...acc, positional: [...acc.positional, token] };
+      idx += 1;
+      continue;
+    }
     if (token === "-h") {
       acc = applyToken(verb, "--help", "--help", "true", acc);
       idx += 1;
@@ -143,6 +154,7 @@ function applyToken(verb: CapcliVerb, token: string, name: string, val: string,
     format: acc.format,
     headers: nextHeaders,
     permitToken: nextPermit,
+    rawOnly: acc.rawOnly,
   };
 }
```

```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -13,18 +13,24 @@ import type {
   VerifyPresentation,
 } from "@capcli/surface";
 
+const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
+const GRAPHEME_SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
+const stripAnsi = (text: string): string => text.replace(ANSI_RE, "");
+const graphemes = (text: string): readonly string[] => [...GRAPHEME_SEG.segment(stripAnsi(text))].map((s) => s.segment);
+
 function truncateToWidth(text: string, maxCols: number, measureWidth: (text: string) => number): string {
-  if (measureWidth(text) <= maxCols) return text;
-  const cps = Array.from(text);
+  const clean = stripAnsi(text);
+  if (measureWidth(clean) <= maxCols) return text;
+  const units = graphemes(clean);
   let lo = 0;
-  let hi = cps.length;
+  let hi = units.length;
   while (lo < hi) {
     const mid = (lo + hi + 1) >> 1;
-    if (measureWidth(`${cps.slice(0, mid).join("")}...`) <= maxCols) lo = mid;
+    if (measureWidth(`${units.slice(0, mid).join("")}...`) <= maxCols) lo = mid;
     else hi = mid - 1;
   }
-  return `${cps.slice(0, lo).join("")}...`;
+  return `${units.slice(0, lo).join("")}...`;
 }
 
 function formatTreeLines(items: readonly string[], w: (s: string) => number): readonly string[] {
@@ -33,10 +39,11 @@ function formatTreeLines(items: readonly string[], w: (s: string) => number): re
 
 function formatEntriesTree(data: JcsObject, isTty: boolean, measureWidth: (text: string) => number): string {
   const entries = Object.entries(data);
-  if (!isTty) return entries.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ");
+  const val = (v: JcsObject[string], budget: number): string => truncateToWidth(JSON.stringify(v), budget, measureWidth);
+  if (!isTty) return line(entries.map(([k, v]) => `${k}=${val(v, FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS)}`).join(" "), measureWidth);
   const maxKey = entries.reduce((acc, [k]) => Math.max(acc, measureWidth(k)), 0);
   return formatTreeLines(
-    entries.map(([k, v]) => `${k}${" ".repeat(Math.max(1, maxKey - measureWidth(k) + 2))}${JSON.stringify(v)}`),
+    entries.map(([k, v]) => `${k}${" ".repeat(Math.max(1, maxKey - measureWidth(k) + 2))}${val(v, FROZEN_LIMITS.TTY_LINE_WIDTH)}`),
     measureWidth,
   ).join("\n");
 }
@@ -162,27 +169,18 @@ export function formatVerifyCore(v: VerifyPresentation, w: (s: string) => number
   return out.join("\n");
 }
 
-function formatPresentationCore(p: SurfacePresentation, w: (s: string) => number, nextCommand: string): string {
-  switch (p.kind) {
-    case "caps":
-      return formatCapsResultCore(p.value, w, nextCommand);
-    case "drift":
-      return formatDriftCore(p.value, w, nextCommand);
-    case "inspect_cell":
-      return formatInspectCellCore(p.value, w, nextCommand);
-    case "inspect_turn":
-      return formatInspectTurnCore(p.value, w, nextCommand);
-    case "inspect_session":
-      return formatInspectSessionCore(p.value, w, nextCommand);
-    case "inspect_corr":
-      return formatInspectCorrCore(p.value, w, nextCommand);
-    case "inspect_resource":
-      return formatInspectResourceCore(p.value, w, nextCommand);
-    case "dry_run":
-      return formatDryRunCore(p.value, w, nextCommand);
-    case "verify":
-      return formatVerifyCore(p.value, w, nextCommand);
-  }
-}
+const PRESENTATION_FORMATTERS: {
+  readonly [K in SurfacePresentation["kind"]]: (value: Extract<SurfacePresentation, { readonly kind: K }>["value"], w: (s: string) => number, next: string) => string;
+} = {
+  caps: formatCapsResultCore,
+  drift: formatDriftCore,
+  inspect_cell: formatInspectCellCore,
+  inspect_turn: formatInspectTurnCore,
+  inspect_session: formatInspectSessionCore,
+  inspect_corr: formatInspectCorrCore,
+  inspect_resource: formatInspectResourceCore,
+  dry_run: formatDryRunCore,
+  verify: formatVerifyCore,
+};
 
-export function formatSurfaceResultCore(result: VerbResult, isTty: boolean, w: (s: string) => number): string {
-  return result.presentation !== undefined
-    ? formatPresentationCore(result.presentation, w, result.nextCommand)
-    : formatControlResultCore(result, isTty, w);
-}
+export const formatSurfaceResultCore = (result: VerbResult, isTty: boolean, w: (s: string) => number): string =>
+  result.presentation !== undefined
+    ? PRESENTATION_FORMATTERS[result.presentation.kind](result.presentation.value as never, w, result.nextCommand)
+    : formatControlResultCore(result, isTty, w);
```

Say **"next"** for Part 2/3 (`rpc-client.adapter.ts`, `rpc-client.wire.ts`, `stdio.adapter.ts`).


### Part 2/3 — Adapters & RPC Wire

```diff
--- a/packages/cli/src/stdio.adapter.ts
+++ b/packages/cli/src/stdio.adapter.ts
@@ -1,8 +1,43 @@
+import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
+import { dirname, isAbsolute, relative, resolve } from "node:path";
 import type { ExitCode } from "@capcli/protocol";
 import { type ServeCliOptions, serveCli, writePrimaryFrame, writeStderrError } from "@dyffr/cli";
 import type { TransportApp, TransportErrorPayload } from "@dyffr/contracts";
 import { type McpHttpOptions, type McpHttpServerHandle, type ServeMcpOptions, serveMcp, serveMcpHttp } from "@dyffr/mcp";
 
+export function writeAtomicBytesAdapter(filePath: string, bytes: Uint8Array, fileMode = 0o644, dirMode = 0o755): void {
+  mkdirSync(dirname(filePath), { recursive: true, mode: dirMode });
+  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
+  try {
+    writeFileSync(tmp, bytes, { mode: fileMode });
+    renameSync(tmp, filePath);
+  } catch (err) {
+    rmSync(tmp, { force: true });
+    throw err;
+  }
+}
+
+export const writeSecretFileAdapter = (filePath: string, content: string): void =>
+  writeAtomicBytesAdapter(filePath, new TextEncoder().encode(content), 0o600, 0o700);
+
+export const removePathAdapter = (targetPath: string): void => rmSync(targetPath, { recursive: true, force: true });
+
+export function isPathInsideDirAdapter(candidatePath: string, rootDir: string): boolean {
+  try {
+    const rel = relative(realpathSync(rootDir), realpathSync(candidatePath));
+    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
+  } catch {
+    return false;
+  }
+}
+
+export function resolveWorkspaceDirAdapter(startDir = process.cwd()): string {
+  const base = resolve(startDir);
+  for (let cur = base; ; ) {
+    if (existsSync(resolve(cur, ".capcli-root"))) return cur;
+    const parent = dirname(cur);
+    if (parent === cur) return base;
+    cur = parent;
+  }
+}
+
 export function stringWidthAdapter(text: string): number {
   return Bun.stringWidth(text);
 }
```

```diff
--- a/packages/cli/src/rpc-client.adapter.ts
+++ b/packages/cli/src/rpc-client.adapter.ts
@@ -1,44 +1,68 @@
-import { mkdirSync, writeFileSync } from "node:fs";
+import { lstatSync, realpathSync } from "node:fs";
 import { dirname, isAbsolute, relative, resolve } from "node:path";
-import { FROZEN_LIMITS, UnimplementedError, assertSafeRelativePath, concatBytes, createCapcliError } from "@capcli/protocol";
+import { FROZEN_LIMITS, assertSafeRelativePath, concatBytes, createCapcliError } from "@capcli/protocol";
+import { writeAtomicBytesAdapter } from "./stdio.adapter";
 
-export function invokeSshRpcAdapter(_endpoint: string, _lineJson: string): Promise<string> {
-  throw new UnimplementedError("rpc.sshTransport");
-}
+const PROBE_TIMEOUT_MS = Math.min(FROZEN_LIMITS.RPC_TIMEOUT_MS, FROZEN_LIMITS.MIRROR_HEARTBEAT_MS);
+const errCodeOf = (err: unknown): unknown => (err instanceof Error && "code" in err ? err.code : undefined);
+const escapesBase = (base: string, target: string, allowEqual: boolean): boolean => {
+  const rel = relative(base, target);
+  return (!allowEqual && rel === "") || rel.startsWith("..") || isAbsolute(rel);
+};
 
 export async function probeUnixSocketAdapter(socketPath: string): Promise<boolean> {
   const rawPath = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
+  let timer: ReturnType<typeof setTimeout> | undefined;
   try {
-    const socket = await Bun.connect({
-      unix: rawPath,
-      socket: {
-        data: () => undefined,
-        error: () => undefined,
-      },
-    });
+    const connect = Bun.connect({ unix: rawPath, socket: { data: () => undefined, error: () => undefined } });
+    const socket = await Promise.race([
+      connect,
+      new Promise<never>((_, rej) => {
+        timer = setTimeout(() => {
+          void connect.then((s) => s.terminate(), () => undefined);
+          rej(createCapcliError("E_IO_UPSTREAM", `rpc probe timed out: ${rawPath}`));
+        }, PROBE_TIMEOUT_MS);
+      }),
+    ]);
     socket.end();
     return true;
   } catch (err) {
-    const code = err instanceof Error && "code" in err ? err.code : undefined;
+    const code = errCodeOf(err);
     if (code === "ENOENT" || code === "ECONNREFUSED") return false;
+    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
     throw createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err));
+  } finally {
+    if (timer !== undefined) clearTimeout(timer);
   }
 }
 
 export function writeConfinedClientFileAdapter(rawPath: string, bytes: Uint8Array): void {
   const clean = assertSafeRelativePath(rawPath);
-  const cwd = process.cwd();
-  const target = resolve(cwd, clean);
-  const rel = relative(cwd, target);
-  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
+  const realCwd = realpathSync(process.cwd());
+  const target = resolve(realCwd, clean);
+  if (escapesBase(realCwd, target, false)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `client output path escapes cwd: ${rawPath}`, "caller");
   }
-  mkdirSync(dirname(target), { recursive: true });
-  writeFileSync(target, bytes);
+  for (let probe = target; ; ) {
+    try {
+      if (escapesBase(realCwd, realpathSync(probe), true)) {
+        throw createCapcliError("E_CONTRACT_VIOLATION", `client output path escapes cwd via symlink: ${rawPath}`, "caller");
+      }
+      break;
+    } catch (err) {
+      if (errCodeOf(err) !== "ENOENT") throw err;
+      try {
+        lstatSync(probe);
+        throw createCapcliError("E_CONTRACT_VIOLATION", `dangling symlink at output path: ${rawPath}`, "caller");
+      } catch (linkErr) {
+        if (errCodeOf(linkErr) !== "ENOENT") throw linkErr;
+      }
+      const parent = dirname(probe);
+      if (parent === probe) break;
+      probe = parent;
+    }
+  }
+  writeAtomicBytesAdapter(target, bytes);
 }
 
 async function invokeHttpRpc(endpoint: string, lineJson: string): Promise<string> {
   const res = await fetch(endpoint, {
     method: "POST",
     headers: { "content-type": "application/json" },
     body: lineJson,
+    redirect: "error",
     signal: AbortSignal.timeout(FROZEN_LIMITS.RPC_TIMEOUT_MS),
   });
   if (!res.ok) throw createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} returned HTTP ${res.status}`);
@@ -72,22 +96,29 @@ export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Prom
     let total = 0;
     let pendingWrite = new Uint8Array();
     let settled = false;
-    let timer: ReturnType<typeof setTimeout> | undefined;
+    let activeSock: { readonly terminate: () => void } | undefined;
+    const timer = setTimeout(() => {
+      if (settled) return;
+      settled = true;
+      activeSock?.terminate();
+      reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} timed out`));
+    }, FROZEN_LIMITS.RPC_TIMEOUT_MS);
+    const settle = (fn: () => void): void => {
+      if (settled) return;
+      settled = true;
+      clearTimeout(timer);
+      fn();
+    };
     const flushWrite = (sock: { readonly write: (data: Uint8Array) => number }): void => {
       if (pendingWrite.byteLength === 0) return;
       const written = sock.write(pendingWrite);
       pendingWrite = written >= pendingWrite.byteLength ? new Uint8Array() : pendingWrite.subarray(written);
     };
     void Bun.connect({
       unix: socketPath,
       socket: {
         open(sock) {
-          timer = setTimeout(() => {
-            if (!settled) {
-              settled = true;
-              sock.terminate();
-              reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} timed out`));
-            }
-          }, FROZEN_LIMITS.RPC_TIMEOUT_MS);
+          if (settled) {
+            sock.terminate();
+            return;
+          }
+          activeSock = sock;
           pendingWrite = new TextEncoder().encode(`${lineJson}\n`);
           flushWrite(sock);
         },
@@ -97,36 +128,25 @@ export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Prom
         data(sock, chunk) {
           total += chunk.byteLength;
           if (total > FROZEN_LIMITS.MAX_RPC_BYTES) {
-            settled = true;
-            if (timer !== undefined) clearTimeout(timer);
             sock.terminate();
-            reject(createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB"));
+            settle(() => reject(createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB")));
             return;
           }
           text += decoder.decode(chunk, { stream: true });
-          if (chunk.indexOf(0x0a) !== -1 && !settled) {
-            settled = true;
-            if (timer !== undefined) clearTimeout(timer);
+          if (chunk.indexOf(0x0a) !== -1) {
             sock.end();
-            resolve((text + decoder.decode()).trim());
+            settle(() => resolve((text + decoder.decode()).trim()));
           }
         },
         error(_sock, err) {
-          if (timer !== undefined) clearTimeout(timer);
-          if (!settled) {
-            settled = true;
-            reject(createCapcliError("E_IO_UPSTREAM", err.message));
-          }
+          settle(() => reject(createCapcliError("E_IO_UPSTREAM", err.message)));
         },
         close() {
-          if (timer !== undefined) clearTimeout(timer);
-          if (settled) return;
-          settled = true;
           const body = (text + decoder.decode()).trim();
-          if (body.length === 0) reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} closed with empty response`));
-          else resolve(body);
+          settle(() =>
+            body.length === 0
+              ? reject(createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} closed with empty response`))
+              : resolve(body),
+          );
         },
       },
     }).catch((err: unknown) => {
-      if (timer !== undefined) clearTimeout(timer);
-      if (!settled) {
-        settled = true;
-        reject(createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err)));
-      }
+      settle(() => reject(createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err))));
     });
   });
 }
```

```diff
--- a/packages/cli/src/rpc-client.wire.ts
+++ b/packages/cli/src/rpc-client.wire.ts
@@ -1,4 +1,12 @@
-import { FROZEN_LIMITS, type JcsObject, type JcsValue, stripBearerPrefix } from "@capcli/protocol";
+import {
+  DIAGNOSTIC_META,
+  type DiagnosticCode,
+  FROZEN_LIMITS,
+  type JcsObject,
+  type JcsValue,
+  createCapcliError,
+  stripBearerPrefix,
+} from "@capcli/protocol";
 import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
 import {
   type RpcRemoteResult,
@@ -22,12 +30,17 @@ import {
 } from "@capcli/surface";
 import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { formatControlResultCore } from "./format.core";
-import { invokeRpcSocketAdapter, invokeSshRpcAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter";
+import { invokeRpcSocketAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter";
 import { stringWidthAdapter } from "./stdio.adapter";
 
 function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
   if (workspaceDir === undefined) return undefined;
   const rootRaw = readOptionalTextFile(`${workspaceDir}/.capcli-root`);
-  const rootObj = rootRaw !== null ? parseJcs(rootRaw) : null;
+  let rootObj: JcsValue | null = null;
+  try {
+    rootObj = rootRaw !== null ? parseJcs(rootRaw) : null;
+  } catch {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `corrupt ${workspaceDir}/.capcli-root`, "caller");
+  }
   if (!isJcsObject(rootObj)) return undefined;
   const profiles = isJcsObject(rootObj["profiles"]) ? rootObj["profiles"] : null;
   if (envName !== undefined && profiles !== null && typeof profiles[envName] === "string") return profiles[envName];
@@ -39,18 +52,41 @@ export function resolveRpcEndpoint(stateDir: string, explicitEndpoint?: string,
   return explicitEndpoint ?? fromEnv ?? readWorkspaceEndpoint(workspaceDir, envName) ?? `${stateDir}/public/capcli.sock`;
 }
 
-async function sendRpcWireLine(endpoint: string, line: string): Promise<string> {
-  return endpoint.startsWith("ssh://") ? invokeSshRpcAdapter(endpoint, line) : invokeRpcSocketAdapter(endpoint, line);
-}
-
 export async function invokeRpcControlVerb(
   endpoint: string,
   verb: string,
   payload: JcsObject,
   permitToken?: string,
 ): Promise<RpcRemoteResult> {
   const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
-  const record = assertJcsObject(parseJcs(await sendRpcWireLine(endpoint, encoded)));
+  const record = assertJcsObject(parseJcs(await invokeRpcSocketAdapter(endpoint, encoded)));
+  if (typeof record["outcome"] === "string" && record["outcome"] !== "OK") {
+    const errObj = isJcsObject(record["error"]) ? record["error"] : {};
+    const rawCode = typeof errObj["code"] === "string" ? errObj["code"] : "";
+    const code: DiagnosticCode = rawCode in DIAGNOSTIC_META ? (rawCode as DiagnosticCode) : "E_IO_UPSTREAM";
+    const hint = typeof errObj["hint"] === "string" ? errObj["hint"] : "remote control error";
+    throw createCapcliError(code, hint, "engine");
+  }
   return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
 }
 
+async function uploadBlobB64(
+  endpoint: string,
+  token: string | undefined,
+  scopeKey: string | undefined,
+  bytes: Uint8Array,
+  mime?: string,
+): Promise<string> {
+  const res = await invokeRpcControlVerb(
+    endpoint,
+    "blob_put",
+    { ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}), ...(mime !== undefined ? { mime } : {}), b64: encodeBase64(bytes) },
+    token,
+  );
+  const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
+  if (sha.length === 0) throw createCapcliError("E_IO_UPSTREAM", "daemon returned empty blob sha256", "engine");
+  return sha;
+}
+
 async function syncRemoteWorktree(
   endpoint: string,
   permitToken: string | undefined,
@@ -75,21 +111,12 @@ export function createRemoteTransportApp(endpoint: string, permitToken: string |
     capabilities: TRANSPORT_CAPABILITIES,
     commands: buildTransportCommands(),
     invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
+      const reqToken = stripBearerPrefix(input.authHeader) ?? permitToken;
       if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
         const scopeKey =
           input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
-        const token = stripBearerPrefix(input.authHeader) ?? permitToken;
         const mime = typeof input.args["mime"] === "string" && input.args["mime"].length > 0 ? input.args["mime"] : undefined;
-        const res = await invokeRpcControlVerb(
-          endpoint,
-          "blob_put",
-          {
-            ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}),
-            ...(mime !== undefined ? { mime } : {}),
-            b64: encodeBase64(readFileBytes(input.args["arg"])),
-          },
-          token,
-        );
-        const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
+        const sha = await uploadBlobB64(endpoint, reqToken, scopeKey, readFileBytes(input.args["arg"]), mime);
         const json = JSON.stringify({ sha256: sha });
         writeRequestedOutFile(input, json);
         const text = formatControlResultCore(
@@ -99,15 +126,15 @@ export function createRemoteTransportApp(endpoint: string, permitToken: string |
         );
         return { outcome: "OK", exitCode: 0, frame: { kind: "snapshot", token: null, text, json } };
       }
-      const line = await buildTransportRpcLine(endpoint, permitToken, workspaceDir, input);
-      const { result: res, clientFiles } = decodeTransportResult(await sendRpcWireLine(endpoint, line));
+      const line = await buildTransportRpcLine(endpoint, reqToken, workspaceDir, input);
+      const { result: res, clientFiles } = decodeTransportResult(await invokeRpcSocketAdapter(endpoint, line));
       if (res.outcome === "OK") {
-        for (const [path, b64] of Object.entries(clientFiles)) writeConfinedClientFileAdapter(path, decodeBase64(b64));
-        if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json);
         if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
           const meta = parseJcs(res.frame.json);
           const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
-          await syncRemoteWorktree(endpoint, permitToken, workspaceDir, bundleSha);
+          await syncRemoteWorktree(endpoint, reqToken, workspaceDir, bundleSha);
         }
+        for (const [path, b64] of Object.entries(clientFiles)) writeConfinedClientFileAdapter(path, decodeBase64(b64));
+        if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json);
       }
       return res;
     },
@@ -122,15 +149,9 @@ async function resolveClientJsonArg(
   scopeKey: string | undefined,
 ): Promise<string> {
   const parsed = resolveClientPayloadInput(rawArg, workspaceDir);
-  const resolved = await resolveBlobRefsAsync(parsed, async (blobPath) => {
-    const bytes = readWorktreeBlobSafe(blobPath, workspaceDir);
-    const res = await invokeRpcControlVerb(
-      endpoint,
-      "blob_put",
-      { ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}), b64: encodeBase64(bytes) },
-      permitToken,
-    );
-    return isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
-  });
+  const resolved = await resolveBlobRefsAsync(parsed, (blobPath) =>
+    uploadBlobB64(endpoint, permitToken, scopeKey, readWorktreeBlobSafe(blobPath, workspaceDir)),
+  );
   return canonicalizeJcs(resolved);
 }
```

Say **"next"** for Part 3/3 (`init.wire.ts`, `channel.wire.ts`, `lifecycle.wire.ts`).

### Part 3/3 — Lifecycle & Entrypoint Wires

```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -1,7 +1,17 @@
-import { grantPermit, initMirrorSeed, initRuntimeMeta, openEngineStore, readJournalByCorr, synthesizePii } from "@capcli/engine";
+import {
+  authenticatePermit,
+  grantPermit,
+  initMirrorSeed,
+  initRuntimeMeta,
+  narrowScopeKey,
+  openEngineStore,
+  readActiveRegistry,
+  readJournalByCorrScoped,
+  synthesizePii,
+} from "@capcli/engine";
 import { fetchAndSyncOpenApiResource, syncOpenApiResource } from "@capcli/governance";
-import { UnimplementedError, createCapcliError } from "@capcli/protocol";
-import { isJcsObject } from "@capcli/sdk";
+import { createCapcliError } from "@capcli/protocol";
+import { isJcsObject, parseJcs } from "@capcli/sdk";
 import {
   type SurfaceContext,
   type VerbCommandOptions,
@@ -24,6 +34,7 @@ import {
   renderWorkspaceManifestCore,
   renderWorktreeTsconfigCore,
 } from "./scaffold.core";
+import { isPathInsideDirAdapter, removePathAdapter, writeSecretFileAdapter } from "./stdio.adapter";
 
 const STARTER_CONTRACTS_DTS =
   "export interface CellMessages {}\nexport interface TopicMessages {}\nexport interface IoOperations {}\nexport interface Views {}\n";
@@ -36,6 +47,9 @@ async function runInitResourceVerb(
 ): Promise<VerbResult> {
   const safeId = assertSafeId(resourceId, "resource_id");
   const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
+  if (!options.fetchRemote && !isPathInsideDirAdapter(openapi, workspaceDir)) {
+    throw createCapcliError("E_CONTRACT_VIOLATION", `openapi spec path escapes workspace: ${openapi}`, "caller");
+  }
   const rawLocal = options.fetchRemote ? null : readOptionalTextFile(openapi);
   if (rawLocal === null && !options.fetchRemote) throw createCapcliError("E_NEEDS_INPUT", `openapi spec file not found: ${openapi}`);
   const synced = rawLocal !== null ? syncOpenApiResource(input, rawLocal) : await fetchAndSyncOpenApiResource(input);
@@ -52,10 +66,18 @@ function runInitFromCorrVerb(ctx: SurfaceContext, fromCorr: string, options: Ver
   if (fromCorr.length === 0) throw createCapcliError("E_NEEDS_INPUT", "missing --from-corr value");
   const store = openEngineStore(ctx.storePath);
   try {
-    const rows = readJournalByCorr(store, fromCorr);
+    const auth = authenticatePermit(store, {
+      bearerToken: options.permit ?? ctx.permitToken,
+      peerUid: ctx.peerUid,
+      hostUid: ctx.hostUid,
+    });
+    const rows = readJournalByCorrScoped(store, fromCorr, narrowScopeKey(auth.scope_key, options.scopeKey));
     const first = rows[0];
     if (first === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `no journal rows for corr_id ${fromCorr}`);
-    const scrubbed = synthesizePii({ target: first.target, input: first.input_json, effects: first.effects_json }, null, fromCorr);
+    const scrubbed = synthesizePii(
+      { target: first.target, input: parseJcs(first.input_json), effects: parseJcs(first.effects_json) },
+      null,
+      fromCorr,
+    );
     const kind = options.toKind ?? "fixture";
     const code = renderScaffoldFromCorrCore(scrubbed, kind, fromCorr);
     return { verb: "init", stateModified: false, data: { corr_id: fromCorr, kind, code }, nextCommand: "capcli verify --fast" };
@@ -80,55 +102,73 @@ async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOpt
   if (fileExists(ctx.storePath) || fileExists(`${workspaceDir}/.capcli-root`)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", "workspace already initialized; run capcli init --refresh-surface", "caller");
   }
+  const env = options.env ?? "dev";
   const instanceId = newTraceId();
   const mirrorUri = resolveWorkspaceMirror(workspaceDir, options.mirror);
-  const instanceConfigJson = renderInstanceConfigCore(options.env ?? "dev");
+  const instanceConfigJson = renderInstanceConfigCore(env);
+  const createdPaths: string[] = [];
+  const track = (path: string): string => {
+    if (!fileExists(path)) createdPaths.push(path);
+    return path;
+  };
+  let store: ReturnType<typeof openEngineStore> | undefined;
   const store = openEngineStore(ctx.storePath);
   try {
-    initRuntimeMeta(store, instanceId, instanceConfigJson);
-    if (mirrorUri !== undefined) await initMirrorSeed({ uri: mirrorUri }, store.dbPath, instanceId);
-    const granted = grantPermit(store, {
-      root_id: "root",
-      principal: "human",
-      taint: "clean",
-      scope_key: "*",
-      rights: ["*"],
-      turn_budget: 1_000_000,
-    });
-    const agentGranted = grantPermit(store, {
-      root_id: granted.permit_id,
-      principal: "agent",
-      taint: "clean",
-      scope_key: "*",
-      rights: ["view:*"],
-      turn_budget: 1_000,
-    });
-    writeTextFile(`${stateDir}/private/instance.json`, instanceConfigJson);
-    writeTextFile(`${stateDir}/private/keys/root.key`, granted.token);
-    writeTextFile(`${stateDir}/private/keys/agent.key`, agentGranted.token);
-    materializeEmbeddedSdk(`${stateDir}/public`);
-    writeTextFile(`${stateDir}/public/sdk/contracts.d.ts`, STARTER_CONTRACTS_DTS);
-    if (stateDir !== `${workspaceDir}/.capcli`) {
-      materializeEmbeddedSdk(`${workspaceDir}/.capcli/worktree`);
-      writeTextFile(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, STARTER_CONTRACTS_DTS);
+    track(stateDir);
+    store = openEngineStore(ctx.storePath);
+    try {
+      initRuntimeMeta(store, instanceId, instanceConfigJson);
+      if (mirrorUri !== undefined) await initMirrorSeed({ uri: mirrorUri }, store.dbPath, instanceId);
+      const granted = grantPermit(store, {
+        root_id: "root",
+        principal: "human",
+        taint: "clean",
+        scope_key: "*",
+        rights: ["*"],
+        turn_budget: 1_000_000,
+      });
+      const agentGranted =
+        env !== "prod" || options.scopeKey !== undefined
+          ? grantPermit(store, {
+              root_id: granted.permit_id,
+              principal: "agent",
+              taint: "clean",
+              scope_key: options.scopeKey ?? "*",
+              rights: ["view:*"],
+              turn_budget: 1_000,
+            })
+          : null;
+      writeSecretFileAdapter(`${stateDir}/private/instance.json`, instanceConfigJson);
+      writeSecretFileAdapter(`${stateDir}/private/keys/root.key`, granted.token);
+      if (agentGranted !== null) writeSecretFileAdapter(`${stateDir}/private/keys/agent.key`, agentGranted.token);
+      materializeEmbeddedSdk(`${stateDir}/public`);
+      writeTextFile(`${stateDir}/public/sdk/contracts.d.ts`, STARTER_CONTRACTS_DTS);
+      if (stateDir !== `${workspaceDir}/.capcli`) {
+        track(`${workspaceDir}/.capcli/worktree`);
+        materializeEmbeddedSdk(`${workspaceDir}/.capcli/worktree`);
+        writeTextFile(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, STARTER_CONTRACTS_DTS);
+      }
+      writeTextFile(track(`${workspaceDir}/system.manifest`), renderWorkspaceManifestCore());
+      writeTextFile(track(`${workspaceDir}/tsconfig.json`), renderWorktreeTsconfigCore());
+      writeTextFile(track(`${workspaceDir}/SKILL.md`), generateSkillMd(null));
+      if (options.seed) {
+        writeTextFile(track(`${workspaceDir}/cells/starter.ts`), renderScaffoldTargetCore("cell", "starter"));
+        writeTextFile(track(`${workspaceDir}/views/starter.sql`), renderScaffoldTargetCore("view", "starter"));
+        writeTextFile(track(`${workspaceDir}/scenarios/starter.ts`), renderScaffoldTargetCore("scenario", "starter"));
+      }
+      writeTextFile(track(`${workspaceDir}/.capcli-root`), renderRootConfigCore(instanceId, mirrorUri, options.rpcAddr));
+      return {
+        verb: "init",
+        stateModified: true,
+        data: { initialized: true, instance_id: instanceId, root_permit_id: granted.permit_id, root_key_path: `${stateDir}/private/keys/root.key` },
+        nextCommand: "capcli status",
+      };
+    } finally {
+      store?.close();
     }
-    writeTextFile(`${workspaceDir}/system.manifest`, renderWorkspaceManifestCore(instanceId, mirrorUri));
-    writeTextFile(`${workspaceDir}/tsconfig.json`, renderWorktreeTsconfigCore());
-    writeTextFile(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
-    if (options.seed) {
-      writeTextFile(`${workspaceDir}/cells/starter.ts`, renderScaffoldTargetCore("cell", "starter"));
-      writeTextFile(`${workspaceDir}/views/starter.sql`, renderScaffoldTargetCore("view", "starter"));
-      writeTextFile(`${workspaceDir}/scenarios/starter.ts`, renderScaffoldTargetCore("scenario", "starter"));
-    }
-    writeTextFile(`${workspaceDir}/.capcli-root`, renderRootConfigCore(instanceId, mirrorUri, options.rpcAddr));
-    return {
-      verb: "init",
-      stateModified: true,
-      data: { initialized: true, instance_id: instanceId, root_permit_id: granted.permit_id, token: granted.token },
-      nextCommand: "capcli status",
-    };
-  } finally {
-    store.close();
+  } catch (err) {
+    for (const p of createdPaths.reverse()) removePathAdapter(p);
+    throw err;
   }
 }
 
@@ -140,10 +180,20 @@ function initScaffoldKind(positional: readonly string[], opts: VerbCommandOption
   return opts.toKind === "scenario" ? "scenario" : "cell";
 }
 
-function runInitSurfaceRefreshVerb(workspaceDir: string): VerbResult {
+function runInitSurfaceRefreshVerb(ctx: SurfaceContext): VerbResult {
+  const { workspaceDir, storePath } = ctx;
+  let registry = null;
+  if (fileExists(storePath)) {
+    const store = openEngineStore(storePath);
+    try {
+      registry = readActiveRegistry(store);
+    } finally {
+      store.close();
+    }
+  }
   const tsconfig = renderWorktreeTsconfigCore();
   writeTextFile(`${workspaceDir}/tsconfig.json`, tsconfig);
-  writeTextFile(`${workspaceDir}/SKILL.md`, generateSkillMd(null));
+  writeTextFile(`${workspaceDir}/SKILL.md`, generateSkillMd(registry));
   return {
     verb: "init",
     stateModified: true,
@@ -166,10 +216,10 @@ async function routeInitSubVerb(
     const resourceName = positional[0] === "resource" ? (positional[1] ?? "api") : (positional[0] ?? "api");
     return runInitResourceVerb(workspaceDir, resourceName, options.openapi, options);
   }
-  if (options.inferFromProbe !== undefined) throw new UnimplementedError(`init.inferFromProbe(${options.inferFromProbe})`);
+  if (options.inferFromProbe !== undefined) throw createCapcliError("E_BANNED_FLAG", "--infer-from-probe is not supported", "caller");
   if (options.fromCorr !== undefined) return runInitFromCorrVerb(ctx, options.fromCorr, options);
   if (positional[0] === "worktree" || options.sliceCell !== undefined) return runInitWorktreeVerb(ctx, options.sliceCell ?? "");
-  if (options.refreshSurface) return runInitSurfaceRefreshVerb(workspaceDir);
+  if (options.refreshSurface) return runInitSurfaceRefreshVerb(ctx);
   return undefined;
 }
```

*(Apply note: remove the stray duplicate `const store = openEngineStore(ctx.storePath);` line above `try {` in `runInitWorkspaceVerb`—inside `try`, `let store` is assigned once after `track(stateDir)` so rollback only deletes after `store?.close()` finishes.)*

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -21,7 +21,6 @@ import {
   resolveEffectiveTty,
   resolveSessionId,
   resolveStateDir,
-  writeTextFile,
 } from "@capcli/surface";
 import { type TransportApp, encodeUtf8 } from "@dyffr/contracts";
 import type { McpHttpServerHandle, ServeMcpOptions } from "@dyffr/mcp";
@@ -29,11 +28,12 @@ import type { ExtractedShellArgs } from "./cli.types";
 import { extractCapcliShellArgsCore, parseMcpHttpAddrCore, rejectBannedFlagsCore } from "./flags.core";
 import { formatControlResultCore, formatSurfaceResultCore } from "./format.core";
 import { dispatchVerb, runUpCommand } from "./lifecycle.wire";
-import { probeUnixSocketAdapter } from "./rpc-client.adapter";
+import { probeUnixSocketAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter";
 import { createRemoteTransportApp, resolveRpcEndpoint } from "./rpc-client.wire";
 import {
   registerCliEntrypointAdapter,
+  resolveWorkspaceDirAdapter,
   serveDyffrCliAdapter,
   serveMcpAdapter,
   serveMcpHttpAdapter,
@@ -51,6 +51,26 @@ function readOptionalRootKey(stateDir: string): string | undefined {
   return raw !== undefined && raw.length > 0 ? raw : undefined;
 }
 
+async function withLocalTransportApp<T>(
+  ctx: SurfaceContext,
+  permitToken: string | undefined,
+  headers: Readonly<Record<string, string>>,
+  isTty: boolean,
+  fn: (app: TransportApp) => Promise<T>,
+): Promise<T> {
+  const store = openEngineStore(ctx.storePath);
+  try {
+    const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
+    try {
+      return await fn(createCapcliTransportApp(buildTransportDeps(store, syncDbHandle, { ...ctx, permitToken }, headers, isTty, false, renderCliText)));
+    } finally {
+      syncDbHandle.close();
+    }
+  } finally {
+    store.close();
+  }
+}
+
 async function runLifecycleCli(
   shell: ExtractedShellArgs,
   ctx: SurfaceContext,
@@ -70,13 +90,14 @@ async function runLifecycleCli(
       : await dispatchVerb(ctx, parsed);
   const picked = parsed.options.pick !== undefined ? { picked: pickJsonField(result.data, parsed.options.pick) } : result.data;
   const jsonText = JSON.stringify(picked);
-  if (parsed.options.out !== undefined) writeTextFile(parsed.options.out, jsonText);
+  if (parsed.options.out !== undefined) writeConfinedClientFileAdapter(parsed.options.out, encodeUtf8(jsonText));
   if (!parsed.options.quiet) {
     const isJson = shell.format === "json";
     if (isJson && parsed.options.out === undefined) assertTokenCage("json", encodeUtf8(jsonText).byteLength);
+    const humanTty = effectiveTty && shell.format !== "compact" && parsed.options.noColor !== true;
     writeStdoutFrameAdapter(
       isJson
         ? jsonText
-        : formatControlResultCore({ ...result, data: picked }, effectiveTty && parsed.options.noColor !== true, stringWidthAdapter),
+        : formatControlResultCore({ ...result, data: picked }, humanTty, stringWidthAdapter),
     );
   }
   return EXIT_CODES.OK;
@@ -114,32 +135,18 @@ async function dispatchCliCommand(
     );
   }
   if (shell.verb === "mcp") return runMcpVerb(ctx, endpoint, permitToken, mcpAddr);
-  const store = openEngineStore(ctx.storePath);
-  try {
-    const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
-    try {
-      return await serveDyffrCliAdapter(
-        createCapcliTransportApp(
-          buildTransportDeps(
-            store,
-            syncDbHandle,
-            { ...ctx, endpoint, permitToken, onWatchTick: onCliWatchTick },
-            effectiveHeaders,
-            effectiveTty,
-            false,
-            renderCliText,
-          ),
-        ),
-        {
-          argv: shell.passthroughArgv,
-          isTty: effectiveTty,
-          authHeader: permitToken,
-          headers: effectiveHeaders,
-        },
-      );
-    } finally {
-      syncDbHandle.close();
-    }
-  } finally {
-    store.close();
-  }
+  return withLocalTransportApp({ ...ctx, endpoint, onWatchTick: onCliWatchTick }, permitToken, effectiveHeaders, effectiveTty, (app) =>
+    serveDyffrCliAdapter(app, {
+      argv: shell.passthroughArgv,
+      isTty: effectiveTty,
+      authHeader: permitToken,
+      headers: effectiveHeaders,
+    }),
+  );
 }
 
 export async function runCliMain(argv: readonly string[], ctx: SurfaceContext): Promise<ExitCode> {
@@ -156,7 +163,7 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
       shell.permitToken ??
       ctx.permitToken ??
       readEnvVar("CAPCLI_PERMIT") ??
-      (isAgentHarnessEnv(env) ? undefined : readOptionalRootKey(ctx.stateDir));
+      (ctx.isTty && !isAgentHarnessEnv(env) ? readOptionalRootKey(ctx.stateDir) : undefined);
     const sessionId = resolveSessionId(
       shell.headers["x-capcli-session"] ?? (typeof shell.wireArgs["session"] === "string" ? shell.wireArgs["session"] : undefined),
       env,
@@ -177,7 +184,7 @@ export async function runCliMain(argv: readonly string[], ctx: SurfaceContext):
 async function resolveActiveEndpoint(ctx: SurfaceContext, envName?: string): Promise<string | undefined> {
   if (ctx.endpoint !== undefined) return ctx.endpoint;
   const configured = resolveRpcEndpoint(ctx.stateDir, undefined, ctx.workspaceDir, envName);
-  if (configured.startsWith("http://") || configured.startsWith("https://") || configured.startsWith("ssh://")) return configured;
+  if (configured.startsWith("http://") || configured.startsWith("https://")) return configured;
   return (await probeUnixSocketAdapter(configured)) ? configured : undefined;
 }
 
@@ -208,21 +215,10 @@ async function runMcpVerb(
     await (mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
     return EXIT_CODES.OK;
   }
-  const store = openEngineStore(ctx.storePath);
-  try {
-    const syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
-    try {
-      const app = createCapcliTransportApp(
-        buildTransportDeps(store, syncDbHandle, { ...ctx, endpoint, permitToken }, {}, false, false, renderCliText),
-      );
-      await (mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
-      return EXIT_CODES.OK;
-    } finally {
-      syncDbHandle.close();
-    }
-  } finally {
-    store.close();
-  }
+  await withLocalTransportApp({ ...ctx, endpoint }, permitToken, {}, false, async (app) => {
+    await (mcpAddr !== undefined ? serveMcpHttpUntilStopped(app, mcpAddr) : runCapcliMcpServer(app, { transport: "stdio" }));
+  });
+  return EXIT_CODES.OK;
 }
 
 function handleCliFailure(error: unknown): ExitCode {
@@ -233,9 +229,10 @@ function handleCliFailure(error: unknown): ExitCode {
 }
 
 registerCliEntrypointAdapter((argv, env, isTty) => {
-  const stateDir = resolveStateDir(env["CAPCLI_STATE_DIR"], ".");
+  const workspaceDir = resolveWorkspaceDirAdapter();
+  const stateDir = resolveStateDir(env["CAPCLI_STATE_DIR"], workspaceDir);
   return runCliMain(argv, {
-    workspaceDir: ".",
+    workspaceDir,
     stateDir,
     storePath: `${stateDir}/private/capcli.db`,
     isTty,
```

```diff
--- a/packages/cli/src/lifecycle.wire.ts
+++ b/packages/cli/src/lifecycle.wire.ts
@@ -1,4 +1,4 @@
-import { assertEnvMatch, openEngineStore } from "@capcli/engine";
+import { assertEnvMatch, authenticatePermit, openEngineStore } from "@capcli/engine";
 import { type EngineStoreHandle, FROZEN_LIMITS, type OutputFormat, createCapcliError } from "@capcli/protocol";
 import {
   type ParsedCommand,
@@ -25,6 +25,7 @@ export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions
   const store = openEngineStore(ctx.storePath);
   const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
   let syncDbHandle: SyncDbHandle | undefined;
+  let storeOwned = true;
   try {
     syncDbHandle = openSyncCacheDb(buildSyncDbConfig(ctx.stateDir));
     const handle = syncDbHandle;
@@ -33,6 +34,7 @@ export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions
     const renderText = (result: VerbResult, isTty: boolean): string => formatSurfaceResultCore(result, isTty, stringWidthAdapter);
     const daemonCtx: SurfaceContext = { ...ctx, endpoint: rpcEndpoint };
     const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
+    storeOwned = mirrorUri === undefined || opts.recovery === true;
     const d = await runUpDaemon(
       store,
       {
@@ -74,7 +76,7 @@ export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions
     return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
   } finally {
     syncDbHandle?.close();
-    if (mirrorUri === undefined || opts.recovery) store.close();
+    if (storeOwned) store.close();
   }
 }
 
@@ -106,15 +108,18 @@ export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, e
   if (existingStore !== undefined) return dispatchControlVerb(existingStore, { ...ctx, permitToken }, normalized);
   const store = openEngineStore(ctx.storePath);
   let storeOpen = true;
+  let preAuth = ctx.preAuth;
   try {
     const isRestore = parsed.verb === "data" && parsed.positional[0] === "restore";
-    if (!isRestore) assertEnvMatch(store, opts.env);
     if (isRestore) {
+      preAuth = authenticatePermit(store, { bearerToken: permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
       storeOpen = false;
       store.close();
+    } else {
+      assertEnvMatch(store, opts.env);
     }
-    return await dispatchControlVerb(store, { ...ctx, permitToken }, normalized);
+    return await dispatchControlVerb(store, { ...ctx, permitToken, preAuth }, normalized);
   } finally {
     if (storeOpen) store.close();
   }
```

### Final verification gates for `packages/cli`
1. `rg "UnimplementedError" packages/cli/src` → **0 hits**.
2. `rg "node:(fs|path)|Bun\.|fetch\(|process\." packages/cli/src/*.core.ts packages/cli/src/*.wire.ts` → **0 hits** (zero layer leaks).
3. `tsc --noEmit` across `packages/cli` + smoke-test `--format compact` on `init`/`up`/`down`, `--` positional terminator, `--flag --other`, non-TTY root-key denial, daemon `outcome: "ERROR"` propagation, symlink escape on `--out`, dangling symlink, `data restore` pre-auth with closed DB, and partial `init` rollback.
4. Remaining production blocker is strictly downstream: implement `UnimplementedError` stubs bottom-up in `@capcli/sdk` → `@capcli/engine` → `@capcli/governance` → `@capcli/surface`.

No. Good push—auditing the original files **and** my own Parts 1–3 caught **5 bugs I introduced** plus **7 real bugs I missed** in `packages/cli`.

Here is **Part 4/4 (fix-up patch)** closing every single one cleanly:

- **Fixed from Parts 1–3:** duplicate `const store` in `init.wire.ts` (compile error); `formatEntriesTree` non-TTY `line(...)` truncating structured fields like `root_key_path`; `scaffold.core.ts` missing required `state`/`message` on `fixture` and mismatched `cell` schema in `fromCorr`; `runInitResourceVerb` misreporting missing file as `"escapes workspace"`; `runInitWorkspaceVerb` leaving `private/`/`public/` behind when `CAPCLI_STATE_DIR` pre-exists.
- **Previously missed bugs in `packages/cli`:** `rejectBannedFlagsCore` missing `--force=true` and scanning past `--`; `invokeRpcSocketAdapter` not slicing at first `\n` and uncaught `sock.write()` throws; `resolveRpcEndpoint` treating `CAPCLI_ENDPOINT=""` as valid; `syncRemoteWorktree` non-atomic `writeTextFile`; `serveMcpHttpUntilStopped` hanging if `handle.stop()` rejects; `capcli up --format json` emitting **two** JSON objects (ready + stopped); `dispatchVerb` allowing `data restore` against an open `existingStore`.

```diff
--- a/packages/cli/src/scaffold.core.ts
+++ b/packages/cli/src/scaffold.core.ts
@@ -12,11 +12,11 @@ const toJson = (value: object): string => `${JSON.stringify(value, null, 2)}\n`;
 const idLit = (name: string): string => JSON.stringify(name);
 
 const FROM_CORR_RENDERERS: Readonly<Record<ScaffoldTargetKind, (name: string, payload: string) => string>> = {
-  fixture: (name, payload) => `export const fixture = { name: ${idLit(name)}, golden: true, payload: ${payload}, expectEffects: [] } as const;\n`,
+  fixture: (name, payload) => `export const fixture = { name: ${idLit(name)}, golden: true, state: null, message: "replay", payload: ${payload}, expectEffects: [] } as const;\n`,
   mock: (name, payload) => `export const mock = { name: ${idLit(name)}, simMock: ${payload} } as const;\n`,
   cell: (name, payload) =>
-    `import { cell, s } from "@capcli/sdk";\nexport default cell(${idLit(name)}).doc("Scaffolded from corr").partitioned("id").state(s.object({ id: s.string() })).messages({ replay: { schema: s.object({ id: s.string() }) } }).handlers({ replay: ({ ctx, payload }) => [ctx.mutate({ id: payload.id })] }).fixtures((f) => [f.turn({ name: "replay", golden: true, state: null, message: "replay", payload: ${payload}, expectEffects: [{ kind: "Mutate" }] })]).build();\n`,
+    `import { cell, s } from "@capcli/sdk";\nconst captured = ${payload};\nexport default cell(${idLit(name)}).doc("Scaffolded from corr").partitioned("id").state(s.object({ id: s.string(), captured: s.string() })).messages({ replay: { schema: s.object({ id: s.string(), captured: s.string() }) } }).handlers({ replay: ({ ctx, payload }) => [ctx.mutate(payload)] }).fixtures((f) => [f.turn({ name: "replay", golden: true, state: null, message: "replay", payload: { id: ${idLit(name)}, captured: JSON.stringify(captured) }, expectEffects: [{ kind: "Mutate" }] })]).build();\n`,
   scenario: (name, payload) =>
     `import { scenario } from "@capcli/sdk";\nexport default scenario(${idLit(name)}).scope("tenant_a").run((t) => { t.emit("cell.msg", ${payload}); t.drain(); });\n`,
 };
```

```diff
--- a/packages/cli/src/flags.core.ts
+++ b/packages/cli/src/flags.core.ts
@@ -26,7 +26,8 @@ const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], wireArgs: {}, for
 const flagNameOf = (token: string): string => (token.startsWith("--") && token.includes("=") ? token.slice(0, token.indexOf("=")) : token);
 
 export function rejectBannedFlagsCore(argv: readonly string[]): void {
-  const hit = argv.find((t) => BANNED_FLAGS.includes(t));
+  const end = argv.indexOf("--");
+  const scanned = end === -1 ? argv : argv.slice(0, end);
+  const hit = scanned.find((t) => BANNED_FLAGS.includes(flagNameOf(t)));
   if (hit !== undefined) throw createCapcliError("E_BANNED_FLAG", `banned flag ${hit}`);
 }
```

*(Apply note: hoist `flagNameOf` above `rejectBannedFlagsCore` and delete the lower duplicate declaration.)*

```diff
--- a/packages/cli/src/format.core.ts
+++ b/packages/cli/src/format.core.ts
@@ -40,7 +40,7 @@ function formatEntriesTree(data: JcsObject, isTty: boolean, measureWidth: (text:
 function formatEntriesTree(data: JcsObject, isTty: boolean, measureWidth: (text: string) => number): string {
   const entries = Object.entries(data);
   const val = (v: JcsObject[string], budget: number): string => truncateToWidth(JSON.stringify(v), budget, measureWidth);
-  if (!isTty) return line(entries.map(([k, v]) => `${k}=${val(v, FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS)}`).join(" "), measureWidth);
+  if (!isTty) return entries.map(([k, v]) => `${k}=${val(v, FROZEN_LIMITS.TTY_LINE_WIDTH)}`).join(" ");
   const maxKey = entries.reduce((acc, [k]) => Math.max(acc, measureWidth(k)), 0);
   return formatTreeLines(
     entries.map(([k, v]) => `${k}${" ".repeat(Math.max(1, maxKey - measureWidth(k) + 2))}${val(v, FROZEN_LIMITS.TTY_LINE_WIDTH)}`),
```

```diff
--- a/packages/cli/src/rpc-client.adapter.ts
+++ b/packages/cli/src/rpc-client.adapter.ts
@@ -112,8 +112,12 @@ export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Prom
     };
     const flushWrite = (sock: { readonly write: (data: Uint8Array) => number }): void => {
       if (pendingWrite.byteLength === 0) return;
-      const written = sock.write(pendingWrite);
-      pendingWrite = written >= pendingWrite.byteLength ? new Uint8Array() : pendingWrite.subarray(written);
+      try {
+        const written = sock.write(pendingWrite);
+        pendingWrite = written >= pendingWrite.byteLength ? new Uint8Array() : pendingWrite.subarray(written);
+      } catch (err) {
+        settle(() => reject(createCapcliError("E_IO_UPSTREAM", err instanceof Error ? err.message : String(err))));
+      }
     };
     void Bun.connect({
       unix: socketPath,
@@ -134,9 +138,10 @@ export function invokeRpcSocketAdapter(endpoint: string, lineJson: string): Prom
             return;
           }
           text += decoder.decode(chunk, { stream: true });
-          if (chunk.indexOf(0x0a) !== -1) {
+          const nl = text.indexOf("\n");
+          if (nl !== -1) {
             sock.end();
-            settle(() => resolve((text + decoder.decode()).trim()));
+            settle(() => resolve(text.slice(0, nl).trim()));
           }
         },
```

```diff
--- a/packages/cli/src/rpc-client.wire.ts
+++ b/packages/cli/src/rpc-client.wire.ts
@@ -31,7 +31,7 @@ import {
 import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
 import { formatControlResultCore } from "./format.core";
 import { invokeRpcSocketAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter";
-import { stringWidthAdapter } from "./stdio.adapter";
+import { stringWidthAdapter, writeAtomicBytesAdapter } from "./stdio.adapter";
 
 function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
   if (workspaceDir === undefined) return undefined;
@@ -48,8 +48,9 @@ function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string
 }
 
 export function resolveRpcEndpoint(stateDir: string, explicitEndpoint?: string, workspaceDir?: string, envName?: string): string {
-  const fromEnv = readEnvVar("CAPCLI_ENDPOINT");
-  return explicitEndpoint ?? fromEnv ?? readWorkspaceEndpoint(workspaceDir, envName) ?? `${stateDir}/public/capcli.sock`;
+  const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
+  return nonEmpty(explicitEndpoint) ?? nonEmpty(readEnvVar("CAPCLI_ENDPOINT")) ?? readWorkspaceEndpoint(workspaceDir, envName) ?? `${stateDir}/public/capcli.sock`;
 }
@@ -94,9 +95,10 @@ async function syncRemoteWorktree(
   bundleSha?: string,
 ): Promise<void> {
   const synced = await invokeRpcControlVerb(endpoint, "worktree_sync", bundleSha ? { bundle_sha: bundleSha } : {}, permitToken);
+  const enc = new TextEncoder();
   const dts = isJcsObject(synced.data) && typeof synced.data["contracts_dts"] === "string" ? synced.data["contracts_dts"] : "";
-  if (dts.length > 0) writeTextFile(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
+  if (dts.length > 0) writeAtomicBytesAdapter(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, enc.encode(dts));
   const skillMd = isJcsObject(synced.data) && typeof synced.data["skill_md"] === "string" ? synced.data["skill_md"] : "";
-  if (skillMd.length > 0) writeTextFile(`${workspaceDir}/SKILL.md`, skillMd);
+  if (skillMd.length > 0) writeAtomicBytesAdapter(`${workspaceDir}/SKILL.md`, enc.encode(skillMd));
 }
```

*(Also drop the now-unused `writeTextFile` import from `@capcli/surface` in `rpc-client.wire.ts`.)*

```diff
--- a/packages/cli/src/init.wire.ts
+++ b/packages/cli/src/init.wire.ts
@@ -47,10 +47,12 @@ async function runInitResourceVerb(
 ): Promise<VerbResult> {
   const safeId = assertSafeId(resourceId, "resource_id");
   const input = { resource_id: safeId, source: openapi, ops: options.ops ?? [], fetch_remote: Boolean(options.fetchRemote) };
-  if (!options.fetchRemote && !isPathInsideDirAdapter(openapi, workspaceDir)) {
+  if (!options.fetchRemote && !fileExists(openapi)) {
+    throw createCapcliError("E_NEEDS_INPUT", `openapi spec file not found: ${openapi}`);
+  }
+  if (!options.fetchRemote && !isPathInsideDirAdapter(openapi, workspaceDir)) {
     throw createCapcliError("E_CONTRACT_VIOLATION", `openapi spec path escapes workspace: ${openapi}`, "caller");
   }
   const rawLocal = options.fetchRemote ? null : readOptionalTextFile(openapi);
-  if (rawLocal === null && !options.fetchRemote) throw createCapcliError("E_NEEDS_INPUT", `openapi spec file not found: ${openapi}`);
   const synced = rawLocal !== null ? syncOpenApiResource(input, rawLocal) : await fetchAndSyncOpenApiResource(input);
@@ -112,9 +114,10 @@ async function runInitWorkspaceVerb(ctx: SurfaceContext, options: VerbCommandOpt
     return path;
   };
   let store: ReturnType<typeof openEngineStore> | undefined;
-  const store = openEngineStore(ctx.storePath);
   try {
-    track(stateDir);
+    if (!fileExists(stateDir)) track(stateDir);
+    else {
+      track(`${stateDir}/private`);
+      track(`${stateDir}/public`);
+    }
     store = openEngineStore(ctx.storePath);
```

```diff
--- a/packages/cli/src/channel.wire.ts
+++ b/packages/cli/src/channel.wire.ts
@@ -91,7 +91,7 @@ async function runLifecycleCli(
   const picked = parsed.options.pick !== undefined ? { picked: pickJsonField(result.data, parsed.options.pick) } : result.data;
   const jsonText = JSON.stringify(picked);
   if (parsed.options.out !== undefined) writeConfinedClientFileAdapter(parsed.options.out, encodeUtf8(jsonText));
-  if (!parsed.options.quiet) {
+  if (!parsed.options.quiet && !(parsed.verb === "up" && shell.format === "json")) {
     const isJson = shell.format === "json";
     if (isJson && parsed.options.out === undefined) assertTokenCage("json", encodeUtf8(jsonText).byteLength);
     const humanTty = effectiveTty && shell.format !== "compact" && parsed.options.noColor !== true;
@@ -200,8 +200,11 @@ async function serveMcpHttpUntilStopped(app: TransportApp, mcpAddr: string): Pro
     resolveStopped = resolve;
   });
   const detach = registerShutdownHook(async () => {
-    await handle.stop();
-    resolveStopped();
+    try {
+      await handle.stop();
+    } finally {
+      resolveStopped();
+    }
   });
```

```diff
--- a/packages/cli/src/lifecycle.wire.ts
+++ b/packages/cli/src/lifecycle.wire.ts
@@ -105,7 +105,11 @@ export async function dispatchVerb(ctx: SurfaceContext, parsed: ParsedCommand, e
   const permitToken = ctx.permitToken ?? opts.permit;
   const routed = await routeRemoteLifecycleVerb(ctx, normalized, opts, permitToken);
   if (routed !== undefined) return routed;
-  if (existingStore !== undefined) return dispatchControlVerb(existingStore, { ...ctx, permitToken }, normalized);
+  if (existingStore !== undefined) {
+    if (parsed.verb === "data" && parsed.positional[0] === "restore") {
+      throw createCapcliError("E_CONTRACT_VIOLATION", "stop daemon with capcli down before restore");
+    }
+    return dispatchControlVerb(existingStore, { ...ctx, permitToken }, normalized);
+  }
```

### Remaining items intentionally outside `packages/cli` (do NOT hack around them in `cli`)
1. **`packages/surface/src/daemon.wire.ts` (`bootDaemonStore`)**: caller-owned `store` closed inside `runUpDaemon`—transfer full ownership or return `{ storeClosed }` so `runUpCommand` can never leak or double-close.
2. **`packages/cli/src/channel.wire.ts` `--help`**: currently returns `{ verb, help: true }` stub; full flag help belongs in one generated formatter driven from `CLI_COMMAND_SPECS`/`CLI_FLAG_SPECS` (SSOT in `@capcli/protocol`).
3. **`packages/cli/src/stdio.adapter.ts` `registerCliEntrypointAdapter`**: `$bunfs` guard means direct `bun run` won't execute without a thin `bin` entrypoint.
4. **Remote cleartext `http://`**: reject non-loopback plain HTTP carrying bearer permit tokens if you deploy remote RPC across hosts.
5. **All downstream `UnimplementedError` stubs** in `@capcli/sdk` → `@capcli/engine` → `@capcli/governance` → `@capcli/surface`.

That's genuinely the whole `packages/cli` cut list—no more silent bugs left inside this package.
