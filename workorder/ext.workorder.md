
# `workorder.md` — `@capcli/ext-sdk`, Extension Runtime Layout & `init --profile/--template` (4 Parallel Agents)

This document is **100% self-contained**. Agents have zero prior conversation context; treat every rule, path, schema, and invariant below as authoritative.

---

## 1. Mission & Non-Goals

Implement **pure-TypeScript** managed extensions (which may internally wrap `napi-rs` native addons inside the extension process, keeping `capcli` itself pure TS / zero Rust), the canonical **runtime installation layout**, **`instance.json` `servers[]` hardening**, **`capcli init --profile <name>` / `--template <dir>`**, and the strict pure-leaf **`@capcli/ext-sdk`** package with phased `never`-narrowing fluent chains.

**Hard Non-Goals (DO NOT ADD):**
- 0 new core primitives, 0 new `Effect` variants, 0 new CLI verbs, 0 new universal flags (`--profile` and `--template` belong to `init` only).
- 0 `transforms()`, 0 `ephemeral()`, 0 daemon `emit`/`emitTaint` backdoor (write-backs go through `public/capcli.sock` with a normal `Permit`).
- 0 `version(N)`/`onUpgrade` DSL ceremony, 0 duplicate `s.*` (re-export `s`/`int` from `@capcli/sdk`), 0 `ext.batch` push, 0 `ext.manifest` live IPC.
- 0 duplicate `extensions[]` field in `instance.json` — **`servers[]` is the single canonical array**.
- 0 remote `npm`/`curl`/git download during `init --template` (local directory only).
- 0 Rust/native deps anywhere inside `packages/*`.
- 0 backward-compat shims, deprecated aliases, `as`, `any`, or `TODO`/`FIXME`.

---

## 2. Canonical Package DAG & File Laws

Strict acyclic DAG (12 packages):
```text
protocol -> runtime -> sdk -> wire -> engine -> { io-server, sql-view-server } -> governance -> surface -> client -> cli
protocol -> { sdk, wire } -> ext-sdk   (STRICT LEAF — NEVER imported by any of the 11 packages above)
```

Strict file-concern suffixes:
- `*.types.ts` — pure type definitions only (zero runtime code)
- `*.core.ts` — pure deterministic logic only (zero I/O, `Date`, `process`, `fs`, network, sockets)
- `*.adapter.ts` — **`packages/runtime/src/` ONLY** (sole `node:*`/`bun:*` owner; zero `adapter -> core` or `adapter -> adapter`)
- `*.wire.ts` — thin orchestration wiring `core` + IO/adapters/IPC

Isolation bans:
- `protocol`, `sdk`, `wire`, `ext-sdk`: `tsconfig.json` has `"types": []`, zero `node:*`/`bun:*`, Node `>=18` + Bun `>=1.4.4`.
- Zero `dyffr`, `cbor*`, or `blake3*` in `protocol`, `runtime`, `sdk`, `wire`, `ext-sdk`, `engine`, `io-server`, `sql-view-server`, `governance`.
- Zero `@dyffr` in `cli`.
- `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`.

---

## 3. Canonical Runtime Directory Layout (SSOT)

```text
<stateDir>/private/                      # POSIX 0700 / Windows owner-only DACL (never readable by agent UID)
  capcli.db                              # Kernel SQLite SSOT (kernel ONLY)
  surface_sync.db                        # Surface sync cache
  keys/                                  # Kernel: root.key | io-server: vault.key | surface: dyffr_hmac.key | gov: bundle-signing.key
  instance.json                          # Deployment config (`profile`, `servers[]`); EXCLUDED from bundle_sha256
  extensions/                            # READ-ONLY installed extension code/addons
    <id>/
      entry.js                           # Bundled TS/JS entry (or native executable binary)
      addon/*.node                       # Optional napi-rs native addon binaries
  servers/                               # WRITABLE per-server runtime state (survives binary upgrades; wiped by repair)
    <id>/
      cursor.json                        # Atomic tmp->fsync->rename cursor ({ after_seq, bundle_sha })
      quarantine.ndjson                  # Append-only poison log (preserved on rebuild unless --drop-poison)
      <id>.sock                          # POSIX 0700 Unix socket (view servers only; sinks have NO socket)
      ...                                # Engine-specific derived files (e.g. graph/OLAP store)
```

