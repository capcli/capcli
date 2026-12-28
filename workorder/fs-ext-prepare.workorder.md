# Work Order: Minimal `packages/` Surface Enablers for External Synthetic Mounts (`capcli-ext-fs`)

> **Scope:** 4 strictly additive, backward-compatible seams (~250–350 LOC total).  
> **Replaces:** Spec §1 Invariant #1 ("zero changes to `packages/`") — keeps `@capcli/sdk`, `@capcli/ext-sdk`, `@capcli/governance`, `IpcMethod`, `SKILL.md`, `TOKEN_CAGE`, and `profile: "isolated"` untouched.  
> **Goal:** Make `public/capcli.sock` / `--rpc-addr` sufficient for a standalone, single-tenant, `CAPCLI_FS_PERMIT`-authenticated `capcli-ext-fs` daemon with **zero `.capcli/` access**, **zero `busToken` leak**, and **true read-your-writes**.

---

## Hard Non-Goals (Do Not Touch)
- Do **not** add `signal.emit` to `IpcMethod` or modify `packages/engine/src/bus.wire.ts` / `packages/runtime/src/sandbox.adapter.ts`.
- Do **not** add `.fs()` builders to `@capcli/sdk` or relax `ViewComplete` in `@capcli/ext-sdk`.
- Do **not** add new CLI verbs, flags, or `SKILL.md` text (use existing daemon control RPC channel via `invokeRpcControlVerb`).
- Do **not** add NFSv3, YAML, TOON, or filesystem watchers inside `packages/`.
- Do **not** alter `assertRenderTokenCage` or default `inspect <cell>` text output.
- Do **not** add cross-actor 2PC or weaken `Permit`, `taint`, `requireClean`, or `journal`.

---

## WO-1: Return `commit_seq` + `state_epoch` on Settled `emit --wait`

**Why:** `AdmissionEmitResult` (`{ signal_id, corr_id, state_modified, deduplicated }`) and `EmitAdmitResult` omit `commit_seq`. Without it, `capcli-ext-fs` cannot enforce the §4.6 read-your-writes barrier before returning from `rename`/`commit`/`unlink`.

**Files:**
- `packages/surface/src/emit-admit.wire.ts` (`EmitAdmitResult`, `admitAndMaybeWait`, `projectAdmitData`)
- *(Inspect `packages/engine/src/journal.wire.ts` `readJournalByCorrScoped` body before editing.)*

**Contract (strictly additive):**
- On `EmitAdmitResult`, add:
  ```ts
  readonly commit_seq?: number | undefined;
  readonly state_epoch?: number | undefined;
  ```
- When `wait_status === "settled"` and `corr_id` committed: query `readJournalByCorrScoped(store, corrId, input.scopeKey)`, pick the committed row targeting `input.target` (or highest non-null `commit_seq` in the corr chain if single-hop; skip if `deduplicated === true` or `commit_seq === null`).
- Emit `commit_seq` and `state_epoch` in `projectAdmitData` when defined (matches existing return type `Record<string, string | number | boolean>`).
- Keep existing fields unchanged; omit new keys when not settled / not committed.

**Bonus check (same PR):**
- Inspect `evaluateAdmissionFenceCore` in `packages/engine/src/dispatch-admit.core.ts`.
  - Confirm `E_STALE_FENCE` sets structured `expected` and `actual` epoch values on `TransportErrorPayload` (so `.last_error` never regex-parses prose). If missing, populate them.
  - Confirm `expected_epoch: 0` succeeds on new partition creation and fails `E_STALE_FENCE` when `liveEpoch >= 1`.
  - Document tombstone behavior: what `liveEpoch` is after `ctx.delete()` (so recreate passes tombstone epoch, not hardcoded `0`).

---

## WO-2: Permit-Auth Read-Only Control Verb `bundle.schema`

**Why:** `IpcMethod` has no registry getter, `InspectCellResult` omits `state_schema`, `contracts.d.ts` strips `.secret`/`.noise`/`.volatile`/`.meta`, and `SKILL.md` bans reading `.capcli/`. `field_class` only exists on SQL `RegistryViewColumn`, not cell `state_schema`.

**Files:**
- `packages/surface/src/daemon-control.wire.ts` (`assertControlPayload`, `handleDaemonControlVerb`)

**Contract:**
- Verb: `"bundle.schema"`, `state_modified: false`.
- Payload: closed object `{}` (or `{ cell_types?: readonly string[], views?: readonly string[] }`).
- Auth: `authenticatePermit` with caller's bearer token; no root requirement, no cross-tenant data returned.
- **Filter strictly by caller permit rights:**
  - Include a cell iff caller holds any matching `emit:<cell>.*` / `emit:<cell>.<msg>` (or `view:journal` — confirm policy below).
  - Include a view iff caller holds `view:<viewId>`.
  - **Never** return `resources`, `vault_refs`, `endpoints`, or `fixtures`.
