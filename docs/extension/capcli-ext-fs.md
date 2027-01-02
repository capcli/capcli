
# `capcli-ext-fs` — Synthetic Filesystem Extension Specification (v1)

> **Status:** Locked Design Baseline  
> **Ownership:** In-repo extension package at `extensions/capcli-ext-fs`, a workspace member running as a separate host process over the seams in `@capcli/surface`, `@capcli/engine`, and `@capcli/protocol`; `@capcli/sdk`, `@capcli/ext-sdk`, `@capcli/governance`, `IpcMethod`, and `SKILL.md` carry no mount surface  
> **Model:** Plan 9 synthetic filesystem — live lens over `capcli.db`, zero disk copies, zero split brain

---

## 1. Thesis & Hard Boundaries

`capcli-ext-fs` mounts `capcli` state and `views/*.sql` as pure end-data files so humans (VS Code, Finder) and agent harnesses (`cat`, `rg`, `jq`, `sed -i`, `rm`) operate directly on business data without bypassing `Permit`, `taint`, `require_clean`, or `journal`.

### Invariants
1. **Seam boundary:** The extension lives at `extensions/capcli-ext-fs` and runs as a separate host process outside `private/servers/<id>/`. `@capcli/sdk`, `@capcli/ext-sdk`, `@capcli/governance`, `IpcMethod`, and `SKILL.md` carry no mount surface. The daemon control RPC serves exactly six permit-authenticated verbs — `blob_put`, `worktree_sync`, `down`, `bundle.schema`, `log.snapshot`, `log.tail` — of which this mount consumes `bundle.schema`, `log.snapshot`, and `log.tail`, plus settled `emit --wait` returning `commit_seq` and `state_epoch`. `blob_put` (right `blob:put`) and `worktree_sync` (right `verify` or `apply`) serve workspace clients, not the mount. `@capcli/runtime` provides the generic TCP listen and interval timer primitives the extension host process consumes. No other core surface exists for the mount.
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
- Bypassing `Permit`, `taint`, `require_clean`, or `journal`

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
- Composable-module entities keep their authored `<ns>__<id>` names verbatim as `cell_type`, `view_id`, and mount directory/file names (`kb__node/`, `kb__item_list.toon`): exactly one `__` separator between valid snake_case segments is accepted, while `___`, leading/trailing `_`, uppercase, punctuation, and reserved names (`constructor`, `prototype`, `con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`, `private`, `modules`) reject. `bundle.schema` carries no `module`/`visibility` stamps on cells or views, and registry cells carry none either: `SystemManifest.modules[].exports` is the sole visibility SSOT, resolved at read time through the single protocol resolver `resolveModuleFieldsCore`; the mount decoder rejects unknown stamp fields closed.
- `field_classes` is derived from `state_schema` by dotted path (`secret` > `noise` > `volatile` > `key` for `concurrency.partition_by` fields > `identity` for `refCell` fields > `semantic`).
- Each message carries `require_clean`, optional `require_right`, optional `transitions`, and its payload `schema`.
- `resources`, `vault_refs`, `endpoints`, and `fixtures` are never returned.