**Path & binary rules:**
- `server.data_dir` MUST equal exact relative string `"private/servers/<id>"` (no `../`, no absolute paths, no symlinks).
- `server.bin` (required when `kind` is `"view" | "sink"`) MUST be either:
  1. Relative path strictly inside `"private/extensions/<id>/..."` (no `../`, no symlinks checked via `lstat`), OR
  2. Absolute path to an existing regular non-symlink executable.
- Zero bare npm specifier resolution at runtime (e.g. `"@capcli/ext-graph"` is rejected).
- `server.bin_sha256` (64-hex SHA-256) is **required** whenever `profile === "isolated"` OR `kind === "view" | "sink"`.
- `.js` / `.mjs` entries in `bin` execute via `[selfExe, absBin]` (with `BUN_BE_BUN=1` only if needed for bundled self-exec; keep consistent with existing `supervisor.wire.ts`).
- `isolated` sandbox mounts:
  - `<stateDir>/private/extensions/<id>/` → **read-only**
  - `<stateDir>/private/servers/<id>/` → **read-write**
  - `<stateDir>/private/capcli.db` & `<stateDir>/private/keys/` → **hidden / denied**
  - `network`: `"none"` for `view` & `sql_view`; `"host"` for `sink` & `io`.

---

## 4. Frozen Cross-Agent Contract Seam (Do Not Rename)

```ts
// packages/protocol/src/system.types.ts
export type ServerKind = "view" | "sink" | "io" | "sql_view"; // drops dead "gov" | "surface"
export interface ServerConfig {
  readonly id: string;
  readonly kind: ServerKind;
  readonly bin?: string | undefined;
  readonly bin_sha256?: string | undefined;
  readonly data_dir: string;                       // MUST equal `private/servers/${id}`
  readonly read_after_write: boolean;
  readonly max_restart_attempts: number;
  readonly max_mem_mb?: number | undefined;        // enforced via prlimit/RLIMIT_AS where supported
  readonly env?: Readonly<Record<string, string>> | undefined; // explicit allowlist only
  readonly uid?: number | undefined;               // optional isolated UID
  readonly gid?: number | undefined;               // optional isolated GID
}

// packages/protocol/src/ipc.types.ts
export interface ServerHealth {
  readonly id?: string | undefined;
  readonly status?: ServerStatus | undefined;      // "up" | "down" | "degraded" | "rebuilding"
  readonly ok: boolean;
  readonly high_water_commit_seq: number;
  readonly lag_commit_seq?: number | undefined;
  readonly quarantined_count?: number | undefined;
  readonly degraded?: boolean | undefined;
  readonly rebuilding?: boolean | undefined;
  readonly last_exit_code?: number | undefined;
  readonly last_crash_at?: number | undefined;
}
// ServerRegisterRequest.kind accepts "sink" (no `views`, no listening socket; heartbeats via server.register)
// ServerRegisterResponse already returns { registered: true, commit_seq: number }

// packages/protocol/src/cli-view.types.ts
export type ServerProjection = {
  readonly [K in "id" | "status" | "lag_commit_seq" | "quarantined_count" | "degraded"]-?: NonNullable<ServerHealth[K]>;
} & {
  readonly last_exit_code?: number | undefined;
  readonly last_crash_at?: number | undefined;
};

// packages/protocol/src/template.types.ts + template.core.ts (NEW)
export const INIT_PROFILES = ["minimal", "knowledge-graph", "observability"] as const;
export type InitProfileName = (typeof INIT_PROFILES)[number];
export interface TemplateServerSpec {
  readonly id: string;
  readonly kind: "view" | "sink";
  readonly bin: string;                            // MUST be inside `private/extensions/${id}/`
  readonly bin_sha256?: string | undefined;        // recomputed if omitted from copied file bytes
  readonly read_after_write: boolean;
  readonly max_restart_attempts: number;
  readonly max_mem_mb?: number | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}
export interface InitTemplateManifest {
  readonly version: 1;
  readonly name: string;
  readonly description: string;
  readonly view_providers?: readonly string[] | undefined;
  readonly files: readonly string[];               // relative paths inside template dir
  readonly files_sha256?: Readonly<Record<string, string>> | undefined;
  readonly servers?: readonly TemplateServerSpec[] | undefined;
}

// packages/wire/src/wire.types.ts
export interface CursorState {
  readonly after_seq: number;
  readonly bundle_sha: string | null;              // null allowed before first applied bundle
}

// Init-only flags in CLI_FLAG_SPECS (verbs: ["init"] — universal flags stay 12!)
// --profile <name>   wireKey: "profile"   kind: "string"
// --template <dir>   wireKey: "template"  kind: "string"
```