- Response `data`:
  ```ts
  {
    bundle_sha256: string | null; // null if no active bundle
    cells: Record<string, {
      schema_ver: number;
      concurrency: CellConcurrency;
      state_schema: SchemaNode | null;
      meta?: SchemaMetaMap;
      retired: boolean;
      // Derived from state_schema SchemaMeta flags (secret|noise|volatile) + concurrency.partition_by:
      field_classes: Record<string, "key" | "identity" | "semantic" | "volatile" | "secret" | "noise">;
      messages: Record<string, {
        require_clean: boolean;
        require_right?: string;
        transitions?: readonly (readonly [string, string])[];
        schema: SchemaNode;
      }>;
    }>;
    views: Record<string, {
      key_col: string;
      key_cell?: string;
      optional_params: readonly string[];
      columns: readonly RegistryViewColumn[];
    }>;
  }
  ```
- Classify `field_classes` cleanly for top-level object properties of `state_schema` (`secret` > `noise` > `volatile` > `key` if `partition_by` > `semantic`; walk nested objects via dotted path or leave nested classification to `state_schema` consumer).
- Check `handleDaemonControlVerb` runs over both UNIX socket and HTTP RPC via `packages/surface/src/rpc-server.wire.ts`.

---

## WO-3: Permit-Scoped, Paginated, Taint-Safe `log.snapshot` + `log.tail` Control Verbs

**Why:** External host processes cannot access internal `kernel.sock` / `busToken`, and SQL `views/*.sql` drop `deleted_at` tombstones and taint flips. Exposing `log.snapshot` and `log.tail` over the **existing** daemon control RPC with hard permit scoping preserves `1 mount = 1 Permit = 1 scope_key`, works under `profile: "isolated"`, and never exposes `busToken` or `.capcli/`.

**Files:**
- `packages/protocol/src/ipc.types.ts` (optional pagination on `LogSnapshotRequest` / `LogSnapshotResponse`)
- `packages/engine/src/log.wire.ts` (implement optional pagination in `handleLogSnapshot`; verify `bundle_changed` + `deleted_at` + `.secret()` masking)
- `packages/surface/src/daemon-control.wire.ts` (add `"log.snapshot"` and `"log.tail"`, `state_modified: false`)
- `packages/surface/src/rights.core.ts` (inspect `knownRights` — ensure `"view:journal"` is grantable via `capcli permit grant --rights view:journal --scope-key <tenant>`)

**Check & Enforce Before Coding:**
1. **Grantability:** Verify `packages/surface/src/rights.core.ts` allows granting `"view:journal"` (plus `assertRightGrammarCore` in `packages/surface/src/args.core.ts`). Note: keep `"view:journal"` explicitly grantable only by callers who already hold it or root.
2. **Scope lock:** Always call `narrowScopeKey(auth.scope_key, payload.scope_key)` and pass `scope_keys: [effectiveScope]` to `handleLogSnapshot` / `handleLogTail`. Reject `"*"` unless `auth.scope_key === "*"`.
3. **Right check:** Require `matchPermitRightCore(auth.rights, "view:journal")`. Reject otherwise with `E_PERMISSION_DENIED`.
4. **Hard `mode` & `limit` caps:**
   - Force or default `mode: "state"`; reject `mode: "history"` unless explicitly allowed (default deny on public control RPC).
   - Cap `limit`: `1 <= limit <= 200` (clamp or reject `E_CONTRACT_VIOLATION` above 200 so responses stay well under `FROZEN_LIMITS` RPC frame size).
5. **Snapshot pagination (backward-compatible):**
   - `LogSnapshotRequest`: add optional `limit?: number | undefined; after_key?: string | undefined;` (keyed deterministically by `(cell_type, partition_key)`).
   - `LogSnapshotResponse`: add optional `has_more?: boolean | undefined; next_cursor?: string | null | undefined;`.
   - When `limit` is omitted, internal kernel bus callers keep exact existing behavior.
   - *(Note: all pages of a multi-page snapshot can drift while tailing — document returning `snapshot_commit_seq` from page 1 and starting `log.tail` from `after_seq: snapshot_commit_seq` after replaying all pages into the index, relying on idempotent `(cell_type, pk, state_epoch)` upsert ordering.)*
6. **Taint wall + clean-only eviction:**
   - Accept optional `max_taint?: "clean" | "untrusted"` — **default `"clean"`** (fail-closed).
   - In `log.snapshot` when `max_taint === "clean"`: omit rows with `taint === "untrusted"`.
   - In `log.tail` when `max_taint === "clean"`: for `taint === "untrusted"` rows, emit **redacted eviction marker** `{ ...entry, post_state: null }` (never leak poisoned bytes, never silently hide a `clean -> untrusted` flip!).