### Read Plane (`log.snapshot` + `log.tail`)
- Both verbs require the `view:journal` right and are scope-locked to the permit `scope_key`; a payload `scope_key` only narrows within it.
- Module `private` rows are visible on this plane in v1: `private` is call/SQL-view/surface encapsulation, not confidentiality from `view:journal`, `bundle.schema`, or this mount, so private cell directories and rows serve like any other cell under the mount permit's scope and taint rules; writes to a `private` cell still go through `emit` admission and reject `E_CONTRACT_VIOLATION` (`EINVAL`) from outside the module.
- `max_taint` is `clean_only`, fail-closed: the mount always requests `max_taint: "clean"` — snapshot omits untrusted rows, and tail emits a redacted eviction marker with `post_state: null` for untrusted rows, so a `clean` → `untrusted` flip evicts the row from the index without leaking its bytes. Config accepts only `max_taint: "clean"`; `max_taint: "untrusted"` rejects at startup and no config value exposes untrusted rows.
- Snapshot is paginated: `limit <= 200`, `after_key` requests the next page, `next_cursor` carries the continuation. Page 1 fixes `snapshot_commit_seq`; after replaying all pages the mount tails with `after_seq = snapshot_commit_seq`. Pages may drift while tailing; replay plus tail converge through idempotent `(cell_type, pk, state_epoch)` upsert.
- Row `state_epoch` is canonical post-write on both verbs: `log.snapshot` rows carry the partition's current live epoch and `log.tail` rows carry the live epoch after the committed turn — the same value, applied directly with no epoch arithmetic. Index upsert compares snapshot and tail epochs identically: a row applies iff its `state_epoch` exceeds the indexed epoch (equal-epoch taint eviction markers excepted), and baselines/fences use the indexed post-write epoch as-is. A committed delete turn journals `deleted_at` at the turn timestamp; tail tombstones carry `deleted_at != null` with `post_state: null`, distinct from orphan rows (`post_state: null`, `deleted_at: null`, clean taint). Orphan rows stay hidden from the namespace with their epoch retained, and a recreate fences at the orphan epoch. Deletes journaled before `deleted_at` existed surface as orphans and fence identically.
- `mode: "history"` is denied on the control RPC, and `limit` above `200` is rejected.
- The in-memory state index is bounded: `max_rows` defaults to `100000` rows (valid range `1..1000000`). Crossing the ceiling fails `E_CURSOR_EXPIRED` (NFS `ESTALE`) naming the ceiling and cell/partition; a failed rebuild leaves the previous index generation serving, and no partial generation swaps in.
- View files cache by `(view_id, bundle_sha256, generation, stamp)` where the stamp is the `key_cell` cell cursor (`viewStamp`: the highest `commit_seq` applied for the view's `key_cell`, or the global cursor when the view declares no `key_cell`) — a write to an unrelated cell does not invalidate the cached view bytes.

### Write Plane (`emit --wait`)
- A settled mutating `emit --wait` returns `commit_seq` and `state_epoch`; a deduplicated retry returns `deduplicated: true` and omits both. Admission resolves the dedup key before the epoch fence, so a retry carrying its original `expected_epoch` deduplicates instead of failing `E_STALE_FENCE`.
- A fence mismatch fails `E_STALE_FENCE` with structured `expected` and `actual` epoch values; `.last_error` consumes those fields, never prose.
- Tombstone recreate contract: `ctx.delete()` increments the epoch, so the live epoch after delete is the tombstone epoch. Recreate passes `expected_epoch` equal to the tombstone epoch; `expected_epoch: 0` is valid only for a partition that has never existed. The recreated partition lands at tombstone epoch + 1, monotonic across delete/recreate cycles.

### Profile & Permission Compliance
- Internal IPC (`IpcMethod`) deliberately omits `signal.emit`. All mutations dial `public/capcli.sock` or `--rpc-addr` using an attenuated `Permit` (`CAPCLI_FS_PERMIT`).
- Under `profile: "isolated"`, managed servers cannot bind arbitrary workspace mounts or network egress (`data_dir` jailed to `<state>/private/servers/<id>/`). `capcli-ext-fs` therefore runs as a separate host process exposing its loopback mount endpoint.
- Automated peer write-backs follow `docs/SPEC.md` §1.4 (`taint: untrusted`, `require_clean: false` bridge messages, `srv:<id>:<commit_seq>` dedup key). Operator/harness mounts carry the caller's own attenuated `Permit` and inherit its exact `scope_key`, `rights[]`, `taint`, and `turn_budget`.
- Writes to `require_clean: true` targets from an `untrusted` `Permit` fail synchronously with `E_TAINT_REJECTED` (`EACCES`).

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
  .last_error                # ro JSON: mount-global last error { seq, code, exit_code, path, remedy, next_command } or {} when clear
```

### Field Projection
- Default projection reads `bundle.schema` `field_classes` and includes **`key | identity | semantic`** only.
- `.secret()` (already masked at journal commit), `.noise()`, and `.volatile()` are stripped from default end-data files.
- `taintView`:
  - `clean_only` *(default, v1)* — untrusted rows omitted from namespace
  - `xattr` — untrusted rows visible with `user.capcli.taint=untrusted` — **deferred to v2; not implemented in v1**
  - `dir_shard` — separates `clean/` and `untrusted/` subtrees — **deferred to v2; not implemented in v1**

  v1 serves `clean_only` only. The `xattr` and `dir_shard` views are v2 scope: no v1 config value, mount option, or namespace layout exposes untrusted rows through either view.

---

## 4. Mount Driver Contract

- **v1 locked driver:** **Loopback NFSv3** (`127.0.0.1:<port>`). Native on macOS and Linux with zero kernel extensions (no macFUSE kext).
- Driver boundary stays pluggable for FUSE3 (Linux) and WinFsp (Windows) without changing codecs, index, or write logic.

### Atomic Edit & `sed -i` Semantics
Flush triggers are a complete `DATA_SYNC`/`FILE_SYNC` write, `COMMIT`, and `RENAME`. Writes buffer in memory until a stable write completes the document (`fsync()`), `COMMIT` (explicit commit op), or `RENAME` onto the target path; `close()` alone never emits, and the buffer stays keyed to its path for a later flush trigger. A stable chunk whose buffered bytes are not yet a complete valid document is held: the `WRITE` reply carries stable flag `UNSTABLE` (`0`) with status `0`, zero emits run, and `.last_error` stays clear until `COMMIT` or a completing chunk decides the document; `COMMIT` on still-malformed bytes rejects `EINVAL` and sets `.last_error` then. The `WRITE` reply stable flag is `FILE_SYNC` (`2`) only when the write committed, `UNSTABLE` (`0`) otherwise. A `stable_how` outside `0..2` rejects `EINVAL`.

**Read-your-buffer (uncommitted writes):** Write buffers are mount-global, keyed by path — not per-client, per-handle, or per-open. While a buffer exists for a row or temp path, `READ` and `GETATTR` on that path return the buffered bytes and buffered size to every client of the mount, ahead of committed index content; `_all.jsonl`/`_all.toon` streams and view files always render committed index state and never include uncommitted buffers. Reading a buffered row file returns the buffered bytes and, in the same operation, records the read baseline from the committed index row (epoch + committed doc) — never from the buffer — so the flush fence is a committed-state CAS: a concurrent commit after that read moves the live epoch and the flush rejects `ESTALE` with the buffer retained, and no rename-aside/read/rename-back dance exists or is needed. A buffered path with no committed row records no baseline and flushes as a create fenced at the index epoch. NFSv3 has no `close()` operation and the mount synthesizes none: closing a file descriptor, unmounting a client, or an `UNSTABLE` write leaves the buffer intact under its path until a flush trigger (stable `WRITE` completing the document, `COMMIT`, `RENAME` onto the target) commits it, `REMOVE` of a temp/buffer path discards it, or the host process exits. A failed flush retains the buffer (a failed `RENAME` restores it under the source path and restores any prior target buffer), so the next `READ` still returns the uncommitted bytes and a corrected retry needs no re-upload; a successful flush deletes the buffer and baseline, refreshes the index to at least the settled `commit_seq`, and only then returns success, so the next `READ` returns committed truth. Concurrent writers to one path share the one buffer: writes splice into it by offset in arrival order, and the flush fence (baseline epoch) decides which commit lands — the loser rejects `ESTALE` with its buffer retained.

Row file names are canonical percent-escaped partition keys only. An unescaped, double-escaped, or otherwise non-canonical row name does not resolve, and `CREATE`, `RENAME`, and `COMMIT` against a non-canonical row name reject `EINVAL`.

1. `READ` of a target records a short-lived baseline `{ epoch, doc, content_sha256, captured_at }` from the committed index row, with bounded TTL, surviving temp-file renames — including when the bytes returned are the uncommitted buffer (read-your-buffer above). `LOOKUP`, `GETATTR`, and directory scans never create or refresh a baseline.
2. A stable write or `COMMIT` on a target path flushes its buffer through `update(prev, next)` against the baseline `epoch`; a missing, expired, or stale baseline against an existing target rejects blind overwrite with `ESTALE`, and another writer's commit stays intact. A create against a target with no live row needs no baseline and fences at the index epoch: tombstone epoch after delete, orphan epoch for a hidden orphan row, `0` only for a partition that has never existed.
3. Unknown/dotfile temp names (e.g. `sedXXXXXX`, `.foo.tmp`) buffer purely in memory — creating a temp file **never** emits a signal.
4. On `RENAME` (`rename(tmp -> <model>/<pk>.<ext>)`):
   - Existing `<pk>`: consume baseline `epoch` + `prev_doc` and invoke `update(prev, next)`. Missing, expired, or stale baseline rejects blind overwrite with `ESTALE`.
   - New `<pk>`: invoke `create(doc)` with `expected_epoch: 0` for a never-existing partition, or the tombstone epoch when recreating after delete (§2).
5. On `unlink(<model>/<pk>.<ext>)`: invoke `delete(prev)` (soft-delete tombstone via cell's `ctx.delete()` message).
6. Successful settled `emit --wait` refreshes the in-memory index to `>= commit_seq`, using the returned `commit_seq`, before returning success so an immediate `cat` reflects the committed state.

---

### `.last_error` Concurrency

`.last_error` is one mount-global slot — not per-client, per-path, or per-permit (the mount itself is one `Permit` + one `scope_key`). Its payload is exactly `{ seq, code, exit_code, path, remedy, next_command }`, or `{}` when clear; `seq` is monotonic per set and never resets on clear, and `path` names the mount path whose operation failed. Every failure overwrites the slot atomically as one whole value: a concurrent `READ` returns either the complete prior JSON document or the complete new one, never a torn or merged record, and the file's NFS change attribute increments on every set and clear, giving readers a monotonic ordering signal for successive values. Last writer wins across all clients and operations (write-plane failures, view-query failures): a failure from one client replaces another client's unread error, and any successful settled emit, temp-buffer `REMOVE`, or held-incomplete stable write clears the slot to `{}`. `.last_error` is diagnostic surface only — the synchronous errno reply to the failing operation is authoritative, and no client blocks, queues, or retries based on `.last_error` contents.

### CLI Entrypoint

The host process entrypoint is `capcli-ext-fs` (`extensions/capcli-ext-fs/src/cli.wire.ts`, the package `bin`). It loads a JSON config file named by `--config` or `CAPCLI_FS_CONFIG`, bootstraps the state index, starts tail polling through the `@capcli/wire` `createChangefeedPoller` (`poll_interval_ms`, default `1000`, valid range `10..86400000`), binds the NFS listener on `127.0.0.1`, and prints the mount commands for the bound port. `SIGINT` and `SIGTERM` stop the listener and the poller and exit `0`. A bootstrap or bind failure exits nonzero with the diagnostic code on stderr and prints no mount command.

```sh
CAPCLI_FS_PERMIT=<permit> capcli-ext-fs --config fs.json --mountpoint <mountpoint>
```

```json
{ "endpoint": "<state>/public/capcli.sock", "port": 0, "scope_key": "tenant_a",
  "mounts": { "buyer": { "mode": "rw", "create": "register", "update": "rename" } } }
```

Config keys are exactly `endpoint`, `permit_env`, `mount_token_env`, `port`, `scope_key`, `max_taint`, `poll_interval_ms`, `mountpoint`, `owner_uid`, `owner_gid`, `allowed_uids`, and `mounts`; unknown keys reject at startup. `scope_key` is required: the mount serves exactly one scope. `mounts` values carry the mount-config shape of §6 with mapper values as message names; cells absent from `mounts` are read-only. `CAPCLI_FS_ENDPOINT`, `CAPCLI_FS_PORT`, and `CAPCLI_FS_MOUNTPOINT` override file values, and `--endpoint`, `--port`, and `--mountpoint` override the environment. The permit token comes from the environment variable named by `permit_env` (default `CAPCLI_FS_PERMIT`), never from the config file, and no file under `.capcli/` is read. `port: 0` binds an ephemeral port. File attributes carry the host process uid/gid, overridable per server through `owner_uid` and `owner_gid`. NFS admission is `AUTH_UNIX` only: the client uid must be in `allowed_uids` (default: the server process uid; on a platform with no process uid, `allowed_uids` or `owner_uid` is required and admission fails closed without one), `AUTH_NULL` credentials reject, and file handles are HMAC-signed and issued only under the token mount path, whose token comes from the environment variable named by `mount_token_env` (default `CAPCLI_FS_MOUNT_TOKEN`) or is generated per boot and printed in the mount command. On startup the CLI prints the mount form for the host platform and bound port, with `ro` unless any cell mount is `rw`; on Windows no kernel NFS mount command prints and the listener serves loopback TCP clients:

```sh
mount -t nfs -o vers=3,proto=tcp,port=<port>,mountport=<port>,ro,actimeo=0,noac,nolock 127.0.0.1:/<mount-token> <mountpoint>
mount_nfs -o vers=3,proto=tcp,port=<port>,mountport=<port>,ro,actimeo=0,noac,nolock 127.0.0.1:/<mount-token> <mountpoint>
```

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
| `json` (canonical JCS, RFC 8785) | `rw` | Encode canonical JCS, sorted keys, one trailing newline. Decode accepts human edits (pretty-printed, unsorted, spaced); duplicate keys and malformed input reject `EINVAL`; `strictCanonical: true` opts into canonical-only decode |
| `yaml` (YAML 1.2 Core Schema) | `rw` *(single-entity)* | Decoded output **must** pass strict `state_schema` validation; rejects Norway-problem/octal/date coercion |
| `jsonl` (1 record per line) | `ro` *(`rw` opt-in)* | Encode canonical JCS lines; decode accepts human-edited lines as `json` does, duplicate keys reject, `strictCanonical: true` opts into canonical-line-only decode. `rw` allowed only with `diffKey` (diff by PK, **never** line index) |
| `toon` (tabular compact) | `ro` *(strict)* | Positional/delimiter-sensitive; blocked from `rw` |
| Custom (CSV, TOML, Markdown frontmatter) | `ro` unless proven | Must pass lossless harness before `rw` |

### Mandatory Conformance Harness
Any codec claiming `mode: 'rw'` must pass before mount boot:
- `decode(encode(doc, schema), schema)` deep-equals `doc` across empty strings, nulls, escaped quotes, commas, newlines, Unicode, integers, floats, and booleans matching `no`/`on`/`0123`.
- Malformed bytes reject synchronously with `EINVAL` before RPC dispatch. Human-edited JSON (pretty-printed, unsorted, spaced) decodes to the canonical document; encode output stays canonical.

---

## 6. Extension Configuration

The host process reads one JSON config file (§4 CLI Entrypoint). Cell mounts key by cell type; mapper values are message names declared in `bundle.schema`. Views in `bundle.schema` promote automatically as top-level read-only files (§3) and take no mount entry.

```json
{
  "endpoint": "<state>/public/capcli.sock",
  "port": 0,
  "scope_key": "tenant_a",
  "max_taint": "clean",
  "mounts": {
    "risk_policy": { "mode": "rw", "format": "yaml", "create": "configure", "update": "configure", "delete": "reset" },
    "escrow_order": { "mode": "ro", "format": "json" }
  }
}
```

Cell mount keys are exactly `mode` (`ro` | `rw`), `format` (`json` | `yaml`), `create`, `update`, `delete`, `partial`, and `recreate`; unknown keys reject at startup, mapper message names must exist in `bundle.schema`, and cells absent from `mounts` are read-only. Write flush triggers are a complete stable write, `COMMIT`, and `RENAME` (§4); the taint view is `clean_only` (§3); conflicts reject `ESTALE` with the buffer retained (§4).

### Opt-In Cell Hints via `.meta('fs', ...)`
Cells may optionally declare mount defaults via existing `cell().meta('fs', { format, mode, path })` metadata in `cells/`, served verbatim by `bundle.schema` with zero kernel semantics. Extension-level `mounts` config always wins and can bind any cell without editing `cells/`.

`partial: true` validates present fields only: required fields relax recursively, every present field validates against its schema node and field class, and a present secret, noise, volatile, or unknown field rejects `EINVAL`. A cell holding secret fields at any depth requires `partial: true` with a patch update mapper. `recreate: true` is the sole retry path for a stale-fence write against a tombstone or orphan partition, fencing at the live epoch; stale fences never retry blindly.

---

## 7. Transaction Semantics & Error Mapping

All extension failures are one typed error, `FsDiagError` (`extensions/capcli-ext-fs/src/errno.core.ts`), carrying the diagnostic `code`, `nfsStatus`, and `exit_code`; codec, namespace, write-plane, transport, and XDR failures all surface through it — no parallel error classes exist.

### Atomicity
- **1 file = 1 cell partition = 1 atomic SQLite `BEGIN IMMEDIATE`.**
- Multi-row atomicity is achieved strictly by lifting the invariant into a single cell partition (per `docs/SPEC.md` §1.1). No cross-actor 2PC.
- `dedup_key = sha256(target + expected_epoch + canonical_payload)` ensures client retries never double-execute.
- Failed writes never commit phantom state: the index keeps committed truth, the uncommitted buffer stays readable at its path for correction/retry (§4 read-your-buffer), and the first `read()` after a successful flush or buffer discard returns committed truth.

### Diagnostic → POSIX Errno Mapping

| `capcli` Outcome / Code | Exit | POSIX Errno | `.last_error` |
|---|---:|---|---|
| Committed | `0` | `0` | cleared |
| Unmapped edit / `ro` mount / missing mapper | — | `EPERM` | valid messages + remedy |
| `E_PERMISSION_DENIED`, `E_TAINT_REJECTED`, `E_SCOPE_DENIED` | `1` | `EACCES` | missing right / taint rule |
| `E_CONTRACT_VIOLATION`, invalid schema/transition, bad YAML/JSON | `1` | `EINVAL` | field path + valid transitions |
| `E_BUDGET_EXHAUSTED` | `1` | `EDQUOT` | permit budget status |
| `E_STALE_FENCE`, `E_CAS_DRIFT`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`, missing read baseline | `4` | `ESTALE` | expected vs live epoch; re-read remedy |
| `E_WORKER_TIMEOUT`, `E_IO_UPSTREAM` | `5` | `EIO` | `trace_id` + retryability |
| `E_APPROVAL_REQUIRED`, `E_IO_AMBIGUOUS`, `E_WAIT_PARKED` | `6` | `EAGAIN` | `op_id` / `corr_id` + steward command |

---

## 8. Lifecycle & Rebuild Handling

- **Bootstrap:** paginated `log.snapshot` (`mode: "state"`, `limit <= 200`, `after_key` / `next_cursor`) hydrates the in-memory index at the `snapshot_commit_seq` fixed by page 1, before serving mount traffic; `log.tail` then runs from `after_seq = snapshot_commit_seq` (§2 drift and upsert rules apply).
- **Incremental updates:** `log.tail` applies upserts, tombstone evictions (`deleted_at != null`, `post_state: null`), and taint eviction markers (`post_state: null` under `max_taint: "clean"`).
- **Bundle cutover:** `bundle_changed` entries reach scope-locked tailers. On `bundle_changed` the mount re-reads `bundle.schema`, re-snapshots into a fresh in-memory tree, and swaps pointers atomically; the index generation increments and view caches keyed to bundle sha, `key_cell` stamp, and generation invalidate (§2). `registry.json` is not read by the mount; bootstrap, cutover, and rebuild use zero `.capcli/` access.
- **Cursor expiry:** `E_CURSOR_EXPIRED` triggers re-bootstrap from a fresh paginated `log.snapshot` at its new `snapshot_commit_seq`, then tail from `after_seq = snapshot_commit_seq`. The same code fires when the `max_rows` ceiling (default `100000`) is crossed or a rebuild does not settle; in both cases the previous index generation keeps serving (§2).
- **Stale handles across rebuild:** file handles carry the index generation, so every pre-rebuild handle fails `ESTALE` after a bundle rebuild and clients re-lookup by path or remount. The rebuild clears every write baseline: a rename or flush against an existing target under a pre-rebuild baseline fails `ESTALE`, and a fresh `READ` re-baselines under the new generation.

---

## 9. Build Order

1. **`FsCodec` + conformance harness** (`json`, `yaml`, `jsonl`, `toon` + round-trip gate).
2. **In-memory state index** fed by the `bundle.schema`, `log.snapshot`, and `log.tail` control verbs (`field_classes` stripping, atomic rebuild swap).
3. **Loopback NFSv3 read-only mount** (`readdir`, `getattr`, `open`, `read`, `.last_error`).
4. **Synchronous write plane** (flush-on-commit/rename, `unlink`, RPC `emit --expected-epoch --dedup-key --intent --wait`, errno table, read-your-writes wait).
