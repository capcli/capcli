# capcli-ext-fs

Synthetic filesystem extension for capcli, living in-repo at `extensions/capcli-ext-fs` as a workspace member. It depends on `@capcli/protocol`, `@capcli/client`, and `@capcli/runtime` at the pinned internal version `1.0.0`, plus `yaml`. The package is private and source-exported; the extension runs as a separate host process outside `private/servers/<id>/`, reads nothing under `.capcli/`, and reaches the daemon only through permit-authenticated control verbs and transport commands.

## CLI

The host process entrypoint is the package `bin`, `capcli-ext-fs` (`src/cli.wire.ts`):

```sh
CAPCLI_FS_PERMIT=<permit> capcli-ext-fs --config fs.json --mountpoint <mountpoint>
```

The config file is JSON, named by `--config` or `CAPCLI_FS_CONFIG`:

```json
{ "endpoint": "<state>/public/capcli.sock", "port": 0, "scopeKey": "tenant_a",
  "mounts": { "buyer": { "mode": "rw", "create": "register", "update": "rename" } } }
```

Config keys are exactly `endpoint`, `permitEnv`, `port`, `scopeKey`, `maxTaint`, `pollIntervalMs`, `mountpoint`, `ownerUid`, `ownerGid`, and `mounts`; unknown keys reject at startup. `mounts` values carry the mount-config shape with mapper values as message names, and cells absent from `mounts` are read-only. `CAPCLI_FS_ENDPOINT`, `CAPCLI_FS_PORT`, and `CAPCLI_FS_MOUNTPOINT` override file values, and `--endpoint`, `--port`, and `--mountpoint` override the environment. The permit token comes from the environment variable named by `permitEnv` (default `CAPCLI_FS_PERMIT`), never from the config file. The CLI bootstraps the state index, starts tail polling, binds the NFS listener on `127.0.0.1` (`port: 0` is ephemeral), and prints the Linux `mount -t nfs` and macOS `mount_nfs` commands for the bound port, with `ro` unless any cell mount is `rw`. `SIGINT` and `SIGTERM` stop the listener and the poller and exit `0`; a bootstrap or bind failure exits nonzero with the diagnostic code on stderr and prints no mount command. File attributes carry the host process uid/gid unless `ownerUid` and `ownerGid` override them. Taint visibility in v1 is `clean_only`; the `xattr` and `dir_shard` taint views are deferred to v2 and no v1 config value exposes them.

## Codecs and Conformance

| Codec | Mode | Contract |
|---|---|---|
| `json` | `rw` | Canonical JCS (RFC 8785) through `@capcli/protocol` `canonicalizeJcs`, `parseJcs`, and `assertStrictJcs`. Encode emits canonical JCS with sorted keys and one trailing newline. Decode accepts human edits: pretty-printed, unsorted, and spaced JSON decode to the same document. Malformed, duplicate-key, non-finite, and schema-invalid input rejects `CodecError` `EINVAL`. `strictCanonical: true` is explicit opt-in and rejects every non-canonical byte form. |
| `yaml` | `rw` | Single-entity YAML 1.2 core schema through `yaml` v2 with `uniqueKeys` and `strict` parsing. Anchors, aliases, tags, plain merge keys, duplicate keys, multi-document input, and non-string map keys reject `EINVAL`. Decoded values pass `validateSchemaNode` before return. Encode sorts map keys deterministically. Core schema keeps `no`, `yes`, `on`, and `off` as strings, parses unquoted `0123` as the integer `123`, keeps dates as strings, and quoted `"0123"` round-trips as a string. |
| `jsonl` | `ro`, `rw` with `diffKey` | One JSON row per line; encode emits canonical JCS lines. Without `diffKey`, decode and diff reject `EPERM`. With `diffKey`, decode accepts human-edited lines (pretty spacing, unsorted keys) exactly as `json` decode does, validates every line against the row schema, reports malformed and duplicate-key lines by line number, and rejects duplicate keys inside a line; `strictCanonical: true` opts into canonical-line-only decode. `diff` computes created, updated, and deleted rows by primary key, never by line index, and rejects duplicate keys. |
| `toon` | `ro` | Strict tabular digest. Line 1 is `#!toon/1`, line 2 lists the schema top-level properties in schema order, and each following line carries one row. Cells join with commas. Strings escape backslash, comma, newline, and carriage return with a backslash prefix; numbers and booleans use canonical JCS spelling; nested objects and arrays use escaped canonical JCS; `null` encodes as `\N`, an absent optional field encodes as `\A`, and an empty string encodes as an empty cell. Decode always rejects `EPERM`. |

