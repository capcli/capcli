
# `capcli-ext-fs` — Synthetic Filesystem Extension Specification (v1)

> **Status:** Locked Design Baseline  
> **Ownership:** In-repo extension package at `extensions/capcli-ext-fs`, a workspace member running as a separate host process over the seams in `@capcli/surface`, `@capcli/engine`, and `@capcli/protocol`; `@capcli/sdk`, `@capcli/ext-sdk`, `@capcli/governance`, `IpcMethod`, and `SKILL.md` carry no mount surface  
> **Model:** Plan 9 synthetic filesystem — live lens over `capcli.db`, zero disk copies, zero split brain

---

## 1. Thesis & Hard Boundaries

`capcli-ext-fs` mounts `capcli` state and `views/*.sql` as pure end-data files so humans (VS Code, Finder) and agent harnesses (`cat`, `rg`, `jq`, `sed -i`, `rm`) operate directly on business data without bypassing `Permit`, `taint`, `requireClean`, or `journal`.

### Invariants
1. **Seam boundary:** The extension lives at `extensions/capcli-ext-fs` and runs as a separate host process outside `private/servers/<id>/`. `@capcli/sdk`, `@capcli/ext-sdk`, `@capcli/governance`, `IpcMethod`, and `SKILL.md` carry no mount surface. `@capcli/surface`, `@capcli/engine`, and `@capcli/protocol` carry exactly three permit-authenticated daemon control RPC verbs — `bundle.schema`, `log.snapshot`, `log.tail` — plus settled `emit --wait` returning `commit_seq` and `state_epoch`. `@capcli/runtime` provides the generic TCP listen and interval timer primitives the extension host process consumes. No other core surface exists for the mount.
2. **One source of truth:** `capcli.db` + `journal` is the sole store. No stale disk copy, no `.capcli-shadow/`, no second Git repo, no `refs/notes/capcli`, no `fs.watch`.
3. **One rulebook:** `cells/` owns schemas, transitions, rights, and optional `.meta('fs', ...)` hints (served verbatim by `bundle.schema` with zero kernel semantics).
4. **End data first-class:** Files hold pure business fields only — zero `_meta` wrappers, zero engine columns. Temporal/spatial state lives out-of-band (mount namespace + in-memory handle state).
5. **Private namespace security:** `1 mount = 1 Permit = 1 scope_key`. Other tenants do not exist in the mount tree. Default taint visibility is `clean_only`.

### Non-Goals (Permanently Out)
- `.fs()` builder methods inside `@capcli/sdk`
- Adding `signal.emit` to internal kernel IPC (`IpcMethod`)
- Cross-actor 2PC or distributed SQL `ROLLBACK`
- Lossy `toon` `rw` or line-number-based `jsonl` `rw`
- Built-in web GUI / Prisma Studio clone
- Bypassing `Permit`, `taint`, `requireClean`, or `journal`

---

## 2. Architecture & Trust Boundary

```text
Human / Agent Harness (rg, jq, sed -i, rm, VS Code)
        │  POSIX syscalls (open, read, write, rename, unlink, readdir)
        ▼
capcli-ext-fs (extensions/capcli-ext-fs; separate host process, outside private/servers/<id>/)
  ├─ Schema plane: bundle.schema control verb (permit-filtered cells/views)
  ├─ Read plane:   log.snapshot + log.tail control verbs (right: view:journal)
  │                -> in-memory index stripped via bundle.schema field_classes
  └─ Write plane:  emit --expected-epoch --dedup-key --intent --wait
                   (settled result carries commit_seq + state_epoch)
        │  daemon control RPC + emit over public/capcli.sock | --rpc-addr
        ▼  authenticated with CAPCLI_FS_PERMIT; zero .capcli/ access
capcli daemon
```

All three planes dial `public/capcli.sock` or `--rpc-addr` with the attenuated `Permit` in `CAPCLI_FS_PERMIT`. The mount reads no file under `.capcli/`. Secret fields are redacted in snapshot, tail, and schema surfaces; a snapshot row whose cell type is absent from the active bundle carries `post_state: null`.

### Schema Plane (`bundle.schema`)
- Permit-filtered: a cell is included iff the permit holds a matching `emit:<cell>.*` / `emit:<cell>.<msg>` right, and a `view:journal` holder sees all cells; a view is included iff the permit holds `view:<viewId>`.
- Each cell carries `schema_ver`, `concurrency`, `state_schema`, `SchemaMeta` flags, cell `.meta` tags verbatim, and `retired`; each view carries `key_col`, optional `key_cell`, `optional_params`, and `columns`. The response carries `bundle_sha256` (`null` with no active bundle).
- `field_classes` is derived from `state_schema` by dotted path (`secret` > `noise` > `volatile` > `key` for `concurrency.partition_by` fields > `identity` for `refCell` fields > `semantic`).
- Each message carries `require_clean`, optional `require_right`, optional `transitions`, and its payload `schema`.
- `resources`, `vault_refs`, `endpoints`, and `fixtures` are never returned.