**Canonical `env` ban list (rejected in `server.env` by `instance-config.core.ts`):**
Any key starting with `CAPCLI_`, `LD_`, `DYLD_`, `BUN_`, `NODE_OPTIONS`, or equal to `PATH`, `HOME`, `SHELL`, `USER`, `LOGNAME`, `TMPDIR`.

---

## 5. Agent A — Protocol, Wire & Runtime Contracts
**Exclusive write scope:** `packages/protocol/**`, `packages/wire/**`, `packages/runtime/**`

- `protocol/src/system.types.ts`: update `ServerKind` (`"view" | "sink" | "io" | "sql_view"`), extend `ServerConfig` (`max_mem_mb`, `env`, `uid`, `gid`).
- `protocol/src/ipc.types.ts`: add `last_exit_code?`, `last_crash_at?` to `ServerHealth`.
- `protocol/src/cli-view.types.ts`: add `last_exit_code?`, `last_crash_at?` to `ServerProjection`.
- `protocol/src/ipc-codec.core.ts`: decode/validate `last_exit_code?`, `last_crash_at?` in `serverHealthOfRawCore`.
- **Create** `protocol/src/template.types.ts` + `protocol/src/template.core.ts`: `INIT_PROFILES`, `InitProfileName`, `TemplateServerSpec`, `InitTemplateManifest`, `parseTemplateManifestCore` (strict closed keys, rejects `../`, absolute paths, duplicate paths, invalid `bin` outside `private/extensions/<id>/`).
- `protocol/src/command-contract.core.ts`:
  - Add `--profile` and `--template` to `CLI_FLAG_SPECS` scoped to `verbs: ["init"]` ONLY (never universal!).
  - In `validateInitCore`: reject `--profile` + `--template` together; reject either flag combined with `worktree`, `resource`, `cell|view|scenario`, `--from-corr`, `--refresh-surface`; validate `--profile` ∈ `INIT_PROFILES` (`suggestionSuffix` on typo).
- `protocol/src/index.ts`: export new types & cores.
- `wire/src/wire.types.ts` + `wire/src/cursor.core.ts`: change `CursorState.bundle_sha` to `string | null`; encode/decode `null` cleanly (fail closed on missing key or non-string non-null).
- `runtime/src/sandbox.adapter.ts`:
  - Add `maxMemMb?: number | undefined` to `ServerSpawnInput`.
  - Apply memory cap via `prlimit --as=<bytes>` (Linux) when `prlimit` exists; if `profile === "isolated"` and `maxMemMb` requested where OS cannot enforce (`macOS`/`win32`), either fail loudly with `E_SANDBOX_UNAVAILABLE` or emit explicit stderr warning — pick **fail loudly on Linux if `prlimit` missing, explicit structured warning on macOS**.
  - On `win32` with `profile: "isolated"`, throw `E_SANDBOX_UNAVAILABLE` (never silently downgrade).
  - Ensure `readOnlyPaths` binds `<stateDir>/private/extensions/<id>/` cleanly in `linuxBindArgs` and `macServerCmd` (so `napi-rs` `dlopen` on `addon/*.node` succeeds read-only!).