Every codec validates values against the supplied `SchemaNode` through `validateSchemaNode` on encode and decode. `CodecError` carries an errno-style `code` (`EINVAL` or `EPERM`), a `fieldPath` for schema failures, and a `line` for jsonl failures. Malformed bytes reject synchronously with `EINVAL` before any RPC dispatch.

The conformance harness is the boot gate for `rw` codecs: `assertConformance(codec, schema, docs)` requires `decode(encode(doc, schema), schema)` to deep-equal `doc` with strict type distinction (`1` differs from `"1"`, `null` differs from an absent field), requires `ro` decode to reject `EPERM`, and requires supplied malformed byte cases to reject `EINVAL`. `CONFORMANCE_CORPUS` and `CONFORMANCE_SCHEMA` cover the empty string, `null`, escaped quotes, commas, newlines, Unicode, integers, floats, booleans, the strings `"no"`, `"yes"`, `"on"`, `"off"`, and `"0123"`, empty and populated arrays, and nested objects.

## Schema and State Index

`createRpcInvoker({ endpoint, permitEnv })` addresses `public/capcli.sock` or a `--rpc-addr` endpoint and reads the permit token from `CAPCLI_FS_PERMIT` by default. The token travels as the control-verb permit token and the transport auth header; it is never logged and no file under `.capcli/` is read. `bundle.schema`, `log.snapshot`, and `log.tail` run as daemon control verbs returning `{ state_modified, data }`; the adapter returns `data`. View reads run as the transport `query` command with `args.view` and `args.params` as canonical JSON, and rows come from the response frame `items` array.

`FsStateIndex` depends only on the injected `RpcInvoker` interface. Bootstrap fetches `bundle.schema` with strict closed-shape decoding, drains `log.snapshot` pages at `limit: 200` through `after_key` and `next_cursor` with `max_taint: "clean"` by default, fixes `snapshot_commit_seq` from page 1, and tails from `after_seq = snapshot_commit_seq`. Rows apply monotonically by `(cell_type, partition_key, state_epoch)`; a stale or equal epoch never regresses a newer row. Stored docs carry `key | identity | semantic` fields only, with `secret`, `noise`, and `volatile` stripped at any depth through dotted `field_classes` paths. Tombstones retain `{ state_epoch, deleted_at }` with the doc evicted, and `expectedEpochFor` returns the live epoch, the tombstone epoch, or `0` for a partition that has never existed. Orphan rows (`post_state: null`, `deleted_at: null`, clean taint) stay hidden from the namespace with their epoch retained in the index; a recreate fences at the orphan epoch, never at `0`. Deletes journaled before `deleted_at` existed surface as orphans under the same rule. An orphan whose cell is absent from the schema is omitted entirely. A clean-default tail eviction marker evicts the doc and retains the epoch marker, so a stale clean row cannot resurrect it and a later clean row at a higher epoch re-enters.

`bundle_changed` tail entries and `E_CURSOR_EXPIRED` both rebuild into a fresh index and swap the pointer atomically: readers keep the old index during the rebuild, and a failed rebuild keeps the old index and surfaces the typed error. `syncOnce()` applies one tail batch and advances the cursor to `high_water_commit_seq`. `start()` and `stop()` poll on an injected timer at `pollIntervalMs` (default `1000`), never overlap syncs, and record failures in `lastError` without retry loops. Permit and scope errors propagate as `FsTransportError` with the wire diagnostic code and remedy.

`queryView(viewId, params)` projects rows through the view column field classes and caches by view and canonical params keyed to the bundle sha, index cursor, and index generation they were read under; any committed write that advances the cursor, and any bundle rebuild, invalidates the cached rows, so a view file reflects writes after the next sync. A view absent from `bundle.schema` for the permit rejects before dispatch.

## Loopback NFSv3 Read-Only Server