### Read Plane (`log.snapshot` + `log.tail`)
- Both verbs require the `view:journal` right and are scope-locked to the permit `scope_key`; a payload `scope_key` only narrows within it.
- `max_taint` defaults to `clean`: snapshot omits untrusted rows, and tail emits a redacted eviction marker with `post_state: null` for untrusted rows, so a `clean` → `untrusted` flip evicts the row from the index without leaking its bytes. Explicit `max_taint: "untrusted"` returns full untrusted entries.
- Snapshot is paginated: `limit <= 200`, `after_key` requests the next page, `next_cursor` carries the continuation. Page 1 fixes `snapshot_commit_seq`; after replaying all pages the mount tails with `after_seq = snapshot_commit_seq`. Pages may drift while tailing; replay plus tail converge through idempotent `(cell_type, pk, state_epoch)` upsert.
- Row `state_epoch` semantics differ by verb: `log.snapshot` rows carry the partition's current epoch; `log.tail` rows carry the pre-write epoch of the committed turn, so the epoch after applying a tail row is `state_epoch + 1`. Index upsert compares snapshot epochs directly and tail epochs plus one. A committed delete turn journals `deleted_at` at the turn timestamp; tail tombstones carry `deleted_at != null` with `post_state: null`, distinct from orphan rows (`post_state: null`, `deleted_at: null`).
- `mode: "history"` is denied on the control RPC, and `limit` above `200` is rejected.

### Write Plane (`emit --wait`)
- A settled mutating `emit --wait` returns `commit_seq` and `state_epoch`; a deduplicated retry returns `deduplicated: true` and omits both. Admission resolves the dedup key before the epoch fence, so a retry carrying its original `expected_epoch` deduplicates instead of failing `E_STALE_FENCE`.
- A fence mismatch fails `E_STALE_FENCE` with structured `expected` and `actual` epoch values; `.last_error` consumes those fields, never prose.
- Tombstone recreate contract: `ctx.delete()` increments the epoch, so the live epoch after delete is the tombstone epoch. Recreate passes `expected_epoch` equal to the tombstone epoch; `expected_epoch: 0` is valid only for a partition that has never existed. The recreated partition lands at tombstone epoch + 1, monotonic across delete/recreate cycles.

### Profile & Permission Compliance
- Internal IPC (`IpcMethod`) deliberately omits `signal.emit`. All mutations dial `public/capcli.sock` or `--rpc-addr` using an attenuated `Permit` (`CAPCLI_FS_PERMIT`).
- Under `profile: "isolated"`, managed servers cannot bind arbitrary workspace mounts or network egress (`data_dir` jailed to `<state>/private/servers/<id>/`). `capcli-ext-fs` therefore runs as a separate host process exposing its loopback mount endpoint.
- Automated peer write-backs follow `docs/capcli.architecture.md` §1.4 (`taint: untrusted`, `requireClean: false` bridge messages, `srv:<id>:<commit_seq>` dedup key). Operator/harness mounts carry the caller's own attenuated `Permit` and inherit its exact `scope_key`, `rights[]`, `taint`, and `turn_budget`.
- Writes to `requireClean: true` targets from an `untrusted` `Permit` fail synchronously with `E_TAINT_REJECTED` (`EACCES`).

---

## 3. Mount Layout

```text
<mountpoint>/
  risk_policy/
    _singleton.yaml          # rw pure end data (no _meta; .secret/.noise/.volatile stripped)
  buyer_profile/
    acct_9.json              # rw pure end data
    _all.jsonl               # ro stream (rg / jq / awk fast path)
  escrow_order/
    o_1042.json              # ro (0444) unless cell/mount defines transition mapper
    _all.jsonl               # ro stream
    _all.toon                # ro token-compact LLM digest
  escrow_queue.toon          # views/*.sql promoted as top-level read-only table
  .last_error                # ro JSON: last rejected write { code, exit_code, path, remedy, next_command }
```

### Field Projection
- Default projection reads `bundle.schema` `field_classes` and includes **`key | identity | semantic`** only.
- `.secret()` (already masked at journal commit), `.noise()`, and `.volatile()` are stripped from default end-data files.
- `taintView`:
  - `clean_only` *(default)* — untrusted rows omitted from namespace
  - `xattr` — untrusted rows visible with `user.capcli.taint=untrusted`
  - `dir_shard` — separates `clean/` and `untrusted/` subtrees