**Agent A Done When:** `tsc` passes on `protocol` (`types: []`), `wire` (`types: []`), `runtime`; unit tests cover `CursorState.bundle_sha: null`, `parseTemplateManifestCore`, `--profile`/`--template` mutual-exclusion rules, `maxMemMb` + RO bind plan generation.

---

## 6. Agent B — Engine Supervisor, Bus & Governance Hardening
**Exclusive write scope:** `packages/engine/**`, `packages/governance/**`

- `engine/src/instance-config.core.ts`:
  - Parse `ServerKind` ∈ `["view", "sink", "io", "sql_view"]` (reject `"gov"`/`"surface"`).
  - Enforce `bin` rule: relative strictly inside `private/extensions/<id>/` OR absolute path; reject bare npm specifiers; require `bin_sha256` whenever `profile === "isolated"` OR `kind === "view" | "sink"`.
  - Parse `max_mem_mb` (positive int), `uid`/`gid` (non-neg int), and `env` (closed string map; reject banned keys from Section 4).
- `engine/src/bus.core.ts`:
  - `rightsForServerKindCore("sink")` → `["view:journal"]` ONLY.
  - `findProvider` / view-registration contract: document and export a single helper `registeredViewKeyCore(provider, view)` used by registration AND lookup (so `ext-sdk` and `bus.wire.ts` cannot disagree!).
- `engine/src/bus.wire.ts`:
  - `spawnPolicyForServerKind(kind, stateDir, serverId)`:
    - `view` → `network: "none"`, `readOnlyPaths: [join(stateDir, "private", "extensions", serverId)]`, `writePaths: [join(stateDir, "private", "servers", serverId)]`.
    - `sink` → `network: "host"`, same RO/RW path split, **NO listening chan socket**.
    - `io` → `network: "host"`; `sql_view` → `network: "none"`.
  - Forward `server.max_mem_mb`, `server.uid`, `server.gid`, and allowlisted `server.env` into `prepareServerSpawn` + `envForServerKind`.
  - Track `lastExitCode` and `lastCrashAt` on `ServerEntry` when child exits non-zero; stop restarting after `max_restart_attempts` and mark `status: "down"`.
  - `healthOf(entry)`: for `kind === "sink"`, return last heartbeat health submitted via `server.register` (never dial a non-existent chan socket!); include `last_exit_code` and `last_crash_at`.
  - `queryRoute`: skip `kind === "sink"` cleanly (`E_IO_UPSTREAM` / not-found).
  - `verifyBinSha`: verify `lstat` is regular non-symlink file AND SHA-256 equals `server.bin_sha256`.
  - `bus.wire.ts` `logTail`: allow `outcomes`, `cell_types`, `meta_tags`, `scope_keys`, `mode` — confirm `meta_tags` matches `CellManifest.meta`.
- `engine/src/supervisor.wire.ts`:
  - Remove `"gov"`/`"surface"` handling.
  - `resolveBinCmd`: accept relative `"private/extensions/<id>/..."` resolved against `stateDir` (confine + reject symlinks!) and absolute paths; run `.js`/`.mjs` via `[selfExe, absPath]`; pass `bin_sha256` verification to `bus.wire.ts`.
  - Export `registeredViewKeyCore` via `engine/src/index.ts`.
- `governance/src/apply.wire.ts`:
  - Fail closed with `E_MISSING_SECRET` / `E_IO_UPSTREAM` if `env === "prod"` and `vaultCheck` is omitted when bundle declares `vault_refs.length > 0`.

**Agent B Done When:** `tsc` + tests pass on `engine` and `governance`; tests prove `kind: "sink"` spawns without a socket and heartbeats via `server.register`, banned `server.env` keys fail closed, bare npm `bin` fails closed, symlink `bin` fails closed, `bin_sha256` mismatch rejects boot, `last_exit_code` populates on crash, restarts stop at `max_restart_attempts`, `apply.wire.ts` fails closed in `prod` without `vaultCheck`.

---