`FsNfsServer` serves the state index as a synthetic read-only tree over ONC RPC v2 (RFC 1057), MOUNTv3, and NFSv3 (RFC 1813) on TCP, bound to `127.0.0.1` only, with hand-rolled XDR and record-marking fragment reassembly. No UDP, no NFSv4, no portmapper registration: the mount port and the NFS port are the same listener port. `AUTH_NULL` and `AUTH_UNIX` credentials are accepted and every other flavor is rejected with `AUTH_ERROR`; loopback binding is the trust boundary, and the permit-scoped index is the authorization boundary.

The root holds one directory per cell type, one `<view>.toon` file per view, and `.last_error`. A cell directory holds `<pk>.json` per live row (or `<pk>.yaml` when the cell `meta` carries the `fs` format hint `yaml` or the server `cellFormats` override names `yaml`), plus `_all.jsonl` and `_all.toon`. Tombstone, orphan, and evicted rows are absent. Directories carry mode `0555`, files `0444`; `ACCESS` grants read and lookup bits only and every mutating procedure (`SETATTR`, `WRITE`, `CREATE`, `MKDIR`, `SYMLINK`, `MKNOD`, `REMOVE`, `RMDIR`, `RENAME`, `LINK`, `COMMIT`) returns `NFS3ERR_ROFS`. File handles are opaque and self-describing with an integrity checksum and carry the index generation: a bundle rebuild increments the generation, every pre-rebuild handle returns `NFS3ERR_STALE`, and clients re-lookup by path or remount. A tampered handle or a handle whose row has left the namespace also returns `NFS3ERR_STALE`. Row file names are canonical percent-escaped partition keys only (`<escaped-pk>.json`); an unescaped, double-escaped, or otherwise non-canonical name does not resolve, and `CREATE`, `RENAME`, and `COMMIT` against a non-canonical row name reject `NFS3ERR_INVAL`. Attributes are always current from the index: size is the encoded byte length, the change attribute moves with row `commit_seq` and `state_epoch`, and `READDIR`/`READDIRPLUS` cookie verifiers fingerprint the directory generation, so a changed directory mid-pagination returns `NFS3ERR_BAD_COOKIE`. Clients mount with attribute caching disabled so every lookup and stat reaches the server:

```sh
mount -t nfs -o vers=3,proto=tcp,port=<port>,mountport=<port>,ro,actimeo=0,noac,nolock 127.0.0.1:/ <mountpoint>
mount_nfs -o vers=3,proto=tcp,port=<port>,mountport=<port>,ro,actimeo=0,noac,nolock 127.0.0.1:/ <mountpoint>
```

The first command is the Linux form, the second the macOS form. `.last_error` carries canonical JSON `{ code, exit_code, path, remedy, next_command }` for the last rejected operation and `{}` when clear; a failed view query returns `NFS3ERR_IO` and sets `.last_error`. The proof in this package is a no-root XDR client harness over real loopback TCP covering MOUNT, `GETATTR`, `LOOKUP`, `ACCESS`, `READ`, `READDIR`, `READDIRPLUS`, `FSSTAT`, `FSINFO`, `PATHCONF`, read-only rejection of every mutating procedure, stale handles, fragmented and pipelined records, and malformed-input survival. A real kernel mount on macOS and Linux is unproven until run on those systems.

## Write Plane

Cells are read-only by default; read-only behavior holds without `rw` mount config. A cell becomes writable through explicit mount config passed to `FsNfsServer` with an `RpcInvoker`:

```ts
const server = new FsNfsServer(index, {
  port: 0,
  invoker,
  mounts: {
    risk_policy: {
      mode: "rw",
      format: "yaml",
      create: (doc) => ["configure", doc],
      update: (_prev, next) => ["configure", next],
      delete: () => ["reset", {}],
    },
  },
});
```

Mount config validates against `bundle.schema` at construction: an `rw` cell absent from the schema rejects, a string mapper naming a message absent from the cell messages rejects, and an `rw` cell whose `field_classes` contain `secret` at any depth requires `partial: true` with a patch update mapper, because secret fields are redacted in snapshots and stripped from the mount projection; full-state overwrite of a secret cell is rejected by construction. A missing mapper for an operation rejects that operation `EPERM` with the valid message names in `.last_error`. Function mapper message names validate at flush against `bundle.schema`.