---

## 4. Mount Driver Contract

- **v1 locked driver:** **Loopback NFSv3** (`127.0.0.1:<port>`). Native on macOS and Linux with zero kernel extensions (no macFUSE kext).
- Driver boundary stays pluggable for FUSE3 (Linux) and WinFsp (Windows) without changing codecs, index, or write logic.

### Atomic Edit & `sed -i` Semantics (`writeOn: "file_sync_commit_rename"`)
Flush triggers are `FILE_SYNC`, `COMMIT`, and `RENAME`. Writes buffer in memory until `FILE_SYNC` (`fsync()`), `COMMIT` (explicit commit op), or `RENAME` onto the target path; `close()` alone never emits, and the buffer stays keyed to its path for a later flush trigger.

1. `open()` / `getattr()` / `read()` records a short-lived baseline `{ epoch, content_sha256, captured_at }` keyed by handle (and last-read path entry with bounded TTL to survive temp-file renames).
2. `FILE_SYNC` or `COMMIT` on a target path flushes its buffer through `update(prev, next)` against the baseline `epoch`; a missing baseline rejects blind overwrite with `ESTALE`.
3. Unknown/dotfile temp names (e.g. `sedXXXXXX`, `.foo.tmp`) buffer purely in memory — creating a temp file **never** emits a signal.
4. On `RENAME` (`rename(tmp -> <model>/<pk>.<ext>)`):
   - Existing `<pk>`: consume baseline `epoch` + `prev_doc` and invoke `update(prev, next)`. Missing baseline rejects blind overwrite with `ESTALE`.
   - New `<pk>`: invoke `create(doc)` with `expected_epoch: 0` for a never-existing partition, or the tombstone epoch when recreating after delete (§2).