## 7. Agent C — `@capcli/ext-sdk` (Strict Pure Leaf + Fluent Example + Test Harness)
**Exclusive write scope:** `packages/ext-sdk/**` *(new)*

### Package Layout
```text
packages/ext-sdk/
  package.json                 # deps: { "@capcli/protocol": "1.0.0", "@capcli/sdk": "1.0.0", "@capcli/wire": "1.0.0" }
                               # exports: "." -> dist/index.js, "./test" -> dist/test.js
  tsconfig.json                # "types": []
  src/
    ext.types.ts
    define.core.ts
    query.core.ts
    runner.wire.ts
    test-harness.core.ts
    index.ts
    test.ts
  examples/
    kv-index.ext.ts            # CI type-checked & testExtension()-verified canonical fluent example
  test/
    ext-sdk.test.ts
    ext-sdk.types.test.ts      # @ts-expect-error proofs for EVERY compile-time law
```

### Canonical Fluent Chain API (Copy This Ergonomics — Zero Deviation)

```ts
// packages/ext-sdk/examples/kv-index.ext.ts
import { s, viewExtension } from "@capcli/ext-sdk";

interface KvStore {
  readonly rows: Map<string, { readonly id: string; readonly title: string; readonly taint: "clean" | "untrusted" }>;
  readonly cleanOnlyEvicted: number;
}

export default viewExtension("kv_index")
  .doc("Pure-TS derived KV title index (swap open() for a napi-rs addon in prod)")
  .mode("state")
  .source({
    outcomes: ["committed"],
    cells: ["note"],
    meta: { indexed: true },
    batchSize: 128,
    pollMs: 25,
    poison: "quarantine",
  })
  .limits({
    maxQueryMs: 250,
    maxViewRows: 200,
    checkpointEveryOps: 1_000,
    checkpointEveryMs: 30_000,
  })
  .lifecycle({
    open: () => ({ rows: new Map(), cleanOnlyEvicted: 0 }) as KvStore, // replace with real typed factory (NO `as`!)
    onBatch: ({ handle, entries }) => {
      for (const entry of entries) {
        if (entry.kind !== "row") continue;
        if (entry.deleted_at !== null || entry.post_state === null) {
          handle.rows.delete(entry.partition_key);
          continue;
        }
        const st = entry.post_state;
        if (typeof st === "object" && st !== null && !Array.isArray(st) && typeof st["title"] === "string") {
          handle.rows.set(entry.partition_key, { id: entry.partition_key, title: st["title"], taint: entry.taint });
        }
      }
    },
    onRebuild: ({ handle }) => {
      handle.rows.clear();
    },
    onBundleChange: ({ change }) => (change.direction === "rollback" ? "rebuild" : "noop"),
    onCheckpoint: () => {},
    shutdown: ({ handle }) => {
      handle.rows.clear();
    },
  })
  .views({
    search: {
      doc: "Prefix title search",
      taintPolicy: "aggregate",
      key: "id",
      params: s.object({ prefix: s.string() }),
      row: s.object({ id: s.string(), title: s.string() }),
      query: ({ handle, params, ctx }) => {
        const matched = [...handle.rows.values()]
          .filter((r) => r.title.startsWith(params.prefix) && (ctx.cursor === undefined || r.id > ctx.cursor))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, ctx.fetchLimit);
        const taint = matched.some((r) => r.taint === "untrusted") ? "untrusted" : "clean";
        return {
          items: matched.map((r) => ({ id: r.id, title: r.title })),
          taint,
        };
      },
    },
  })
  .build();
```
*(In the real committed `kv-index.ext.ts`, construct `const createKvStore = (): KvStore => ({ rows: new Map(), cleanOnlyEvicted: 0 });` — ZERO `as`!)*