Writes buffer in memory keyed by logical path, single-writer per path. `CREATE` on temp names and target names, `WRITE` at offsets with sparse zero-fill and a buffer size cap (`FBIG`), and `SETATTR` size truncate or extend all touch only the buffer; creating a temp file never emits. Flush triggers are exactly `RENAME` onto a target path, `COMMIT` on a target path, and a complete `DATA_SYNC` or `FILE_SYNC` `WRITE` on a target path; `UNSTABLE` writes buffer only and require `COMMIT`. A stable write whose buffered bytes are not yet a complete valid document is held: the `WRITE` reply carries stable flag `UNSTABLE` (`0`) and status `0`, no emit runs, and `.last_error` stays clear, so the kernel sends the remaining chunks and then `COMMIT`; `COMMIT` on still-malformed bytes rejects `EINVAL`, sets `.last_error`, and retains the buffer. The `WRITE` reply stable flag is `FILE_SYNC` (`2`) only when the write committed, and `UNSTABLE` (`0`) otherwise, including held stable chunks and temp-file writes. A `stable_how` outside `0..2` rejects `EINVAL` with `.last_error` set and zero emits. NFSv3 has no `close()` and nothing emits on close; the buffer stays keyed to its path for a later flush trigger. `REMOVE` on a live target emits the delete mapper; `REMOVE` on a temp buffer discards it. Rename of a committed target to another partition or across cells rejects `EPERM` as non-atomic with no mapper. `MKDIR`, `RMDIR`, `SYMLINK`, `MKNOD`, and `LINK` stay read-only rejections.

`READ` of a target records a baseline `{ epoch, doc, hash, captured_at }` with a bounded TTL; `LOOKUP`, `GETATTR`, and directory scans never create or refresh a baseline. Rename-overwrite, direct flush, and `REMOVE` of an existing row consume the baseline epoch; a missing, expired, or stale baseline against an existing target rejects `ESTALE`, sets `.last_error`, and never blind-overwrites, so another writer's commit stays intact. A create against a target with no live row needs no baseline and fences at the index epoch: the tombstone epoch after delete, the orphan epoch for a hidden orphan row, and `0` only for a partition that has never existed. A bundle rebuild clears every baseline together with the generation-scoped handles. A stale fence on create surfaces `ESTALE` with `.last_error` and never blind-auto-retries; `recreate: true` in mount config allows exactly one retry with the live epoch from the structured error. `partial: true` validates present fields only: required fields relax recursively, every present field still validates against its schema node and field class, and a present secret, noise, volatile, or unknown field rejects `EINVAL`. Buffered bytes decode through the cell codec (human-edited JSON included; encode and emit payloads stay canonical) and validate against the state schema and the mapper message schema before emit; malformed bytes reject `EINVAL` with zero RPC dispatched and the buffer retained for fix-up. Emit runs as the transport `emit` command with target `<cell>:<pk>.<msg>`, payload as canonical JSON, `expected_epoch`, `dedup_key = sha256(target + expected_epoch + canonical_payload)`, intent `fs:<op>:<path>` in the intent header, and `wait: true`. A settled response carries `commit_seq`; the write plane syncs the index until its cursor reaches `commit_seq` within bounded attempts before returning success, so an immediate read reflects the committed state. A deduplicated response carries no `commit_seq` and skips the barrier. Barrier timeout returns `JUKEBOX` with `.last_error` naming the committed `commit_seq`; the emit is already committed and the next read returns committed truth. Success clears `.last_error` and drops the buffer; failure sets `.last_error` and retains the buffer, except `ESTALE`, which drops the baseline. `ACCESS` grants modify, extend, and delete bits only on `rw` cell directories and row or buffer files; `rw` files carry mode `0644` and `rw` directories `0755`, read-only entries stay `0444` and `0555`. Reading a buffered path returns buffer bytes.

| Diagnostic | NFS status |
|---|---|
| `E_PERMISSION_DENIED`, `E_TAINT_REJECTED`, `E_SCOPE_DENIED` | `ACCES` |
| `E_CONTRACT_VIOLATION`, schema or transition failure, malformed bytes | `INVAL` |
| `E_BUDGET_EXHAUSTED` | `DQUOT` |
| `E_STALE_FENCE`, `E_CAS_DRIFT`, `E_HIDDEN_TARGET`, `E_FIELD_MASKED`, missing baseline | `ESTALE` |
| `E_WORKER_TIMEOUT`, `E_IO_UPSTREAM` | `IO` |
| `E_APPROVAL_REQUIRED`, `E_IO_AMBIGUOUS`, `E_WAIT_PARKED`, barrier timeout | `JUKEBOX` |
| Unmapped edit, read-only mount, missing mapper | `PERM` or `ROFS` |
| Unknown code | `IO`, with the raw code in `.last_error` |