5. On `unlink(<model>/<pk>.<ext>)`: invoke `delete(prev)` (soft-delete tombstone via cell's `ctx.delete()` message).
6. Successful settled `emit --wait` refreshes the in-memory index to `>= commit_seq`, using the returned `commit_seq`, before returning success so an immediate `cat` reflects the committed state.

---

## 5. Pluggable Format Codecs (`FsCodec`)

```ts
export interface FsCodec<Doc = unknown> {
  readonly id: string;
  readonly ext: string;
  readonly mode: 'ro' | 'rw';
  encode(input: Doc | readonly Doc[], schema: SchemaNode): Uint8Array;
  decode?(bytes: Uint8Array, schema: SchemaNode): Doc | readonly Doc[];
  diffKey?(row: Doc): string; // Required when mode === 'rw' on multi-row files
}
```

### Default Codec Matrix (v1)

| Codec | Default Mode | Round-Trip Rule |
|---|---|---|
| `json` (canonical JCS, RFC 8785) | `rw` | Lossless, strict types, sorted keys |
| `yaml` (YAML 1.2 Core Schema) | `rw` *(single-entity)* | Decoded output **must** pass strict `state_schema` validation; rejects Norway-problem/octal/date coercion |
| `jsonl` (1 record per line) | `ro` *(`rw` opt-in)* | `rw` allowed only with `diffKey` (diff by PK, **never** line index) |
| `toon` (tabular compact) | `ro` *(strict)* | Positional/delimiter-sensitive; blocked from `rw` |
| Custom (CSV, TOML, Markdown frontmatter) | `ro` unless proven | Must pass lossless harness before `rw` |

### Mandatory Conformance Harness
Any codec claiming `mode: 'rw'` must pass before mount boot:
- `decode(encode(doc, schema), schema)` deep-equals `doc` across empty strings, nulls, escaped quotes, commas, newlines, Unicode, integers, floats, and booleans matching `no`/`on`/`0123`.
- Malformed bytes reject synchronously with `EINVAL` before RPC dispatch.

---

## 6. Extension Configuration API

```ts
export default fsExtension('workspace_fs', {
  driver: nfsLoopback({ addr: '127.0.0.1:0' }),
  rpcEndpoint: 'unix://<state>/public/capcli.sock',
  permitEnv: 'CAPCLI_FS_PERMIT',
  writeOn: 'file_sync_commit_rename',
  taintView: 'clean_only',
  conflict: 'estale',
  intent: (op, path) => `fs:${op}:${path}`,
  codecs: [jsonJcsCodec(), yamlStrictCodec(), jsonlCodec(), toonCodec()],
  mounts: {
    risk_policy: {
      path: (row) => `risk_policy/${row.pk}.yaml`,
      format: 'yaml',
      mode: 'rw',
      fields: { pickClass: ['key', 'identity', 'semantic'] },
      create: (doc) => ['configure', doc],
      update: (_prev, next) => ['configure', next],
      delete: () => ['reset', {}],
    },
    escrow_order: {
      path: (row) => `escrow_order/${row.pk}.json`,
      format: 'json',
      mode: 'ro',
      alsoEmit: [
        { path: 'escrow_order/_all.jsonl', format: 'jsonl', mode: 'ro' },
        { path: 'escrow_order/_all.toon', format: 'toon', mode: 'ro' },
      ],
    },
    'view:escrow_queue': {
      path: () => 'escrow_queue.toon',
      format: 'toon',
      mode: 'ro',
    },
  },
});
```

### Opt-In Cell Hints via `.meta('fs', ...)`
Cells may optionally declare mount defaults via existing `cell().meta('fs', { format, mode, path })` metadata in `cells/`. Extension-level `mounts` config always wins and can bind any cell without editing `cells/`.

---

## 7. Transaction Semantics & Error Mapping

### Atomicity
- **1 file = 1 cell partition = 1 atomic SQLite `BEGIN IMMEDIATE`.**
- Multi-row atomicity is achieved strictly by lifting the invariant into a single cell partition (per `docs/capcli.architecture.md` §1.1). No cross-actor 2PC.
- `dedup_key = sha256(target + expected_epoch + canonical_payload)` ensures client retries never double-execute.
- Failed writes never leave phantom state in memory; the next `read()` returns actual committed truth.

### Diagnostic → POSIX Errno Mapping

| `capcli` Outcome / Code | Exit | POSIX Errno | `.last_error` |
|---|---:|---|---|
| Committed | `0` | `0` | cleared |
| Unmapped edit / `ro` mount / missing mapper | — | `EPERM` | valid messages + hint |
| `E_PERMISSION_DENIED`, `E_TAINT_REJECTED`, `E_SCOPE_DENIED` | `1` | `EACCES` | missing right / taint rule |
| `E_CONTRACT_VIOLATION`, invalid schema/transition, bad YAML/JSON | `1` | `EINVAL` | field path + valid transitions |
| `E_BUDGET_EXHAUSTED` | `1` | `EDQUOT` | permit budget status |
| `E_STALE_FENCE`, `E_CAS_DRIFT`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`, missing read baseline | `4` | `ESTALE` | expected vs live epoch; re-read hint |
| `E_WORKER_TIMEOUT`, `E_IO_UPSTREAM` | `5` | `EIO` | `trace_id` + retryability |
| `E_APPROVAL_REQUIRED`, `E_IO_AMBIGUOUS`, `E_WAIT_PARKED` | `6` | `EAGAIN` | `op_id` / `corr_id` + steward command |

---

## 8. Lifecycle & Rebuild Handling

- **Bootstrap:** paginated `log.snapshot` (`mode: "state"`, `limit <= 200`, `after_key` / `next_cursor`) hydrates the in-memory index at the `snapshot_commit_seq` fixed by page 1, before serving mount traffic; `log.tail` then runs from `after_seq = snapshot_commit_seq` (§2 drift and upsert rules apply).
- **Incremental updates:** `log.tail` applies upserts, tombstone evictions (`deleted_at != null`, `post_state: null`), and taint eviction markers (`post_state: null` under `max_taint: "clean"`).
- **Bundle cutover:** `bundle_changed` entries reach scope-locked tailers. On `bundle_changed` the mount re-reads `bundle.schema`, re-snapshots into a fresh in-memory tree, and swaps pointers atomically. `registry.json` is not read by the mount; bootstrap, cutover, and rebuild use zero `.capcli/` access.
- **Cursor expiry:** `E_CURSOR_EXPIRED` triggers re-bootstrap from a fresh paginated `log.snapshot` at its new `snapshot_commit_seq`, then tail from `after_seq = snapshot_commit_seq`.
- **Stale handles across rebuild:** active pre-rebuild write baselines fail `ESTALE` rather than writing against old schemas.

---

## 9. Build Order

1. **`FsCodec` + conformance harness** (`json`, `yaml`, `jsonl`, `toon` + round-trip gate).
2. **In-memory state index** fed by the `bundle.schema`, `log.snapshot`, and `log.tail` control verbs (`field_classes` stripping, atomic rebuild swap).
3. **Loopback NFSv3 read-only mount** (`readdir`, `getattr`, `open`, `read`, `.last_error`).
4. **Synchronous write plane** (`writeOn: 'file_sync_commit_rename'`, `unlink`, RPC `emit --expected-epoch --dedup-key --intent --wait`, errno table, read-your-writes wait).