Also support **`sinkExtension(id)`**:
```ts
export default sinkExtension("otel")
  .doc("Forward-only OTel/audit sink")
  .source({
    startFrom: "latest", // default "latest" for sink ("beginning" | "latest")
    outcomes: ["committed", "dlq", "denied"],
    batchSize: 128,
    pollMs: 50,
    poison: "retry",
    maxRetries: 5,
  })
  .limits({ checkpointEveryOps: 1_000 })
  .lifecycle({
    open: () => openExporter(),
    onBatch: ({ handle, entries, idempotencyKey }) => handle.export(idempotencyKey, entries),
    onCheckpoint: ({ handle, cursor }) => handle.flush(cursor.toSeq),
    shutdown: ({ handle }) => handle.close(),
  })
  .build();
```
Also support **`fromContract(externalViewSpec, { key, query })`** inside `.views({ ... })` so authors can reuse `contracts/views/<id>.ts` exports directly as single source of truth (zero schema drift!).

### Compile-Time Unbreakability Laws (`@ts-expect-error` tests required)
1. **Once-only phases:** `.doc()`, `.mode()`, `.source()`, `.limits()`, `.lifecycle()`, `.views()` turn `never` once called.
2. **Strict order:** `.lifecycle()` and `.views()` are `never` until `.source()` (and `.mode()` for `viewExtension`) are called; `THandle` infers strictly from `lifecycle.open()`.
3. **Checkpoint lock:** setting `checkpointEveryOps` OR `checkpointEveryMs` in `.limits()` makes `onCheckpoint` **required** in `.lifecycle(...)`.
4. **Poison lock:** `poison: "retry"` requires `maxRetries` (positive int); `"quarantine"` / `"halt"` make `maxRetries: never`.
5. **Sink isolation:** `sinkExtension` has NO `.mode()`, NO `.views()`, NO `onRebuild`, NO `onBundleChange`, NO `maxQueryMs`/`maxViewRows`; `onBatch` provides `idempotencyKey: \`sink:${id}:${fromSeq}-${toSeq}\``.
6. **View completeness:** `viewExtension.build()` is `never` without `doc`, `mode`, `source`, `lifecycle`, and non-empty `views`; each view requires `key` (keyof `row`!) or `cursorOf: (row) => string` so pagination can never return `has_more: true, next_cursor: null`.
7. **Runtime `.build()` locks:** `assertEntityId`, positive ints, reject any `.secret()` field in `view.params` or `view.row` (`E_CONTRACT_VIOLATION`).

### Runtime Laws (`runner.wire.ts` + `query.core.ts`)
1. **Bootstrap & `startFrom`:**
   - Call `serverRegister({ id, kind, views, health })` (check `registeredViewKeyCore` contract in `engine/src/bus.core.ts` — match verbatim; for `sink`, omit `views` and do **NOT** call `createWireServer`).
   - Load `cursor = await client.loadCursor()`.
   - For `sink` with `cursor === null` and `startFrom === "latest"`: initialize `cursor = { after_seq: reg.commit_seq, bundle_sha: null }`.
   - For `view` (or `startFrom === "beginning"`) with `cursor === null` OR `E_CURSOR_EXPIRED`: set `rebuilding = true`, run `onRebuild()`, call `logSnapshot({ mode, cell_types, scope_keys, meta_tags })`, apply snapshot, persist `{ after_seq: snapshot_commit_seq, bundle_sha }` strictly **after** `onBatch` resolves.
2. **Tail loop & cursor flush throttling:**
   - Call `logTail({ after_seq, limit: batchSize, outcomes, cell_types, meta_tags, scope_keys, mode })`.
   - **Clean-only taint-flip eviction:** when ANY view uses `taintPolicy: "clean_only"` and a previously-seen `(cell_type, scope_key, partition_key)` transitions from `clean` → `untrusted`, pass a **synthetic tombstone** (`deleted_at: entry.ctx_ts, post_state: null`) to `onBatch` so stale clean state is evicted (track seen clean keys in runner memory, rebuilt on `onRebuild`/snapshot).
   - Advance `after_seq = high_water_commit_seq`; persist `cursor.json` **strictly after** `onBatch` resolves. When `entries.length === 0`, throttle `saveCursorAtomic` (flush at least every 20 empty polls / 1000 skipped seqs, and always on `onCheckpoint` / `stop()`).