Every write rejection sets `.last_error` to canonical JSON `{ code, exit_code, path, remedy, next_command }`. Residuals: a real kernel mount on macOS and Linux is unproven, with the no-root XDR harness as proof; buffers are single-writer per path with no cross-actor two-phase commit; one file is one cell partition and one atomic emit.

## Locked Contracts

1. **Tombstone retention.** The state index retains `{ state_epoch, deleted_at }` tombstones. A delete landing at epoch 3 recreates with `expected_epoch: 3` and lands at epoch 4; `expected_epoch: 0` is valid only for a partition that has never existed. Snapshot includes tombstones, so a cold-start recreate reads the tombstone epoch from bootstrap. A stale fence on create surfaces `ESTALE` with a `.last_error` remedy and never blind-auto-retries; recreate retry runs only under an explicit human-configured policy.
2. **Orphan rows and redacted secrets.** A snapshot or tail row with `post_state: null`, `deleted_at: null`, and clean taint is an orphan: hidden from the namespace, epoch retained, recreate fenced at the orphan epoch, and `null` never enters a codec. Deletes journaled before `deleted_at` existed surface as orphans and fence identically. Secret fields are redacted in snapshots and stripped by the `key | identity | semantic` field projection, so a read-write cell holding secrets requires a partial or patch message mapper and never a full-state overwrite.
3. **Dedup and snapshot convergence.** A deduplicated emit returns no `commit_seq`; the write plane skips the `commit_seq` barrier and returns success. Snapshot pages drain with the page-1 `snapshot_commit_seq` as the tail `after_seq`, and rows apply monotonically by `(cell_type, pk, state_epoch)` so mid-pagination writes cannot regress state.

## Components

1. `FsCodec` and conformance harness: `json`, `yaml`, `jsonl`, `toon`, round-trip gate.
2. In-memory state index over `bundle.schema`, `log.snapshot`, and `log.tail`: tombstone retention, orphan skip, `clean_only` eviction markers, `bundle_changed` atomic swap, view rows through RPC `query`.
3. Loopback NFSv3 read-only server: RFC 1057, RFC 1813, and MOUNTv3 over TCP, `actimeo=0,noac`, `READDIRPLUS`, `ACCESS`, `FSINFO`, `FSSTAT`, `PATHCONF`, `.last_error`, no-root XDR test harness.
4. Write plane: `CREATE`, `SETATTR`, `WRITE`, `COMMIT`, `RENAME`, `REMOVE`; flush on `RENAME`, `COMMIT`, and complete `FILE_SYNC`; `expected_epoch` including tombstones; `dedup_key`; `commit_seq` barrier skipped on `deduplicated: true`; full errno map with exit-code catch-all.

## Live-daemon e2e

`bun run e2e:live` runs `scripts/live-daemon.wire.ts` against a real capcli daemon: it authors a minimal bundle (rw `note` cell with a secret field and partial patch mapper, ro `audit_log` cell, `note_list` SQL view) in a temp workspace, verifies and applies it with the real CLI, grants least-privilege permits, seeds two tenants, and drives bootstrap, create, sed-i update, stale fence, remove/recreate, dedup replay, tenant isolation, held malformed stable write, pretty-printed JSON rename save, view reflection after sync, lookup-only stale rename, bundle-rebuild handle and baseline invalidation, clean-to-untrusted eviction, YAML round-trip, `E_TAINT_REJECTED`, and daemon restart through the NFS XDR harness. It requires a built capcli binary at `../../dist/capcli` relative to this package, or `CAPCLI_BIN`. Without `CAPCLI_EXT_FS_LIVE=1` the script prints a loud skip and exits 0; default `bun test` never runs it. Temp workspace and permit credentials are removed on exit. Kernel mount remains unproven; the XDR harness is the NFS client.