7. **`bundle_changed` passthrough:** Verify `scanTailBatch` in `packages/engine/src/log.wire.ts` still emits `ChangefeedBundleChangedEntry` when `scope_keys` is set (contains only SHAs/direction/schema_hash, zero tenant data).
8. **Deleted tombstones:** Verify `handleLogTail` (`mode: "state"`) emits `deleted_at != null` rows with `post_state: null` so `unlink` / external deletes evict from mount indexes.
9. **Secret masking:** Verify `readSnapshotCells` (`cells.json_state`) and `journal.post_state_zst` already have `.secret()` fields redacted before persistence. If `cells.json_state` stores raw secrets, redact via `redactSecrets(postState, cell.stateSchema)` before returning in control RPC!
10. **Strict closed-key validation** in `assertControlPayload` for both `"log.snapshot"` and `"log.tail"`.

---

## WO-4: Export Stability Check for External Packages

**Files:**
- `packages/client/src/index.ts` (verify `invokeRpcControlVerb` is exported — compressed paste stripped barrel files)
- `packages/protocol/src/index.ts` (verify `canonicalizeJcs`, `parseJcs`, `assertStrictJcs`, `validateSchemaNode`, `DiagCode`, `SchemaNode`, `ChangefeedEntry`, `LogSnapshotResponse`, `LogTailResponse` are exported)

Zero logic changes; export-only if anything is missing.

---

## Security & Acceptance Tests (All Must Pass)

1. **`emit --wait` RYW fields:**
   - Mutating `emit --wait` returns integer `commit_seq` and `state_epoch >= 1`.
   - Deduplicated retry returns `deduplicated: true` with no bogus epoch bump.
   - `expected_epoch: 0` creates a missing partition; second `expected_epoch: 0` fails `E_STALE_FENCE` with structured `expected: "0"`, `actual: "1"`.
   - Post-`ctx.delete()` recreate test locks down exact expected epoch contract.
2. **Tenant isolation (`log.snapshot` + `log.tail`):**
   - Permit scoped to `tenant_a` cannot read `tenant_b` rows even when passing `scope_key: "tenant_b"` or `"*"`.
   - Permit missing `view:journal` fails `E_PERMISSION_DENIED`.
   - Permit grant with `--rights view:journal --scope-key tenant_a` works (and non-root without `view:journal` cannot escalate).
3. **Taint wall & eviction:**
   - Default (`max_taint` omitted / `"clean"`) omits untrusted rows in `log.snapshot`.
   - Taint flip `clean -> untrusted` in `log.tail` emits `{ taint: "untrusted", post_state: null }` with zero untrusted payload bytes.
   - Explicit `max_taint: "untrusted"` returns full untrusted entry.
4. **Secret non-leak:**
   - Cell with `.secret()` field never returns raw secret value in `log.snapshot`, `log.tail`, or `bundle.schema`.
5. **Lifecycle:**
   - `ctx.delete()` row appears in `log.tail` with non-null `deleted_at`.
   - Bundle cutover emits `bundle_changed` to a `scope_key: "tenant_a"` tailer.
   - Paginated `log.snapshot` (`limit: 2`) drains all rows without duplicates or omissions and fits comfortably under RPC frame limit.
   - Expired cursor returns `E_CURSOR_EXPIRED`.
6. **Schema visibility:**
   - `bundle.schema` returns `state_schema`, `.meta('fs', ...)` tags verbatim, `field_classes`, `messages` (`require_clean`, `transitions`), and only permit-authorized cells/views.
   - `resources`, `vault_refs`, `endpoints`, and `fixtures` are absent from `bundle.schema`.
   - `state_modified` is `false` for `bundle.schema`, `log.snapshot`, and `log.tail` (no mirror sync triggered).
7. **Zero regression:**
   - Existing `capcli` verify/surface/token-cage/e2e suites (including `examples/knowledge-graph-ext/e2e.sh`) pass unmodified.
   - `git diff` confirms zero edits under `packages/sdk/`, `packages/ext-sdk/`, `packages/governance/`, `packages/runtime/`, or `SKILL.md`.

---

## Execution Order
1. Inspect exact bodies: `daemon-control.wire.ts`, `rights.core.ts`, `log.wire.ts`, `emit-admit.wire.ts`, `dispatch-admit.core.ts` (`evaluateAdmissionFenceCore`), `turn-commit.wire.ts` (secret masking).
2. Implement **WO-1** -> **WO-2** -> **WO-3** -> **WO-4**.
3. Run unit + integration tests above + `examples/knowledge-graph-ext/e2e.sh`.
4. Update `docs/extension/capcli-ext-fs.md` §1/§2/§4/§8 to reference the 3 control RPC verbs + `commit_seq` + `SchemaMeta` + `FILE_SYNC`/`COMMIT`/`RENAME` flush (replacing `close()`).