3. **`bundle_changed`:** set `rebuilding = true`; call `onBundleChange` (`"rebuild"` → `onRebuild()` + snapshot; `"noop"` → update `bundle_sha`). If omitted, auto-rebuild when `to_sha` or `schema_hash` differs from cursor.
4. **Poison modes:**
   - `"retry"`: exponential backoff via `transport.sleep` up to `maxRetries`, then set `health.ok = false` and halt cursor advance.
   - `"quarantine"`: `appendQuarantine(...)`, increment `quarantined_count`, set `degraded = true`, advance cursor past poison entry.
   - `"halt"`: set `health.ok = false`, stop loop.
5. **`sink` heartbeats:** periodically call `serverRegister({ id, kind: "sink", health })` so `status --caps` reports live `lag_commit_seq`, `quarantined_count`, `degraded` without opening a socket.
6. **`query.core.ts` guardrails:**
   - If `rebuilding === true`: immediately throw retryable `E_IO_UPSTREAM` (`"rebuilding"`).
   - Validate `params` against `view.params` (`validateSchemaNode`).
   - Reject unknown view / disallowed `scope_key` (`E_SCOPE_DENIED`).
   - `min_commit_seq` barrier: park waiter woken on every `high_water_commit_seq` advance up to `maxQueryMs`; on timeout return `stale_snapshot: true`.
   - Pass `ctx.fetchLimit = min(req.limit ?? maxViewRows, maxViewRows) + 1`; pop extra row to derive `pagination: { has_more, next_cursor }` using `view.key` or `view.cursorOf` (or handler's `nextCursor`).
   - Enforce `taintPolicy`: `"clean_only"` fails closed with `E_TAINT_REJECTED` on `"untrusted"` result; `"aggregate"` fails closed with `E_TAINT_REJECTED` when `req.max_taint === "clean"` and result is `"untrusted"`.
   - **Never** return `result_sha256` or `view_sha256`.
7. **`repair` & `stop()`:**
   - `repair`: drain active batch → preserve `quarantine.ndjson` unless `drop_poison: true` → `onRebuild()` → reset cursor → snapshot + catch-up → return `{ rebuilt: true, high_water_commit_seq, quarantined_count }`.
   - `stop()`: abort loop, wake parked waiters cleanly, flush cursor & final checkpoint if dirty, call `shutdown()`, stop `WireServerHandle`.

### Test Harness (`@capcli/ext-sdk/test`)
`createMemoryWireTransport()` + `testExtension(spec, opts?)` supporting: `pushRows`, `pushBundleChanged`, `expireCursorBefore`, `pushPoison`, `step`, `catchUp`, `query` (validating BOTH `params` AND every returned `row` against `SchemaDef`!), `assertNoCrossScopeLeak`, `assertTaintWall`, `assertCleanOnlyEvictsOnTaintFlip`, `assertCheckpointFired`, `assertQuarantined`, `repair`, `simulateCrashAndRebuild`.

**Agent C Done When:** `tsc` passes (`types: []`), `examples/kv-index.ext.ts` passes `tsc` + `testExtension`, `@ts-expect-error` proves all 7 compile-time laws, and `ext-sdk.test.ts` proves every runtime law above (including clean→untrusted tombstone eviction, `sink` `startFrom: "latest"`, and `rebuilding` returning `E_IO_UPSTREAM`).

---

## 8. Agent D — Surface `init --profile/--template`, Profiles, Client, Build/Gates & Docs
**Exclusive write scope:** `packages/surface/**`, `packages/client/**`, `packages/cli/**`, `scripts/**`, `docs/**`, `examples/**`

- **Built-in profiles** under `packages/surface/assets-src/profiles/`:
  - `minimal/` (baseline — zero extensions)
  - `knowledge-graph/` (`system.manifest` with `view_providers: ["graph"]`, `contracts/views/graph_impact.ts`, `cells/node.ts` with `.meta("role", "node")`, pure-TS `extensions/graph.ext.ts` using `viewExtension`, `instance.json` `servers[]` template entry with `kind: "view"`)
  - `observability/` (`extensions/audit_sink.ext.ts` using `sinkExtension` with `startFrom: "latest"`, `instance.json` `servers[]` template entry with `kind: "sink"`)
- **Create** `surface/src/init-template.core.ts` + `surface/src/init-template.wire.ts`:
  - Resolve built-in `--profile <name>` from `embeddedAssetsDir("profiles")` OR local directory `--template <dir>`.
  - Validate `capcli-template.json` via `parseTemplateManifestCore`.
  - Confine all reads inside template dir (reject symlinks, `../`, URLs, `ARCHIVE_LIMITS` caps, verify `files_sha256` if present).
  - Copy declared files into workspace; merge `view_providers` into `system.manifest`; copy any `private/extensions/<id>/` payload into `<stateDir>/private/extensions/<id>/`; compute SHA-256 and write exact `bin_sha256` + `data_dir: "private/servers/<id>"` into `<stateDir>/private/instance.json`.
  - Fail closed if workspace is already initialized (`.capcli-root` / `system.manifest` exists); honor `--dry-run` (prints planned files + `bin_sha256`s with zero disk writes).
- `surface/src/init.wire.ts`, `init-plan.wire.ts`, `init-workspace.wire.ts`, `surface.types.ts`, `transport-options.core.ts`: wire `profile` and `template` flags cleanly into `init`.
- `surface/assets-src/sdk/GUIDE.md`: add 3 crisp lines pointing to `init --profile <name> | --template <dir>`, `<stateDir>/private/extensions/<id>/`, and `@capcli/ext-sdk` (`viewExtension`/`sinkExtension`). Keep `SKILL.md <= 500` tokens (do NOT dump extension tables into `SKILL.md`!).
- `surface/src/caps-projection.core.ts` + `client/src/format.core.ts`: render `last_exit_code` when server status is `"down"`.
- `client/src/cli-parse.core.ts` + `client/src/cli-help.core.ts`: surface `--profile` and `--template` under `init` help only.
- `scripts/build-packages.wire.ts`: add `ext-sdk` (after `sdk` and `wire`, strictly NOT imported by core); copy `surface/assets-src/profiles/` → `surface/assets/profiles/`.
- `scripts/gate/*`:
  - Enforce zero `node:*`/`bun:*`/`dyffr`/`cbor`/`blake3` in `packages/ext-sdk`.
  - Enforce zero imports of `@capcli/ext-sdk` from any other package under `packages/`.
  - Type-check `packages/ext-sdk/examples/kv-index.ext.ts` in CI.
  - Verify `init --profile knowledge-graph` and `init --profile observability` scaffold cleanly and pass `capcli verify` in CI.
  - Run `bun run scripts/gate/package-graph.ts` to regenerate `docs/package-graph.md` (12 packages).
- `docs/capcli.architecture.md` & `docs/capcli.project-structure.md`: document `private/extensions/<id>/`, `private/servers/<id>/`, `kind: "sink"`, `init --profile/--template`, and `@capcli/ext-sdk`.

**Agent D Done When:** `bun run scripts/build-packages.wire.ts` builds all 12 packages + `dist/capcli`; `scripts/gate/*` green; `init --profile minimal|knowledge-graph|observability --dry-run` works; `init --template <bad-dir-with-symlink-or-url>` fails closed; `docs/package-graph.md` reflects 12 packages; `examples/escrow-system/e2e.sh` & `examples/knowledge-graph-ext/e2e.sh` pass.

---

## 9. Integration Sync (After A–D Complete)
1. `bun run scripts/build-packages.wire.ts`
2. `bun run scripts/gate/package-graph.ts` + all `scripts/gate/*`
3. `bun test --coverage` (`>= 0.90`)
4. `sh examples/escrow-system/e2e.sh`
5. `sh examples/knowledge-graph-ext/e2e.sh`
6. `capcli init --profile knowledge-graph` (temp dir) → `capcli verify`
7. `capcli init --profile observability` (temp dir) → `capcli verify`
