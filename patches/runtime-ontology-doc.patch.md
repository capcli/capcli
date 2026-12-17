**Part 1 of 3** — `docs/capcli.architecture.md`

---

## Part 1/3 — `docs/capcli.architecture.md`

Six hunks. Registry-as-runtime-ontology, loop mode, verb surface consolidation. No new primitives, no schema changes, `subsequences` is the only surviving default view.

---

### Hunk 1 — §0 — `--env dev` loop mode

Insert after the `Operating Loop` numbered list, before `### Layer Dependency`.

```diff
 3. **Sleep:** Turn budgets, pure isolation, idempotency, epoch/view fences, pre-apply DB snapshots, and atomic SQLite commits make silent unrecoverable failures structurally impossible.
 
+### Dev Loop (`--env dev`)
+
+`--env dev` is a loop mode, not a confirmation shortcut: `--intent` is optional on mutations, `io.*`, and `apply`; the auto-apply matrix applies uniformly; the fast loop is `emit <target> --fixture <name> --dry-run` (hydrate + run + diff, no commit) → `emit <target> --fixture <name>` (commit) → `inspect <turn_id>` (derived remedy on failure).
+
 ### Layer Dependency (Strict, Never Fused)
```

---

### Hunk 2 — §0 — default views reference

```diff
-... `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. Default operational SQL views (`overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`) and client `@dyffr` read-sync state (`.capcli/worktree/surface_sync.db` or client cache) ship exclusively in `packages/cli` (`Surface`).
+... `Governance` maintains deployment gate metadata (`pending_applies`) in `capcli.db` through its own repository without mutating `Engine`'s `runtime_meta.write_seq`. The default operational SQL view (`subsequences`) and client `@dyffr` read-sync state (`.capcli/worktree/surface_sync.db` or client cache) ship exclusively in `packages/cli` (`Surface`); `status --caps`, `inspect <cell>`, and `inspect <turn_id>` render over `registry.json` × live state × journal without additional default views.
```

---

### Hunk 3 — §3 — workspace `views/` layout

```diff
 ├── views/                           # [lazy overrides; defaults shipped by Surface/CLI]
-│   ├── overview.sql                 # Default: active cells/io/dlq, stale targets (:scope_key bound)
 │   ├── subsequences.sql             # Default: recurring corr_id patterns (≥2 steps, ≥3 runs, LIMIT 10)
-│   ├── diagnostic_trace.sql         # Default forensic causal walk
-│   ├── primitive_failures.sql       # Default DLQ/error grouping
-│   ├── primitive_cost.sql           # Default p95 + budget per target
 │   └── <view_id>.sql                # Custom typed params, :scope_key bind, LIMIT, keyset
```

---

### Hunk 4a — §4.4 — `status` + `inspect` verbs

Adjacent rows in the verb table.

```diff
-| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`), `--attention` (unified human triage tree across `pending_applies`, `approval_gates`, `quarantined`, `dlq`, `ambiguous_io`), `--caps`, `--slice <cell>`, `--drift`, `--receipt`, `--watch` (non-agent TTY live refresh). Budget-exempt. |
-| **`inspect <target>`** | Executes built-in `View`s bound to `:scope_key` over `<cell>`, `<cell>:<key>`, `<corr>` (causal intent tree), `inbox`, `dlq`, `quarantined`, `ambiguous`, `pending_applies`, `resource:<id>`, `view:<id>`. Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
+| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`). `--caps` is the primary discovery projection over `registry.json` × live state — one line per cell/view/resource with `schema_ver`, doc, row count, health, quarantined/dlq counts. `--attention` filters `--caps` to non-healthy entries (pending_applies, approval_gates, quarantined, dlq, ambiguous_io). `--drift` shows the registry delta vs `active_bundle_sha` (added/removed/changed capability lines), not a boolean. `--slice <cell>` reports slice membership inside `--caps`. `--receipt`, `--watch` (non-agent TTY live refresh) unchanged. Budget-exempt. |
+| **`inspect <target>`** | Targets resolve against `registry.json` first, then live state, then journal. `<cell>` prints the registry drill — `schema_ver`, doc, concurrency, lifecycle, indexes, refs, rights, prefetch, subscribes, declared handle transitions + `requireClean`/`requireRight`, invocable fixture names + expected effects, live row count + status breakdown + quarantined/dlq counts — not a `View` query. `<turn_id>` prints the journal row with derived `remedy` + `next_command` (recomputed at read time from `error_code`, `permit_id`, `signal_id`, `state_diff_json` + `registry.json`; no stored remedy column). `<corr>` is the causal intent tree. `<cell>:<key>`, `inbox|dlq|quarantined|ambiguous|pending_applies`, `resource:<id>`, `view:<id>` remain `View`-backed. `--session <id>` filters journal rows by `audit_meta_json.session_id`. Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
```

---

### Hunk 4b — §4.4 — `emit` verb

```diff
-| **`emit <target> <json\|@file>`** | Enqueues `Signal` (client resolves `@file.json` and inline `"@blob:<path>"`, streaming blobs to `blob.put` over RPC before submission; `--intent` required in `prod` and for `io.*`/`apply`; `--dedup-key`; `--expected-epoch` / `--if-state <token>` CAS; `--wait` settles ready/active `corr_id` work and reports closed `wait_status`: `settled \| parked_gate \| parked_backoff \| timeout`; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`). Accepts `@dyffr` Baseline/View flags; supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
+| **`emit <target> <json\|@file>`** | Enqueues `Signal` (client resolves `@file.json` and inline `"@blob:<path>"`, streaming blobs to `blob.put` over RPC before submission; `--intent` required in `prod` and non-`dev` `io.*`/`apply`; `--dedup-key`; `--expected-epoch` / `--if-state <token>` CAS; `--wait` settles ready/active `corr_id` work and reports closed `wait_status`: `settled \| parked_gate \| parked_backoff \| timeout`; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`; `--fixture <name>` reads payload from the target cell's fixture, infers `message` from the fixture when `<target>` is `<cell>:<partition_key>`, resolves `<partition_key>` from `payload[manifest.partition_by]` when omitted (`E_NEEDS_INPUT` if absent); `--dry-run` runs the handler in a cold subprocess against hydrated pre-state (fixture `state` if `--fixture`, else live cell state, or `--state @file` override), prints `Effect[]` diff, exits without commit (`state_modified: false`); `--session <id>` stamps `journal.audit_meta_json.session_id`). Accepts `@dyffr` Baseline/View flags; supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
```

---

### Hunk 5 — §4.5 — `SKILL.md` bootstrap

```diff
-1. **Anchor & Blueprint:** Check `status` (`can_invoke_now`), import/probe external `Io` (`init resource` / sandbox `emit io.*` → `init scaffold --from-corr <corr> --to-mock`), scaffold system contracts first (`verify --contracts-only` for local `contracts.d.ts`), then implement Cells in sliced worktrees (`init worktree --slice <cell>`).
+1. **Anchor & Blueprint:** Check `status --caps` (map, `can_invoke_now`), drill `inspect <cell>` (handles, transitions, fixtures), import/probe external `Io` (`init resource` / sandbox `emit io.*` → `init scaffold --from-corr <corr> --to-mock`), scaffold system contracts first (`verify --contracts-only` for local `contracts.d.ts`), then implement Cells in sliced worktrees (`init worktree --slice <cell>`).
```

---

### Hunk 6 — §5.1 Stage 7 — Surface conformance

```diff
-7. **Anti-Cheating (`Governance`) & Surface Conformance (`Surface`):** When an applied bundle exists, `Governance` diffs against `capcli.db` `bundles` (or hydrated `<state>/public/bundles/<applied_sha>`, forbidding silent `golden: true` deletion/edit). Surface conformance executes in the same single pass (`--no-surface` skips) inside `packages/cli` to verify `SKILL.md` drift, JSON envelope token cage, and zero banned flags.
+7. **Anti-Cheating (`Governance`) & Surface Conformance (`Surface`):** When an applied bundle exists, `Governance` diffs against `capcli.db` `bundles` (or hydrated `<state>/public/bundles/<applied_sha>`, forbidding silent `golden: true` deletion/edit). Surface conformance executes in the same single pass (`--no-surface` skips) inside `packages/cli` to verify `SKILL.md` drift, JSON envelope token cage, zero banned flags, and complete registry projections in `status --caps` and `inspect <cell>` (every cell/view/resource present, every handle with declared transitions, every fixture invocable via `--fixture`).
```

---

### Hunk 7 — §8 — `intent` definition

```diff
-| `intent` | Non-empty audit string (`≤ 120` chars) required on mutating `agent` CLI `emit`s; recorded in `journal.audit_meta_json`. |
+| `intent` | Non-empty audit string (`≤ 120` chars) required on mutating `agent` CLI `emit`s in `prod` and non-`dev` `io.*`/`apply`; recorded in `journal.audit_meta_json`. |
```

---

**What this part does not touch:** §1 (primitives), §2 (storage/execution), §6 (frozen constants), §7 (Day-1 vs v2 delivery). Registry-as-ontology, `--fixture`/`--dry-run`/`--session`, `inspect <cell>`/`inspect <turn_id>`, and default-view collapse are all Day-1 — they surface data already produced by `verify` and `journal`, no new primitives, no schema change, no new engine contract.

**Part 2/3** next: `docs/capcli.project-structure.md` — `default-views.core.ts` shrink, `format.core.ts` renderers + `deriveRemedy` pure helper, `verbs.wire.ts` routing for the three verbs, `surface-verify.wire.ts` Stage 7 registry-projection conformance. Zero changes to `packages/{protocol,sdk,engine,governance}` — remedy derives at read time from journal row + registry, no stored column.

**Part 2/3** — `docs/capcli.project-structure.md`

One honest note before diffs. Part 1's closing line — "zero changes to `packages/{protocol,sdk,engine,governance}`" — was accurate for architecture.md (no primitive, no signal field, no effect, no storage change). It was imprecise at the *package* level: `emit --dry-run` needs Engine to run a handler without committing, and `emit --fixture` needs fixtures reachable from `registry.json`. Both are **additive functions in existing wire files** — no new primitive, no wire-protocol change, no schema change to `capcli.db`. Registry.json gains one additive field (`cells.<id>.fixtures[]`). Landed here.

Six hunks.

---

### Hunk 1 — §5.3 `packages/engine` — `dispatch.wire.ts`

```diff
-│   ├── dispatch.wire.ts         # Admission & Pre-Turn OCC gates, RETURNING * priority claim + aging, partition locks, 5-Effect commit + journal, crash sweep
+│   ├── dispatch.wire.ts         # Admission & Pre-Turn OCC gates, RETURNING * priority claim + aging, partition locks, 5-Effect commit + journal, crash sweep, `simulateTurn` export (hydrate state — live cell read or caller override, build `ctx{ts,uuid,scopeKey,taint,corrId,epoch,partitionKey}`, spawn cold worker, schema/transition/rights validate, return `Effect[]` without commit, journal, or budget debit)
```

No wire-protocol change. `emit --dry-run` reuses the same RPC frame with a `dry_run: true` field. No new Engine contract surface — `simulateTurn` is an intra-package export called by `verbs.wire.ts` in the same daemon process.

---

### Hunk 2 — §5.4 `packages/governance` — `verify.wire.ts`

```diff
-│   ├── verify.wire.ts           # Stages 1-7 runner: cold `BUN_BE_BUN=1` determinism, SQL A/B tenant isolation, snapshot upcasters, deterministic scenarios
+│   ├── verify.wire.ts           # Stages 1-7 runner: cold `BUN_BE_BUN=1` determinism, SQL A/B tenant isolation, snapshot upcasters, deterministic scenarios; Stage 1 imports each pre-bundled `cells/<id>.js` (pure module) and emits its `fixtures` export into `registry.json` under `cells.<id>.fixtures[]` (`{ name, golden, schema_ver?, state, message, payload, prefetched, expect_effects }`) — fixtures become registry-resident, no separate artifact
```

Additive to `registry.json`. No change to Stage 2–7 behavior.

---

### Hunk 3 — §5.5 `packages/cli` — `default-views.core.ts`

```diff
-│   ├── default-views.core.ts    # Surface-shipped SQL: `overview`, `subsequences`, `diagnostic_trace`, `primitive_failures`, `primitive_cost`
+│   ├── default-views.core.ts    # Surface-shipped SQL: `subsequences` (sole default — `overview`, `diagnostic_trace`, `primitive_failures`, `primitive_cost` folded into `status --caps` / `inspect <cell>` / `inspect <turn_id>` projections over registry × live state × journal)
```

---

### Hunk 4 — §5.5 `packages/cli` — `format.core.ts`

```diff
-│   ├── format.core.ts           # `Bun.stringWidth()` renderers (span+caret, Unicode tree, receipt, sliced doc; zero `|`), `> next:` / `! err=` footers
+│   ├── format.core.ts           # `Bun.stringWidth()` renderers (span+caret, Unicode tree, receipt, sliced doc; zero `|`), `> next:` / `! err=` footers, `status --caps` map renderer, `inspect <cell>` registry drill renderer, `inspect <turn_id>` journal+remedy renderer, `status --drift` registry delta renderer, `emit --dry-run` `Effect[]` diff renderer
```

---

### Hunk 5 — §5.5 `packages/cli` — two new files after `default-views.core.ts`

```diff
 │   ├── default-views.core.ts    # Surface-shipped SQL: `subsequences` (sole default — `overview`, `diagnostic_trace`, `primitive_failures`, `primitive_cost` folded into `status --caps` / `inspect <cell>` / `inspect <turn_id>` projections over registry × live state × journal)
+│   ├── registry-projection.core.ts # Pure projections over (registry.json, live counts, journal row): `projectCaps`, `projectInspectCell`, `projectInspectTurn`, `projectDrift`, `deriveRemedy` (journal row + registry → `{ remedy, next_command }`, read-time only, no stored column)
+│   ├── registry-projection.wire.ts # Fetches registry.json from `bundles` table / `<state>/public/bundles/<sha>/`, runs direct parameterized SQL on the `{ readonly: true }` pool for live counts and journal rows (discovery projections are not user-authored Views), delegates shape to `registry-projection.core.ts`, text to `format.core.ts`
 │   ├── dyffr.types.ts           # SurfaceSyncDbConfig, CachedBaselineRecord, SyncScopeMeta, CapcliTransportDeps, DyffrHmacConfig
```

`registry-projection.wire.ts` runs direct SQL for **live counts and journal reads only** — no write path, no View registration. The "one read engine" architecture rule stays intact for user-facing `query`, `inspect <target>` View-backed targets, and `prefetch[]`; discovery projections are Surface-internal and use the same `{ readonly: true }` connection pool for reads.

---

### Hunk 6 — §5.5 `packages/cli` — `verbs.wire.ts`, `surface-verify.wire.ts`, `surface.types.ts`

```diff
-│   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext
+│   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext, RegistryJson, RegistryCellEntry, RegistryFixtureEntry, JournalRow, CapsEntry, InspectCellResult, InspectTurnResult, DriftEntry
```

```diff
-│   ├── surface-verify.wire.ts   # Stage 7 Surface conformance check (`SKILL.md` drift, token cage, banned flags)
-│   ├── verbs.wire.ts            # 10-verb handlers + `up`/`down` daemon orchestrator + `assets/sdk/` -> `.capcli/public/sdk/` materializer
+│   ├── surface-verify.wire.ts   # Stage 7 Surface conformance check (`SKILL.md` drift, token cage, banned flags, registry-projection completeness — every cell/view/resource present in `status --caps`, every handle with declared transitions, every fixture invocable via `emit --fixture`)
+│   ├── verbs.wire.ts            # 10-verb handlers (`status --caps|--attention|--drift|--slice`, `inspect <cell|turn_id|corr|cell:key|inbox|dlq|quarantined|ambiguous|pending_applies|resource:<id>|view:<id>> --session`, `emit --fixture <name> [--dry-run] [--state @file] [--session <id>]`) + `up`/`down` daemon orchestrator + `assets/sdk/` -> `.capcli/public/sdk/` materializer
```

Notes on routing that the one-liner implies but the reader needs once:

- `status --caps` → `registry-projection.wire.ts::projectCaps` → `format.core.ts`. `--attention` filters the same projection to non-healthy entries (pending_applies, approval_gates, quarantined, dlq, ambiguous_io) — flag on the same verb, no separate surface.
- `status --drift` → `projectDrift(workspaceRegistry, activeRegistry)` → one delta line per added/removed/changed capability. `--drift` is no longer a boolean.
- `inspect <cell>` → `projectInspectCell(registry, cellId, liveCounts, journalSummary)` → registry drill (schema_ver, doc, concurrency, lifecycle, indexes, refs, rights, prefetch, subscribes, declared transitions + requireClean/requireRight, invocable fixtures, health summary). Does **not** hit `View` engine. Registry-anchored.
- `inspect <turn_id>` → reads one `journal` row + `deriveRemedy(row, registry)` → prints outcome, error_code, permit/rights diff, pre_state, remedy, next_command. No stored remedy column — recomputed every read from the journal row + `registry.json`.
- `inspect <target> --session <id>` → filters journal rows by `audit_meta_json.session_id`. Session is opaque metadata; Engine untouched.
- `emit <target> --fixture <name>` → `registry.json` lookup; if target is `<cell>:<key>` (no message), message and partition_key inferred from fixture; if fixture has `state`, real emit ignores it (pre-state is live DB); `--dry-run` **uses** fixture `state` as pre-state override.
- `emit <target> --dry-run` without fixture or `--state @file` → `simulateTurn` hydrates from live cell state (read-only), no commit, no journal, no budget debit, returns `Effect[]` diff. `--state @file` overrides pre-state explicitly.
- `emit <target> --session <id>` → adds `session_id` to `audit_meta_json` passed to `admitSignal`. Zero Engine change.
- Failure stderr keeps `TransportErrorPayload` (`code, retryable, trace_id, hint`) — `@dyffr/contracts` unchanged — but `hint` now names the drill: `hint: "inspect <turn_id> for full trace"`. `turn_id` is the journal row's `turn_id` column. Agent follows the hint.

---

### Hunk 7 — §7 runtime workspace — `views/` line

```diff
-├── views/*.sql                       # [lazy overrides] Parameterized single-SELECT views (`:scope_key`, `-- @key`)
+├── views/*.sql                       # [lazy overrides] Parameterized single-SELECT views (`:scope_key`, `-- @key`); default `subsequences` ships from Surface — discovery flows through `status --caps` and `inspect <cell>`, not default views
```

---

**What stays untouched in Part 2:** §1 root topology, §2 package DAG (no new deps), §3 intra-package FCIS (all new code is `*.core.ts` pure or `*.wire.ts` orchestration), §4 hard ceilings, §5.1 protocol, §5.2 sdk, §6 build pipeline, §8 alignment checklist. `knip.json` and `jscpd` unchanged — the new files are reachable from `verbs.wire.ts` and no non-trivial blocks duplicate existing code.

**Part 3/3** next: `docs/capcli.demo.md` — a walkthrough that exercises the new loop (`status --caps` → `inspect <cell>` → `emit --fixture --dry-run` → `emit --fixture` → `inspect <turn_id>` on failure), plus the shrunk default-view surface reflected in the `query` steps. No new verbs in the demo, no retirement of existing demos.



**Part 3/3** — `docs/capcli.demo.md`

Five hunks. Registry fixtures surfaced, discovery via `status --caps` → `inspect <cell>`, fast loop via `--fixture`/`--dry-run`, `--attention` as `--caps` filter, `inspect <turn_id>` after contract violation. Removed default-view `query` calls deleted, `subsequences` and both user views untouched.

---

### Hunk 1 — §8 `registry.json` fixture exposure

```diff
         "saga_timeout": [["awaiting_payment", "failed"], ["reserved", "failed"], ["awaiting_approval", "failed"]]
-      }
+      },
+      "fixtures": [
+        { "name": "high_value_parks_at_approval_gate", "golden": true, "message": "stripe_intent_ready" },
+        { "name": "v1_checkout_upcasts_to_v2", "golden": true, "schema_ver": 1, "message": "checkout_submitted" }
+      ]
     }
   }
 }
```

---

### Hunk 2 — §9 Step B — discovery + fast loop after `status --caps`

```diff
 # 5. Agent exports endpoint + permit and runs budget-exempt orientation (L1 <=200 tokens, L2 <=150 tokens)
 export CAPCLI_ENDPOINT="https://127.0.0.1:8443"
 export CAPCLI_PERMIT="cap_agt_9e4c_one_time_secret"
 capcli status --format json
 capcli status --caps
+# cells (6)
+#   escrow_order     v2  saga, high-value gate   4 rows  2 awaiting_approval  0 quarantined  0 dlq
+#   buyer_profile    v1  risk posture           12 rows  0 quarantined
+#   ledger           v1  double-entry holds      4 rows  0 quarantined
+#   notify            -  stateless alerts         -      io 3 sent / 1 failed
+#   risk_policy      v1  singleton thresholds    1 row   healthy
+#   legacy_fee_calc  v1  RETIRED (safe)
+# views (3: escrow_queue, buyer_risk_profile, subsequences)   resources (2: stripe, slack)
+#
+# > next: inspect escrow_order
+capcli inspect escrow_order
+# escrow_order v2  (partitioned by order_id, ephemeral 90d)
+# handles:
+#   stripe_intent_ready   reserved → awaiting_approval | reserved | failed
+#   steward_approved      awaiting_approval → reserved | failed   [require approve:escrow.high_value]
+#   stripe_webhook_captured  reserved → webhook_received          [taint any]
+#   saga_timeout          awaiting_payment | reserved | awaiting_approval → failed
+#   ... 6 more
+# fixtures (invocable): high_value_parks_at_approval_gate, v1_checkout_upcasts_to_v2
+# health: ok  0 quarantined  0 dlq
+#
+# > next: emit escrow_order --fixture high_value_parks_at_approval_gate --dry-run
+capcli emit escrow_order:ord_900 --fixture high_value_parks_at_approval_gate --dry-run
+# pre-state: reserved (fixture)  →  next: awaiting_approval
+# effects: [Mutate, Send topic.escrow_event, Cancel, Send]
+# state_modified: false
 capcli status --drift
+# escrow_order  v1 → v2 (schema_ver +1, +5 handles, +2 fixtures)
+# ledger        unchanged
+# 2 staged (pending_applies pend_77b1)
```

---

### Hunk 3 — §9 Step C — `--attention` as `--caps` filter

```diff
 # 9. Human steward reviews unified inbox and approves (or rejects)
 unset CAPCLI_PERMIT
-capcli status --attention
+capcli status --caps --attention
+# escrow_order  awaiting_approval 2   dlq 0   quarantined 0
+# pending_applies 1   pend_77b1  staged  base=9f4c1a8d2e77  class=additive_surface  env=sim
 capcli apply --approve pend_77b1
 # (Rejection path: `capcli apply --reject pend_77b1`)
```

---

### Hunk 4 — §9 Step D — remove retired default-view queries

```diff
 capcli inspect pending_applies --format json
 capcli inspect resource:stripe --format json
 capcli inspect view:buyer_risk_profile --format json
-capcli query overview --scope-key tenant_acme --format json
-capcli query diagnostic_trace '{"corr_id":"corr_ord_900"}' --scope-key tenant_acme --format json
-capcli query primitive_failures --scope-key tenant_acme --format json
-capcli query primitive_cost --scope-key tenant_acme --format json
```

---

### Hunk 5 — §9 Step D — `inspect <turn_id>` after `E_CONTRACT_VIOLATION`

```diff
 capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' --force --format json
 # -> exit 1, stderr.code: "E_BANNED_FLAG"
-capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' --format json
-# -> exit 1, stderr.code: "E_CONTRACT_VIOLATION"
+capcli emit escrow_order:ord_900.steward_approved '{"gate_id":"7d3c2b1a","decision":"approve"}' --format json
+# -> exit 1, stderr: {"code":"E_CONTRACT_VIOLATION","trace_id":"trace_88c2",
+#                     "hint":"inspect trace_88c2 for full trace"}
+capcli inspect trace_88c2
+# outcome: denied  E_CONTRACT_VIOLATION
+# signal:  escrow_order:ord_900.steward_approved  (sig_88c2)
+# permit:  perm_agt_81f2  agent  scope=tenant_acme  budget=499/500 pre-turn
+#   required: approve:escrow.high_value
+#   held:     —
+# pre_state: { status: awaiting_approval, gate: 7d3c2b1a }
+# remedy:    grant approve:escrow.high_value or use a human permit
+# next_command: capcli permit grant --rights approve:escrow.high_value --scope-key tenant_acme
```

---

**What stays untouched in Part 3:** §1–§6 (workspace layout, root config, `lib/`, `resources/`, `views/`, cells) — no fixture rewrite, no schema rewrite. §7 scenario unchanged (it exercises the runtime, not the discovery surface). §9 Step D recoveries (§17: `inspect inbox|quarantined|ambiguous|dlq`, `reconcile-io`, `repair --drop-poison`, `backup|restore`) stay — `inspect <target>` keeps its View-backed targets. Step D §15 (`query escrow_queue`, `query buyer_risk_profile`, `--if-state`, `--since`, `=:<CAS>`) untouched — those are user-authored views, not defaults. Step B §6 `query subsequences` untouched — surviving default. MCP (§16) untouched — `TransportApp` shape unchanged; MCP clients now route `status --caps` and `inspect <cell>` through `query` with `_sync`, not new tools.

The three-part set lands the one structural move (registry as live ontology) with zero new primitives, zero signal/effect/schema-field changes, and a **net reduction** in default shipped views from five to one.



**Part 1/3** — `docs/capcli.architecture.md`

Seven hunks. Closes C1–C3 (coherence tears) and G1/G2/G3/G5/G6/G7/G8. G4 landed with rate-bucket deferred; Day-1 leaves it in `io.wire.ts` memory.

---

### Hunk 1 — §1.1 — `.summary()` modifier + manifest derivation

```diff
- ... TypeScript-only immutable builder (`cell(id).doc(...).partitioned(by, opts?)|stateless()|singleton().limits(...).state(schema, st => ...).rights([...]).messages({...}).handlers({...}).subscribes({...}).fixtures(...).build()`) using shallow ...
+ ... TypeScript-only immutable builder (`cell(id).doc(...).summary(...).partitioned(by, opts?)|stateless()|singleton().limits(...).state(schema, st => ...).rights([...]).messages({...}).handlers({...}).subscribes({...}).fixtures(...).build()`) using shallow ...
```

```diff
-  - The extracted `manifest` derives `schema_ver` (...), `concurrency` (...), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `indexes[]`, ...
+  - The extracted `manifest` derives `schema_ver` (...), `concurrency` (...), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `summary?` (from `.summary(text)` when declared — `≤ 60` chars, else first sentence of `.doc()`), `indexes[]`, ...
```

---

### Hunk 2 — §4.4 `status`

```diff
-| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`). `--caps` is the primary discovery projection over `registry.json` × live state — one line per cell/view/resource with `schema_ver`, doc, row count, health, quarantined/dlq counts. `--attention` filters `--caps` to non-healthy entries (pending_applies, approval_gates, quarantined, dlq, ambiguous_io). `--drift` shows the registry delta vs `active_bundle_sha` (added/removed/changed capability lines), not a boolean. `--slice <cell>` reports slice membership inside `--caps`. `--receipt`, `--watch` (non-agent TTY live refresh) unchanged. Budget-exempt. |
+| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`). `--caps` is the primary discovery projection over `registry.json` × live state — one line per cell/view/resource with `schema_ver`, `summary?` (or first sentence of `.doc()`), row count, health, quarantined/dlq counts, per-cell `can_invoke N/M` (messages the current permit's `rights[]` cover, over total declared handles — matches the itemized coverage `inspect <cell>` renders), per-resource `ambiguous` count and `last_error` (from `io_outbox`). When `--session <id>` or `CAPCLI_SESSION` is set, a leading `session: <id>` line. `--attention` filters `--caps` to non-healthy entries (pending_applies, approval_gates, quarantined, dlq, ambiguous_io). `--drift` shows the registry delta vs `active_bundle_sha` (added/removed/changed capability lines), not a boolean. `--slice <cell>` reports slice membership inside `--caps`. `--receipt`, `--watch` (non-agent TTY live refresh) unchanged. Budget-exempt. |
```

---

### Hunk 3 — §4.4 `inspect`

```diff
-| **`inspect <target>`** | Targets resolve against `registry.json` first, then live state, then journal. `<cell>` prints the registry drill — `schema_ver`, doc, concurrency, lifecycle, indexes, refs, rights, prefetch, subscribes, declared handle transitions + `requireClean`/`requireRight`, invocable fixture names + expected effects, live row count + status breakdown + quarantined/dlq counts — not a `View` query. `<turn_id>` prints the journal row with derived `remedy` + `next_command` (recomputed at read time from `error_code`, `permit_id`, `signal_id`, `state_diff_json` + `registry.json`; no stored remedy column). `<corr>` is the causal intent tree. `<cell>:<key>`, `inbox|dlq|quarantined|ambiguous|pending_applies`, `resource:<id>`, `view:<id>` remain `View`-backed. `--session <id>` filters journal rows by `audit_meta_json.session_id`. Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
+| **`inspect <target>`** | Targets resolve against `registry.json` first, then live state, then journal. `<cell>` prints the registry drill — `schema_ver`, `summary?`/doc, concurrency, lifecycle, indexes, refs, rights, prefetch, subscribes, declared handle transitions + `requireClean`/`requireRight` + **observed** transition counts (`journal.state_diff_json` filtered to `outcome = 'committed'`; `declared \| observed` rendered side-by-side, never stored), per-handle `[covered]` or `[missing: <right>]` against the current permit's `rights[]` (same coverage `status --caps` summarizes as `can_invoke N/M`), invocable fixture names + `expect_effects`, live row count + status breakdown + quarantined/dlq counts — not a `View` query. `<cell> --for <permit_id>` re-renders the coverage column against a specific permit. `<cell> --turns [--within <dur>] [--outcome <outcome>] [--limit N]` lists recent journal rows for the cell (`--within` reads `journal.ingest_ts`, never a `View` baseline; `--since` retains its View-baseline meaning). `<turn_id>` prints the journal row with derived `remedy` + `next_command` (recomputed at read time from `error_code`, `permit_id`, `signal_id`, `state_diff_json` + `registry.json`; no stored remedy column). `<corr>` is the causal intent tree. `<permit_id>` (matching `^perm_`) delegates to `permit inspect`. `<cell>:<key>`, `inbox|dlq|quarantined|ambiguous|pending_applies`, `resource:<id>`, `view:<id>` remain `View`-backed; `resource:<id>` also renders live `ambiguous` count and `last_error` from `io_outbox` (rate-bucket state lives in `io.wire.ts` memory and is not surfaced in v1). `--session <id>` filters journal rows by `audit_meta_json.session_id`; `inspect session:<id>` returns a session summary (turn count, outcome breakdown, last error, last remedy). Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
```

---

### Hunk 4 — §4.4 `emit`

```diff
-| **`emit <target> <json\|@file>`** | Enqueues `Signal` (client resolves `@file.json` and inline `"@blob:<path>"`, streaming blobs to `blob.put` over RPC before submission; `--intent` required in `prod` and non-`dev` `io.*`/`apply`; `--dedup-key`; `--expected-epoch` / `--if-state <token>` CAS; `--wait` settles ready/active `corr_id` work and reports closed `wait_status`: `settled \| parked_gate \| parked_backoff \| timeout`; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`; `--fixture <name>` reads payload from the target cell's fixture, infers `message` from the fixture when `<target>` is `<cell>:<partition_key>`, resolves `<partition_key>` from `payload[manifest.partition_by]` when omitted (`E_NEEDS_INPUT` if absent); `--dry-run` runs the handler in a cold subprocess against hydrated pre-state (fixture `state` if `--fixture`, else live cell state, or `--state @file` override), prints `Effect[]` diff, exits without commit (`state_modified: false`); `--session <id>` stamps `journal.audit_meta_json.session_id`). Accepts `@dyffr` Baseline/View flags; supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
+| **`emit <target> <json\|@file>`** | Enqueues `Signal` (client resolves `@file.json` and inline `"@blob:<path>"`, streaming blobs to `blob.put` over RPC before submission; `--intent` required in `prod` and non-`dev` `io.*`/`apply`; `--dedup-key`; `--expected-epoch` / `--if-state <token>` CAS; `--wait` settles ready/active `corr_id` work and reports closed `wait_status`: `settled \| parked_gate \| parked_backoff \| timeout`; `--replay-dlq <signal_id\|--target <t>> --dry-run → --confirm`; `--fixture <name>` reads payload from the target cell's fixture, infers `message` from the fixture when `<target>` is `<cell>:<partition_key>`, resolves `<partition_key>` from `payload[manifest.partition_by]` when omitted (`E_NEEDS_INPUT` if absent); `--dry-run` runs the handler in a cold subprocess against hydrated pre-state (fixture `state` if `--fixture`, else live cell state, or `--state @file` override), **applies the same `upcastState`/`upcastSignal` pipeline as `verify` Stage 2 for fixtures declaring `schema_ver < manifest.schema_ver`** (fixture replay is identical across both paths), prints `Effect[]` diff and — when `--fixture` is set — `match: true` or `drift: expected <…> got <…>` against `fixture.expect_effects`, exits without commit (`state_modified: false`); `--session <id>` stamps `journal.audit_meta_json.session_id` with `CAPCLI_SESSION` env fallback). Accepts `@dyffr` Baseline/View flags; supports `io.<resource_id>.<op>` probes in `sim`/`dev`. |
```

---

### Hunk 5 — §5.1 Stage 2 — upcast parity note

```diff
-2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `BUN_BE_BUN=1` subprocesses over pre-bundled `.js` (automatically piping `schemaVer < manifest.schema_ver` fixtures through `upcastState`/`upcastSignal`).
+2. **Determinism:** Double-run `stdin → stdout` JCS determinism across fresh cold `BUN_BE_BUN=1` subprocesses over pre-bundled `.js` (automatically piping `schemaVer < manifest.schema_ver` fixtures through `upcastState`/`upcastSignal` — the same pipeline `emit --dry-run --fixture` applies at read time; a fixture that replays cleanly here replays identically there).
```

---

### Hunk 6 — §5.1 Stage 7 — summary + expect_effects conformance

```diff
-7. **Anti-Cheating (`Governance`) & Surface Conformance (`Surface`):** When an applied bundle exists, `Governance` diffs against `capcli.db` `bundles` (or hydrated `<state>/public/bundles/<applied_sha>`, forbidding silent `golden: true` deletion/edit). Surface conformance executes in the same single pass (`--no-surface` skips) inside `packages/cli` to verify `SKILL.md` drift, JSON envelope token cage, zero banned flags, and complete registry projections in `status --caps` and `inspect <cell>` (every cell/view/resource present, every handle with declared transitions, every fixture invocable via `--fixture`).
+7. **Anti-Cheating (`Governance`) & Surface Conformance (`Surface`):** When an applied bundle exists, `Governance` diffs against `capcli.db` `bundles` (or hydrated `<state>/public/bundles/<applied_sha>`, forbidding silent `golden: true` deletion/edit). Surface conformance executes in the same single pass (`--no-surface` skips) inside `packages/cli` to verify `SKILL.md` drift, JSON envelope token cage, zero banned flags, and complete registry projections in `status --caps` and `inspect <cell>` (every cell/view/resource present, every handle with declared transitions, every fixture invocable via `--fixture`); `.summary()` values, when present, are `≤ 60` chars and non-empty; every fixture carries `expect_effects`.
```

---

### Hunk 7 — §8 definitions — `session` + `summary`

```diff
 | `scope_key` | Indexed tenant/isolation partition key bound uniformly across `cells`, `signals`, `io_outbox`, `blob_refs`, `journal`, and `View`s. |
+| `session` | Opaque audit label (`≤ 64` chars) stamped into `journal.audit_meta_json.session_id` via `emit --session <id>` or `CAPCLI_SESSION` env; `inspect --session <id>` and `inspect session:<id>` filter/aggregate journal rows by it. Surface never auto-mints a session; harnesses pass their own. |
 | `Snapshot` | Atomic `VACUUM INTO` copy of `capcli.db` stored in `.capcli/private/snapshots/` (or exported with `snapshot.manifest.json` and `snapshot_sha256`, *v2*). |
+| `summary` | Optional `≤ 60`-char one-line label declared via `.summary(text)` on `cell()`; `status --caps` renders it in place of the first sentence of `.doc()`. Persisted in `registry.json` and checked by Stage 7. |
```

---

**Part 2/3** next: `docs/capcli.project-structure.md` — `sdk` `.summary()` modifier, `registry-projection.core.ts` gains `projectAvailable`/`projectObservedTransitions`/`projectInspectCellTurns`/`projectInspectResource`/`projectInspectPermit`, `surface.types.ts` new result types, `verbs.wire.ts` target dispatch + `CAPCLI_SESSION`, `surface-verify.wire.ts` Stage 7 additions, `governance/verify.wire.ts` summary in manifest. No `packages/{protocol,engine}` change — `audit_meta_json` stays opaque, `io_outbox` aggregates use the same `{ readonly: true }` pool.



**Part 2/3** — `docs/capcli.project-structure.md`

Nine hunks. `packages/{protocol,engine}` untouched — `journal` columns exist (`state_diff_json`, `ingest_ts`, `audit_meta_json`), `io_outbox` exists, `permits` exists. All new reads are `{ readonly: true }` queries via the existing pool. `CAPCLI_SESSION` is an env var resolved in CLI flags, not an Engine contract. `summary` is a manifest field, not a schema change.

---

### Hunk 1 — §5.2 `packages/sdk` — `builder.types.ts`

```diff
-│   ├── builder.types.ts         # SDK-local fluent builder generics (CellBuilder<TMode, TState, TMessages>, ResourceBuilder, ScenarioBuilder)
+│   ├── builder.types.ts         # SDK-local fluent builder generics (CellBuilder<TMode, TState, TMessages>, ResourceBuilder, ScenarioBuilder); CellBuilder carries `.summary(text: string)` — chainable, emits `summary?: string` into manifest
```

---

### Hunk 2 — §5.2 `packages/sdk` — `cell.core.ts`

```diff
-│   ├── cell.core.ts             # Immutable `cell()` builder, effect compactor, ctx.awaitIo/awaitSend/awaitTimeout, views.<k>.fence(), manifest extraction
+│   ├── cell.core.ts             # Immutable `cell()` builder, effect compactor, ctx.awaitIo/awaitSend/awaitTimeout, views.<k>.fence(), manifest extraction; `.summary(text)` modifier (emits `summary?: string`; build-time validated `≤ 60` chars and non-empty; fallback to first sentence of `.doc()` is a render-time rule in `format.core.ts`, not stored)
```

---

### Hunk 3 — §5.5 `packages/cli` — `surface.types.ts`

```diff
-│   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext, RegistryJson, RegistryCellEntry, RegistryFixtureEntry, JournalRow, CapsEntry, InspectCellResult, InspectTurnResult, DriftEntry
+│   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext, RegistryJson, RegistryCellEntry, RegistryFixtureEntry, JournalRow, CapsEntry (gains `can_invoke: { covered: number; total: number }`, `ambiguous: number`, `last_error: string | null`), InspectCellResult (gains `observed_transitions: ObservedTransition[]`, `coverage: { covered: string[]; missing: { msg: string; missing_right: string }[] }`), InspectTurnResult, DriftEntry, ObservedTransition ({ msg, from_status: string | null, to_status: string, count: number }), InspectCellTurnsResult, InspectResourceResult ({ static: RegistryResourceEntry; ambiguous: number; last_error: string | null }), InspectPermitResult, InspectSessionResult ({ session_id, turns, outcomes: Record<string, number>, last_error: string | null, last_remedy: string | null }), FixtureDryRunResult ({ match: true } | { match: false; drift: { expected: EffectKind[]; got: EffectKind[] } })
```

---

### Hunk 4 — §5.5 `packages/cli` — `flags.core.ts`

```diff
-│   ├── flags.core.ts            # 12 universal flags, 4 banned flags (`E_BANNED_FLAG`), principal/PTY/CI/harness output routing
+│   ├── flags.core.ts            # 12 universal flags, 4 banned flags (`E_BANNED_FLAG`), principal/PTY/CI/harness output routing; `CAPCLI_SESSION` env resolved into `--session <id>` fallback (forwarded to `emit` audit_meta and `inspect --session` / `inspect session:<id>`; Surface never auto-mints)
```

---

### Hunk 5 — §5.5 `packages/cli` — `registry-projection.core.ts`

```diff
-│   ├── registry-projection.core.ts # Pure projections over (registry.json, live counts, journal row): `projectCaps`, `projectInspectCell`, `projectInspectTurn`, `projectDrift`, `deriveRemedy` (journal row + registry → `{ remedy, next_command }`, read-time only, no stored column)
+│   ├── registry-projection.core.ts # Pure projections over (registry.json, live counts, journal rows, permit row): `projectCaps` (gains `summarizeCoverage(permitRights, messages)` → `{ covered, total }` per cell; resource line gains `ambiguous`, `last_error`), `projectInspectCell` (gains `projectObservedTransitions(committedJournalRows)` → `ObservedTransition[]`; coverage via `summarizeCoverage`; accepts optional permit override for `--for <permit_id>`), `projectInspectCellTurns(journalRows, { within_ms?, outcome?, limit })`, `projectInspectTurn`, `projectInspectResource(registry, ioOutboxRows)`, `projectInspectPermit(permitRow, journalSummary)`, `projectSessionSummary(journalRows)`, `projectDryRunMatch(fixture, effects)`, `projectDrift`, `deriveRemedy` (journal row + registry → `{ remedy, next_command }`, read-time only, no stored column)
```

---

### Hunk 6 — §5.5 `packages/cli` — `registry-projection.wire.ts`

```diff
-│   ├── registry-projection.wire.ts # Fetches registry.json from `bundles` table / `<state>/public/bundles/<sha>/`, runs direct parameterized SQL on the `{ readonly: true }` pool for live counts and journal rows (discovery projections are not user-authored Views), delegates shape to `registry-projection.core.ts`, text to `format.core.ts`
+│   ├── registry-projection.wire.ts # Fetches registry.json from `bundles` table / `<state>/public/bundles/<sha>/`; direct parameterized SQL on the `{ readonly: true }` pool for live counts (`cells`), `permits` (current permit for `can_invoke`; `--for <permit_id>` override), `io_outbox` (`inspect resource:<id>` — `ambiguous` count, most recent `error_code`), `journal` filtered by `cell_type` + `outcome = 'committed'` (observed transitions read from `journal.state_diff_json`'s `before.status` / `after.status` pair), `journal` by `cell_type` + optional `ingest_ts > now - within` + optional `outcome` (`--turns`), `journal` by `audit_meta_json.session_id` (`inspect --session <id>` and `inspect session:<id>`); discovery projections are not user-authored Views; delegates shape to `registry-projection.core.ts`, text to `format.core.ts`
```

---

### Hunk 7 — §5.5 `packages/cli` — `format.core.ts`

```diff
-│   ├── format.core.ts           # `Bun.stringWidth()` renderers (span+caret, Unicode tree, receipt, sliced doc; zero `|`), `> next:` / `! err=` footers, `status --caps` map renderer, `inspect <cell>` registry drill renderer, `inspect <turn_id>` journal+remedy renderer, `status --drift` registry delta renderer, `emit --dry-run` `Effect[]` diff renderer
+│   ├── format.core.ts           # `Bun.stringWidth()` renderers (span+caret, Unicode tree, receipt, sliced doc; zero `|`), `> next:` / `! err=` footers, `status --caps` map renderer (cell line: `<id> <v> <summary?> <rows> [covered/M] [quarantined N] [dlq N]`; resource line: `<id> [io ok/err] [ambiguous N] [last_error]`; optional `session: <id>` header), `inspect <cell>` registry drill renderer (handle line: `<msg> <from> → <to> [declared | observed N] [covered]` or `[missing: <right>]`; `--for <permit_id>` header), `inspect <cell> --turns` tabular rows, `inspect <turn_id>` journal+remedy renderer, `inspect <resource:id>` renderer (static block + live `ambiguous`/`last_error`), `inspect session:<id>` summary renderer, `status --drift` registry delta renderer, `emit --dry-run` `Effect[]` diff renderer (with `match: true` line or `drift: expected <…> got <…>` when `--fixture`), fixture dry-run `match`/`drift` line
```

---

### Hunk 8 — §5.5 `packages/cli` — `verbs.wire.ts`

```diff
-│   ├── verbs.wire.ts            # 10-verb handlers (`status --caps|--attention|--drift|--slice`, `inspect <cell|turn_id|corr|cell:key|inbox|dlq|quarantined|ambiguous|pending_applies|resource:<id>|view:<id>> --session`, `emit --fixture <name> [--dry-run] [--state @file] [--session <id>]`) + `up`/`down` daemon orchestrator + `assets/sdk/` -> `.capcli/public/sdk/` materializer
+│   ├── verbs.wire.ts            # 10-verb handlers (`status --caps|--attention|--drift|--slice` + optional `--session <id>`, `inspect <cell|turn_id|corr|cell:key|inbox|dlq|quarantined|ambiguous|pending_applies|resource:<id>|view:<id>|permit_id|session:<id>> --session [--for <permit_id>] [--turns [--within <dur>] [--outcome <o>] [--limit N]]`, `emit --fixture <name> [--dry-run] [--state @file] [--session <id>]` — `--session` falls back to `CAPCLI_SESSION`; `--dry-run --fixture` returns `FixtureDryRunResult`; `inspect <permit_id>` delegates to `permit inspect`; `inspect session:<id>` aggregates journal) + `up`/`down` daemon orchestrator + `assets/sdk/` -> `.capcli/public/sdk/` materializer
```

---

### Hunk 9 — §5.5 `packages/cli` — `surface-verify.wire.ts`

```diff
-│   ├── surface-verify.wire.ts   # Stage 7 Surface conformance check (`SKILL.md` drift, token cage, banned flags, registry-projection completeness — every cell/view/resource present in `status --caps`, every handle with declared transitions, every fixture invocable via `emit --fixture`)
+│   ├── surface-verify.wire.ts   # Stage 7 Surface conformance check (`SKILL.md` drift, token cage, banned flags, registry-projection completeness — every cell/view/resource present in `status --caps`, every handle with declared transitions, every fixture invocable via `emit --fixture`, every fixture carrying `expect_effects`, `.summary()` values when declared `≤ 60` chars and non-empty, `CAPCLI_SESSION` env precedence honored)
```

---

**What stays untouched in Part 2:** §1 root topology, §2 package DAG, §3 FCIS roles and import matrix, §4 hard ceilings, §5.1 protocol, §5.3 engine, §5.4 governance (Stage 1's `summary` emission is a pass-through from the SDK-derived manifest — no governance file edit), §6 build pipeline, §7 runtime workspace, §8 alignment checklist. `packages/{protocol,engine,governance}` receive zero edits. `knip.json` unchanged — every new export is reachable from `verbs.wire.ts`. `jscpd` unchanged — `summarizeCoverage` / `projectObservedTransitions` / `projectInspectCellTurns` are distinct functions, no copy-paste block exceeds 50 tokens. `journal.state_diff_json`'s `before.status`/`after.status` pair is documented as an implementation contract on that existing JSON column, not a schema change.

**Part 3/3** next: `docs/capcli.demo.md` — the walkthrough extends to show `can_invoke N/M` in `status --caps`, observed transitions beside declared in `inspect <cell>`, the fixture dry-run `match`/`drift` line, `inspect <turn_id>` mid-loop, `inspect session:<id>` at resume, `inspect resource:stripe` live `last_error`.


**Part 3/3** — `docs/capcli.demo.md`

Ten hunks. `.summary()` declared on `escrow_order`; `CAPCLI_SESSION` env; `status --caps` shows `can_invoke`, `ambiguous`/`last_error`; `inspect <cell>` shows `declared | observed` transitions + coverage; `emit --dry-run --fixture` shows `match: true`; `inspect resource:<id>` live block; `--turns`/`--for`/`<permit_id>`/`session:<id>` drills. Retired `escrow_order v2` doc-derived header is replaced by `.summary()`.

---

### Hunk 1 — `cells/escrow_order/index.ts` — declare `.summary()`

```diff
 export const { manifest, handle, fixtures, upcastState, upcastSignal } = cell('escrow_order')
   .doc('Durable multi-step escrow order saga with human high-value gate')
+  .summary('Escrow saga: high-value gate')
   .partitioned('order_id', { lifecycle: 'ephemeral', ttlMs: 90 * 86_400_000 })
```

---

### Hunk 2 — §8 `registry.json` excerpt — summary field

```diff
       "escrow_order": {
-        "summary": "Durable multi-step escrow order saga with human high-value gate",
+        "summary": "Escrow saga: high-value gate",
         "schema_ver": 2,
```

---

### Hunk 3 — §9 Step B — `CAPCLI_SESSION` export

```diff
 export CAPCLI_ENDPOINT="https://127.0.0.1:8443"
 export CAPCLI_PERMIT="cap_agt_9e4c_one_time_secret"
+export CAPCLI_SESSION="sess_abc123"
 capcli status --format json
```

---

### Hunk 4 — §9 Step B — `status --caps` output

```diff
 capcli status --caps
-# cells (6)
-#   escrow_order     v2  saga, high-value gate   4 rows  2 awaiting_approval  0 quarantined  0 dlq
-#   buyer_profile    v1  risk posture           12 rows  0 quarantined
-#   ledger           v1  double-entry holds      4 rows  0 quarantined
-#   notify            -  stateless alerts         -      io 3 sent / 1 failed
-#   risk_policy      v1  singleton thresholds    1 row   healthy
-#   legacy_fee_calc  v1  RETIRED (safe)
-# views (3: escrow_queue, buyer_risk_profile, subsequences)   resources (2: stripe, slack)
+# session: sess_abc123
+# cells (6)
+#   escrow_order     v2  Escrow saga: high-value gate   4 rows  can_invoke 8/9  2 awaiting_approval  0 quarantined  0 dlq
+#   buyer_profile    v1  Buyer risk posture & manual-review flags  12 rows  can_invoke 1/1  0 quarantined
+#   ledger           v1  Double-entry escrow fund reservation  4 rows  can_invoke 0/3  0 quarantined
+#   notify            -  Stateless alert dispatcher   -  can_invoke 0/1  io 3 sent / 1 failed
+#   risk_policy      v1  Per-scope singleton thresholds  1 row  can_invoke 0/2  healthy
+#   legacy_fee_calc  v1  RETIRED (safe)  -  can_invoke 0/1
+# views (3: escrow_queue, buyer_risk_profile, subsequences)
+# resources (2: stripe, slack)
+#   stripe  io 12 ok / 2 err  ambiguous 1  last_error E_IO_AMBIGUOUS
+#   slack   io 3 ok / 1 err
 #
 # > next: inspect escrow_order
```

---

### Hunk 5 — §9 Step B — `inspect escrow_order` registry drill

```diff
 capcli inspect escrow_order
-# escrow_order v2  (partitioned by order_id, ephemeral 90d)
-# handles:
-#   stripe_intent_ready   reserved → awaiting_approval | reserved | failed
-#   steward_approved      awaiting_approval → reserved | failed   [require approve:escrow.high_value]
-#   stripe_webhook_captured  reserved → webhook_received          [taint any]
-#   saga_timeout          awaiting_payment | reserved | awaiting_approval → failed
-#   ... 6 more
-# fixtures (invocable): high_value_parks_at_approval_gate, v1_checkout_upcasts_to_v2
-# health: ok  0 quarantined  0 dlq
-#
-# > next: emit escrow_order --fixture high_value_parks_at_approval_gate --dry-run
+# escrow_order v2  Escrow saga: high-value gate
+# partitioned by order_id, ephemeral 90d  can_invoke 8/9  (permit perm_agt_81f2)
+# handles:  declared | observed
+#   stripe_intent_ready      reserved → awaiting_approval | reserved | failed   [3 | 0 | 1]   [covered]
+#   steward_approved         awaiting_approval → reserved | failed              [0 | 0]       [missing: approve:escrow.high_value]
+#   stripe_webhook_captured  reserved → webhook_received                        [1]           [covered]
+#   saga_timeout             awaiting_payment | reserved | awaiting_approval → failed   [0]   [covered]
+#   ... 5 more (all covered)
+# subscribes: topic.fraud_flagged
+# fixtures (invocable): high_value_parks_at_approval_gate, v1_checkout_upcasts_to_v2
+# health: ok  0 quarantined  0 dlq
+#
+# > next: emit escrow_order --fixture high_value_parks_at_approval_gate --dry-run
```

---

### Hunk 6 — §9 Step B — `emit --dry-run --fixture` shows `match: true`

```diff
 capcli emit escrow_order:ord_900 --fixture high_value_parks_at_approval_gate --dry-run
 # pre-state: reserved (fixture)  →  next: awaiting_approval
 # effects: [Mutate, Send topic.escrow_event, Cancel, Send]
+# match: true  (expect_effects)
 # state_modified: false
```

---

### Hunk 7 — §9 Step D — `inspect resource:stripe` live block

```diff
 capcli inspect resource:stripe --format json
+# {
+#   "resource_id": "stripe",
+#   "static": { "ops": ["create_intent","capture","refund"],
+#               "openapi_lock_sha": "7b91c4e2…",
+#               "vault_refs": ["vault://stripe_sk","vault://stripe_whsec","vault://stripe_whsec_next"] },
+#   "live": { "ambiguous": 1, "last_error": "E_IO_AMBIGUOUS", "last_error_ts": 1733417820000 }
+# }
```

---

### Hunk 8 — §9 Step D — `inspect <cell> --turns` (new)

```diff
 capcli inspect view:buyer_risk_profile --format json
+capcli inspect escrow_order --turns --within 1h --outcome denied --limit 5
+# 1733417890123  trace_88c2  denied  E_CONTRACT_VIOLATION  steward_approved  perm_agt_81f2
+# > next: inspect trace_88c2
```

---

### Hunk 9 — §9 Step D — `inspect <permit_id>` delegation + `--for <permit_id>`

```diff
 capcli permit inspect perm_agt_81f2 --format json
+capcli inspect perm_agt_81f2 --format json
+# (delegates to `permit inspect`; same JSON shape)
+capcli inspect escrow_order --for perm_human_01
+# (re-renders coverage against perm_human_01)  can_invoke 9/9
+#   steward_approved  [covered]   ← flips from [missing: approve:escrow.high_value]
```

---

### Hunk 10 — §9 Step D end — `inspect session:<id>` at resume

```diff
 capcli data restore snap_apply_1733417820_9f4c1a8d
 capcli up --env sim --webhook-addr 127.0.0.1:8080 --rpc-addr 127.0.0.1:8443
+capcli inspect session:sess_abc123
+# session sess_abc123
+#   47 turns  committed 41  denied 3  cancelled 2  dlq 1
+#   last error: E_CONTRACT_VIOLATION (trace_88c2)
+#   last remedy: grant approve:escrow.high_value or use a human permit
+# > next: inspect trace_88c2
 capcli permit revoke perm_agt_81f2 --dry-run
 capcli permit revoke perm_agt_81f2 --confirm
 capcli down
```

---

**What stays untouched in Part 3:** every cell handler, every fixture definition, every scenario, every View SQL, `lib/escrow_math.ts`, both `resources/*.ts`, `system.manifest`, `instance.json`, `tsconfig.json`. The runtime behaviour is identical — the patches surface data already produced by `journal`, `io_outbox`, `permits`, and `registry.json`. Retired default-view `query` lines from prior parts remain retired. MCP example (§16) unchanged — `TransportApp` shape and tool count are untouched; `status --caps` and `inspect <cell>` go over `query` with `_sync` as before, the projection change is server-side.

**Net across the three parts (1/3 + 2/3 + 3/3):** zero new primitives, zero `Signal` field changes, zero `Effect` variant changes, zero `capcli.db` schema changes, zero `packages/{protocol,engine,governance}` edits. Registry.json gains `summary` (from the SDK modifier) and remains the sole ontology carrier; `journal.state_diff_json` is read in its existing shape (`before.status`/`after.status`) with no stored column added; coverage is a pure projection over `permit.rights × registry.messages`; `CAPCLI_SESSION` is a CLI env var, not an Engine contract. Default shipped views stay at one (`subsequences`). The coherence tears (C1 dry-run/verify fixture parity, C2 declared vs. observed transitions, C3 fixture `expect_effects` comparison) and the primary coverage gaps (G1 itemized affordance, G2 cell-scoped turns) are closed. G4 rate-bucket live state is documented as v2 — Day-1 `inspect resource:<id>` shows `ambiguous` + `last_error` from `io_outbox` only.

**Follow-up patches — all three parts bundled**

Decisions locked: drop `last_error` from v1 (revert earlier claim; `io_outbox.error_code` doesn't exist — v2); `.doc()` required by SDK builder, `.summary()` optional; `.summary() ≤ 60` enforced at SDK build, Stage 7 double-checks; `--dry-run` skips ingress gates, reports `would_deny`, no budget debit, allowed on quarantined/paused; `can_invoke` = `summarizeCoverage(permit, cellEntry)`; `--for` cross-permit = `principal === 'human'`; MCP = 8 tools; journal indexes added at boot. #20 SKILL.md was already patched in Part 1/3 of the prior set — no change.

---

## Part 1/3 — `docs/capcli.architecture.md`

### Hunk 1 — §1.1 — `.doc()` required, `.summary()` optional

```diff
- ... TypeScript-only immutable builder (`cell(id).doc(...).summary(...).partitioned(by, opts?)|stateless()|singleton().limits(...).state(schema, st => ...).rights([...]).messages({...}).handlers({...}).subscribes({...}).fixtures(...).build()`) ...
+ ... TypeScript-only immutable builder (`cell(id).doc(...).summary(...).partitioned(by, opts?)|stateless()|singleton().limits(...).state(schema, st => ...).rights([...]).messages({...}).handlers({...}).subscribes({...}).fixtures(...).build()`); `.doc(text)` is required — builder throws if absent; `.summary(text)` is optional ...
```

```diff
-  - The extracted `manifest` derives `schema_ver` (...), `concurrency` (...), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `summary?` (from `.summary(text)` when declared — `≤ 60` chars, else first sentence of `.doc()`), `indexes[]`, ...
+  - The extracted `manifest` derives `schema_ver` (...), `concurrency` (...), `lifecycle` (`permanent | ephemeral(ttl_ms)`), `retired?: boolean`, `doc: string` (required), `summary?: string` (from `.summary(text)` when declared — `≤ 60` chars, else first sentence of `.doc()`), `indexes[]`, ...
```

### Hunk 2 — §2.1 — journal indexes

```diff
 - **Atomic Journal:** `journal` inserts inside the same `BEGIN IMMEDIATE` as `cells`/`signals`/`io_outbox`. Denied gates (`exit 1`/`3`) append a `denied` row (`error_code`, measured vs ceiling). Pre-state + prefetches + `(ctx_ts, signal_id)` populate on failures for exact fixture extraction.
+- **Journal Indexes (boot-time, `CREATE INDEX IF NOT EXISTS`):** `idx_journal_cell_ingest ON journal(cell_type, ingest_ts)` and `idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)` — required so `inspect <cell> --turns` and `projectObservedTransitions` (`GROUP BY state_diff_json` filtered by `cell_type` + `outcome = 'committed'`) stay O(log n) under the 50 ms txn ceiling.
```

### Hunk 3 — §4.1 — MCP tool surface

```diff
-`packages/cli` implements the real `@dyffr/contracts` `TransportApp` (`{ name: "capcli", version: 1, capabilities: { baseline: true, merkle: true, wal: false, gate: false }, commands, invoke }`) driving `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp` over stdio or Streamable HTTP).
+`packages/cli` implements the real `@dyffr/contracts` `TransportApp` (`{ name: "capcli", version: 1, capabilities: { baseline: true, merkle: true, wal: false, gate: false }, commands, invoke }`) driving `@dyffr/cli` (`serveCli`) and `@dyffr/mcp` (`serveMcp` over stdio or Streamable HTTP). `serveMcp` registers **8 tools** matching the verb surface 1:1 — `status`, `inspect`, `emit`, `query`, `verify`, `apply`, `permit`, `data` — each accepting the same flag grammar as its CLI verb (`--caps`, `--attention`, `--drift`, `--turns`, `--for`, `--fixture`, `--dry-run`, `--session`, `_sync` etc.) via `arguments` on the MCP call. `init`, `up`, `down` remain CLI-only (workspace bootstrap and daemon lifecycle are not agent-invocable). Every CLI verb response has an MCP parity response; the token cage (§4.3) and `TransportErrorPayload` shape are identical over MCP.
```

### Hunk 4 — §4.4 status row — drop `last_error`

```diff
-| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`). `--caps` is the primary discovery projection over `registry.json` × live state — one line per cell/view/resource with `schema_ver`, `summary?` (or first sentence of `.doc()`), row count, health, quarantined/dlq counts, per-cell `can_invoke N/M` (messages the current permit's `rights[]` cover, over total declared handles — matches the itemized coverage `inspect <cell>` renders), per-resource `ambiguous` count and `last_error` (from `io_outbox`). When `--session <id>` or `CAPCLI_SESSION` is set, a leading `session: <id>` line. ... |
+| **`status`** | ≤ 200-token `whoami` + daemon heartbeat + health (`principal`, `taint`, `scope_key`, `turn_budget`, `tightest_constraint`, `can_invoke_now`, `blocking_reasons[]` incl. `dispatcher_offline`). `--caps` is the primary discovery projection over `registry.json` × live state — one line per cell/view/resource with `schema_ver`, `summary?` (or first sentence of `.doc()`), row count, health, quarantined/dlq counts, per-cell `can_invoke N/M` (messages the current permit's `rights[]` cover, over total declared handles — matches the itemized coverage `inspect <cell>` renders; rule §4.4 Projection Contracts), per-resource `ambiguous` count (from `io_outbox` where `status = 'ambiguous'`; `last_error` is v2 — `io_outbox` carries no `error_code` column in v1). When `--session <id>` or `CAPCLI_SESSION` is set, a leading `session: <id>` line. ... |
```

### Hunk 5 — §4.4 inspect row — drop `last_error`, tighten flag rules

```diff
-| **`inspect <target>`** | ... `<cell> --for <permit_id>` re-renders the coverage column against a specific permit. `<cell> --turns [--within <dur>] [--outcome <outcome>] [--limit N]` lists recent journal rows for the cell (`--within` reads `journal.ingest_ts`, never a `View` baseline; `--since` retains its View-baseline meaning). ... `<cell>:<key>`, `inbox|dlq|quarantined|ambiguous|pending_applies`, `resource:<id>`, `view:<id>` remain `View`-backed; `resource:<id>` also renders live `ambiguous` count and `last_error` from `io_outbox` (rate-bucket state lives in `io.wire.ts` memory and is not surfaced in v1). `--session <id>` filters journal rows by `audit_meta_json.session_id`; `inspect session:<id>` returns a session summary (turn count, outcome breakdown, last error, last remedy). Accepts `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`). |
+| **`inspect <target>`** | ... `<cell> --for <permit_id>` re-renders the coverage column against a specific permit (authz: own permit always allowed; other permit requires caller `principal === 'human'`, else `E_SCOPE_DENIED`). `<cell> --turns [--within <dur>] [--outcome <outcome>] [--limit N]` lists recent journal rows for the cell (`--within` grammar `<N>(ms|s|m|h|d)`; default limit 20, cap 200; `--outcome` ∈ `committed \| denied \| cell_fault \| engine_fault \| cancelled \| cancelled_revoked \| dlq \| expired \| ambiguous`). `--turns` on `<corr>` or View-backed targets → `E_BANNED_FLAG` (corr's causal tree already covers); `--turns` on `<permit_id>` → journal filtered by `permit_id` column. `--for` on View-backed targets → `E_BANNED_FLAG`. ... `<cell>:<key>`, `inbox|dlq|quarantined|ambiguous|pending_applies`, `resource:<id>`, `view:<id>` remain `View`-backed; `resource:<id>` also renders live `ambiguous` count from `io_outbox` (`last_error` is v2 — no `error_code` column in v1; rate-bucket state is v2 — in `io.wire.ts` memory). `--session <id>` filters journal rows by `audit_meta_json.session_id`; `inspect session:<id>` returns a session summary (turn count, outcome breakdown, last error, last remedy). `@dyffr` Baseline/View flags (`--since`, `--fields`, `--budget`, `--after`, `--have`, `--repair`, `--format`) apply to View-backed targets; registry-drill targets (`<cell>`, `<turn_id>`, `<corr>`, `<permit_id>`, `session:<id>`, `<cell> --turns`, `<cell> --for`) accept them syntactically but ignore them — no `_sync` framing emitted, no baseline returned. |
```

### Hunk 6 — §4.4 new subsection — Dry-Run, Projection, and Flag Contracts

Insert between verb table and §4.5.

```diff
  | **`up` / `down`** | ... |
  
+### Dry-Run, Projection, and Flag Contracts
+
+**`--dry-run` on `emit`** — runs the handler in a cold pre-bundled subprocess against hydrated pre-state, validates **handler output** (output schemas, declared `transitions`, `executed_rights ⊆ manifest.required_rights`, `expect_effects` when `--fixture`), and returns the `Effect[]` diff. It **skips ingress gates**: permit `rights[]`, `taint`, `expected_epoch` / `view_fence`, queue depth, budget debit. Any ingress gate that *would* fail is reported as `would_deny: [<code>, …]` alongside the effect diff — the agent sees both what the handler *would* do and why the real path would reject it. `--dry-run` is allowed on `quarantined` and `paused` cells (the primary use case is testing a repair). Unknown message on the target cell → `E_NEEDS_INPUT` before spawning. With `--fixture`, `prefetched` comes from the fixture verbatim; without `--fixture`, prefetch executes against live state through the normal path. No budget debit, no journal row, no `state_modified: true`.
+
+**`can_invoke N/M`** — pure projection via `summarizeCoverage(permit, cellRegistryEntry)` in `registry-projection.core.ts`. A message counts as `covered` iff: (a) `require_right` set matches `permit.rights[]` (wildcard `.*` supported), (b) `require_clean: true` requires `permit.taint === 'clean'`, (c) `permit.scope_key === '*'` OR `permit.scope_key === signal.scope_key`. `subscribes` are excluded — topic fan-out is internal, no ingress permit check on subscriber. Same rule drives `status --caps` `can_invoke N/M` and `inspect <cell>` per-handle `[covered]`/`[missing: <right>]`.
+
+**`--for <permit_id>`** — re-renders coverage against a specific permit. Authorization: own permit always allowed; other permit requires caller `principal === 'human'` (steward privilege — cross-permit inspection reveals another principal's affordance set), else `E_SCOPE_DENIED`. `<cell> --for <permit_id>` is the only accepted host — `--for` on View targets, `<cell>:<key>`, `inbox`, `dlq`, etc. → `E_BANNED_FLAG`.
+
+**Flag applicability.** Registry-drill targets (`<cell>`, `<turn_id>`, `<corr>`, `<permit_id>`, `session:<id>`, `<cell> --turns`, `<cell> --for`) ignore `@dyffr` Baseline/View flags (`--since`, `--if-state`, `--fields`, `--budget`, `--after`, `--have`, `--repair`) — accepted syntactically, no `_sync` framing emitted, no baseline returned. View-backed targets (`<cell>:<key>`, `inbox|dlq|quarantined|ambiguous|pending_applies`, `resource:<id>`, `view:<id>`, `query`) keep full `@dyffr` Baseline/View semantics. `--turns` on `<corr>` or View targets → `E_BANNED_FLAG`. `--for` on View targets → `E_BANNED_FLAG`.
+
+**`.doc()` and `.summary()`.** `.doc(text)` is required by the SDK `cell()` builder — throws if absent. `.summary(text)` is optional; when present, `≤ 60` chars enforced by SDK at build time (throws) and double-checked by Stage 7. `status --caps` renders `summary ?? first_sentence(doc)`. `.doc()` is rendered in full by `inspect <cell>`.
+
 ### 4.5 Autonomous Agent Protocol (`SKILL.md` — Generated)
```

### Hunk 7 — §5.1 Stage 1 — `.doc()` required

```diff
-1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Validates normalized paths (...), runs `typescript` compiler API typecheck (...) against candidate bundle `contracts.d.ts` + static AST traversal (...), `--slice` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 10` handler cyclomatic complexity, `≤ 32 KB` compiled worker `.js`/Cell, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), `executed ⊆ declared` (or `--infer-rights` AST extraction in `dev`), emits machine-applicable `fix_hint` patches on failure, and pre-bundles Cells into standalone `.js` via `Bun.build`. (`verify --fast` runs Stage 1 typecheck/AST + Stage 4 SQL lexer only.)
+1. **Typecheck, Bundle, Purity & Anti-Spaghetti:** Validates normalized paths (...), runs `typescript` compiler API typecheck (...) against candidate bundle `contracts.d.ts` + static AST traversal (...), `--slice` edit boundary, closed `s.*` schemas (`additionalProperties: false`), hard ceilings (`≤ 10` message types/Cell, `≤ 10` handler cyclomatic complexity, `≤ 32 KB` compiled worker `.js`/Cell, `≤ 300` LOC/`lib/` file, `≤ 1,500` total `lib/` LOC, `≤ 12` outbound `required_rights`, `max_indexes`, `max_webhook_payload_bytes`), **every `cell()` builder invocation carries `.doc(text)` — absent → `E_VERIFY_AST`; `.summary(text)` when present is `≤ 60` chars**, `executed ⊆ declared` (or `--infer-rights` AST extraction in `dev`), emits machine-applicable `fix_hint` patches on failure, and pre-bundles Cells into standalone `.js` via `Bun.build`. (`verify --fast` runs Stage 1 typecheck/AST + Stage 4 SQL lexer only.)
```

### Hunk 8 — §7 — rate-bucket and `io_outbox.error_code` v2 deferral

```diff
 ### Deferred to `v2`
 
 - `data export --scrubbed` / `import` / GDPR `purge`.
 - `edit_locks` (`v1` = `base_bundle_sha` CAS).
 - Scheduled `Cron` triggers (`max_catchup_fires: 1`, `dead_schedule_disable: true`).
+- `io_outbox.error_code` + `io_outbox.last_error_at` columns and `inspect resource:<id>` live `last_error` rendering.
+- Live rate-bucket state in `io.wire.ts` surfaced through `inspect resource:<id>` (v1 keeps bucket accounting in memory).
```

---

## Part 2/3 — `docs/capcli.project-structure.md`

### Hunk 1 — §5.2 `packages/sdk` — `cell.core.ts`

```diff
-│   ├── cell.core.ts             # Immutable `cell()` builder, effect compactor, ctx.awaitIo/awaitSend/awaitTimeout, views.<k>.fence(), manifest extraction; `.summary(text)` modifier (emits `summary?: string`; build-time validated `≤ 60` chars and non-empty; fallback to first sentence of `.doc()` is a render-time rule in `format.core.ts`, not stored)
+│   ├── cell.core.ts             # Immutable `cell()` builder, effect compactor, ctx.awaitIo/awaitSend/awaitTimeout, views.<k>.fence(), manifest extraction; `.doc(text)` modifier required at build (builder throws if absent); `.summary(text)` optional (emits `summary?: string`; build-time validated `≤ 60` chars and non-empty; fallback to first sentence of `.doc()` is a render-time rule in `format.core.ts`, not stored)
```

### Hunk 2 — §5.3 `packages/engine` — `store.wire.ts` journal indexes

```diff
-│   ├── store.wire.ts            # `bun:sqlite` WAL store, PRAGMA drift check, 50ms BEGIN IMMEDIATE txn wrapper, table repos, partial idx_cell_* reconciler
+│   ├── store.wire.ts            # `bun:sqlite` WAL store, PRAGMA drift check, 50ms BEGIN IMMEDIATE txn wrapper, table repos, partial idx_cell_* reconciler; boot-time `CREATE INDEX IF NOT EXISTS idx_journal_cell_ingest ON journal(cell_type, ingest_ts)` and `idx_journal_scope_cell_ingest ON journal(scope_key, cell_type, ingest_ts)` (idempotent DDL, no schema-version bump)
```

### Hunk 3 — §5.5 `packages/cli` — `surface.types.ts`

```diff
-│   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext, RegistryJson, RegistryCellEntry, RegistryFixtureEntry, JournalRow, CapsEntry (gains `can_invoke: { covered: number; total: number }`, `ambiguous: number`, `last_error: string | null`), InspectCellResult (gains `observed_transitions: ObservedTransition[]`, `coverage: { covered: string[]; missing: { msg: string; missing_right: string }[] }`), InspectTurnResult, DriftEntry, ObservedTransition ({ msg, from_status: string | null, to_status: string, count: number }), InspectCellTurnsResult, InspectResourceResult ({ static: RegistryResourceEntry; ambiguous: number; last_error: string | null }), InspectPermitResult, InspectSessionResult ({ session_id, turns, outcomes: Record<string, number>, last_error: string | null, last_remedy: string | null }), FixtureDryRunResult ({ match: true } | { match: false; drift: { expected: EffectKind[]; got: EffectKind[] } })
+│   ├── surface.types.ts         # ParsedCommand, SyncCacheState, RpcFrame, SurfaceContext, RegistryJson, RegistryCellEntry, RegistryFixtureEntry, JournalRow, CapsEntry (gains `can_invoke: { covered: number; total: number }`, `ambiguous: number`; `last_error` is v2 — no `io_outbox.error_code`), InspectCellResult (gains `observed_transitions: ObservedTransition[]`, `coverage: { covered: string[]; missing: { msg: string; missing_right: string }[] }`), InspectTurnResult, DriftEntry, ObservedTransition ({ msg, from_status: string | null, to_status: string, count: number }), InspectCellTurnsResult, InspectResourceResult ({ static: RegistryResourceEntry; ambiguous: number }; `last_error` is v2), InspectPermitResult, InspectSessionResult ({ session_id, turns, outcomes: Record<string, number>, last_error: string | null, last_remedy: string | null }), FixtureDryRunResult ({ match: true; would_deny?: string[] } | { match: false; drift: { expected: EffectKind[]; got: EffectKind[] }; would_deny?: string[] })
```

### Hunk 4 — §5.5 `packages/cli` — `registry-projection.core.ts`

```diff
-│   ├── registry-projection.core.ts # Pure projections over (registry.json, live counts, journal rows, permit row): `projectCaps` (gains `summarizeCoverage(permitRights, messages)` → `{ covered, total }` per cell; resource line gains `ambiguous`, `last_error`), `projectInspectCell` (gains `projectObservedTransitions(committedJournalRows)` → `ObservedTransition[]`; coverage via `summarizeCoverage`; accepts optional permit override for `--for <permit_id>`), `projectInspectCellTurns(journalRows, { within_ms?, outcome?, limit })`, `projectInspectTurn`, `projectInspectResource(registry, ioOutboxRows)`, `projectInspectPermit(permitRow, journalSummary)`, `projectSessionSummary(journalRows)`, `projectDryRunMatch(fixture, effects)`, `projectDrift`, `deriveRemedy` (journal row + registry → `{ remedy, next_command }`, read-time only, no stored column)
+│   ├── registry-projection.core.ts # Pure projections over (registry.json, live counts, journal rows, permit row): `summarizeCoverage(permit, cellRegistryEntry)` (message `covered` iff require_right ⊆ permit.rights (wildcard `.*`); require_clean → permit.taint === 'clean'; permit.scope_key === '*' OR === signal.scope_key; subscribes excluded) → `{ covered: string[]; missing: { msg, missing_right }[]; total }`, `projectCaps` (per-cell `can_invoke` from `summarizeCoverage`; resource line gains `ambiguous` count only — `last_error` deferred to v2), `projectInspectCell` (gains `projectObservedTransitions(committedJournalRows)` → `ObservedTransition[]`; cells with no `status` field in state schema render `transitions: not applicable`; coverage via `summarizeCoverage`; accepts optional permit override for `--for <permit_id>`), `projectInspectCellTurns(journalRows, { within_ms?, outcome?, limit = 20 }); cap 200`, `projectInspectTurn`, `projectInspectResource(registry, ioOutboxRows)` (returns `{ static, ambiguous }` — no `last_error`), `projectInspectPermit(permitRow, journalSummary)`, `projectSessionSummary(journalRows)`, `projectDryRunMatch(fixture, effects, would_deny)` → `FixtureDryRunResult`, `projectDryRunOutcome(effects, would_deny)` → `{ effects, would_deny, match? }`, `projectDrift`, `deriveRemedy` (journal row + registry → `{ remedy, next_command }`, read-time only, no stored column)
```

### Hunk 5 — §5.5 `packages/cli` — `registry-projection.wire.ts` and `flags.core.ts`

```diff
-│   ├── registry-projection.wire.ts # Fetches registry.json from `bundles` table / `<state>/public/bundles/<sha>/`; direct parameterized SQL on the `{ readonly: true }` pool for live counts (`cells`), `permits` (current permit for `can_invoke`; `--for <permit_id>` override), `io_outbox` (`inspect resource:<id>` — `ambiguous` count, most recent `error_code`), `journal` filtered by `cell_type` + `outcome = 'committed'` (observed transitions read from `journal.state_diff_json`'s `before.status` / `after.status` pair), `journal` by `cell_type` + optional `ingest_ts > now - within` + optional `outcome` (`--turns`), `journal` by `audit_meta_json.session_id` (`inspect --session <id>` and `inspect session:<id>`); discovery projections are not user-authored Views; delegates shape to `registry-projection.core.ts`, text to `format.core.ts`
+│   ├── registry-projection.wire.ts # Fetches registry.json from `bundles` table / `<state>/public/bundles/<sha>/`; direct parameterized SQL on the `{ readonly: true }` pool for live counts (`cells`), `permits` (current permit for `can_invoke`; `--for <permit_id>` override — authz: own permit always, other requires caller `principal === 'human'`, else `E_SCOPE_DENIED`), `io_outbox` (`inspect resource:<id>` — `ambiguous` count only), `journal` filtered by `cell_type` + `outcome = 'committed'` (observed transitions read from `journal.state_diff_json`'s `before.status` / `after.status` pair; uses `idx_journal_cell_ingest`), `journal` by `cell_type` + optional `ingest_ts > now - within` + optional `outcome` (`--turns`, default limit 20, cap 200, uses `idx_journal_cell_ingest`), `journal` by `audit_meta_json.session_id` or `permit_id` (`inspect --session <id>`, `inspect <permit_id> --turns`); discovery projections are not user-authored Views; delegates shape to `registry-projection.core.ts`, text to `format.core.ts`
```

```diff
-│   ├── flags.core.ts            # 12 universal flags, 4 banned flags (`E_BANNED_FLAG`), principal/PTY/CI/harness output routing; `CAPCLI_SESSION` env resolved into `--session <id>` fallback (forwarded to `emit` audit_meta and `inspect --session` / `inspect session:<id>`; Surface never auto-mints)
+│   ├── flags.core.ts            # 12 universal flags, 4 banned flags (`E_BANNED_FLAG`), principal/PTY/CI/harness output routing; `CAPCLI_SESSION` env resolved into `--session <id>` fallback (forwarded to `emit` audit_meta and `inspect --session` / `inspect session:<id>`; Surface never auto-mints); `--within <N>(ms|s|m|h|d)` duration parser; flag applicability validator (`--for`/`--turns` on View targets → `E_BANNED_FLAG`; `--turns` on `<corr>` → `E_BANNED_FLAG`; `@dyffr` Baseline/View flags on registry-drill targets ignored, no `_sync` framing)
```

### Hunk 6 — §5.5 `packages/cli` — `mcp.wire.ts`

```diff
-│   ├── mcp.wire.ts              # `@dyffr/mcp` `serveMcp` adapter (stdio + Streamable HTTP, zero console)
+│   ├── mcp.wire.ts              # `@dyffr/mcp` `serveMcp` adapter (stdio + Streamable HTTP, zero console); registers 8 tools 1:1 with verb surface — `status`, `inspect`, `emit`, `query`, `verify`, `apply`, `permit`, `data` — each accepting the same flag grammar as its CLI verb via `arguments`; `init`/`up`/`down` CLI-only; token cage and `TransportErrorPayload` identical over MCP
```

---

## Part 3/3 — `docs/capcli.demo.md`

### Hunk 1 — §9 Step B — `status --caps` resource line drops `last_error`

```diff
 # resources (2: stripe, slack)
-#   stripe  io 12 ok / 2 err  ambiguous 1  last_error E_IO_AMBIGUOUS
-#   slack   io 3 ok / 1 err
+#   stripe  io 12 ok / 2 err  ambiguous 1
+#   slack   io 3 ok / 1 err
```

### Hunk 2 — §9 Step B — `inspect resource:stripe` drops `last_error`

```diff
 capcli inspect resource:stripe --format json
 # {
 #   "resource_id": "stripe",
 #   "static": { "ops": ["create_intent","capture","refund"],
 #               "openapi_lock_sha": "7b91c4e2…",
 #               "vault_refs": ["vault://stripe_sk","vault://stripe_whsec","vault://stripe_whsec_next"] },
-#   "live": { "ambiguous": 1, "last_error": "E_IO_AMBIGUOUS", "last_error_ts": 1733417820000 }
+#   "live": { "ambiguous": 1 }
 # }
```

### Hunk 3 — §9 Step D — dry-run with `would_deny` example

Insert after the `--dry-run --fixture` success example in Hunk 6 (previous part).

```diff
 capcli emit escrow_order:ord_900 --fixture high_value_parks_at_approval_gate --dry-run
 # pre-state: reserved (fixture)  →  next: awaiting_approval
 # effects: [Mutate, Send topic.escrow_event, Cancel, Send]
 # match: true  (expect_effects)
 # state_modified: false
+capcli emit escrow_order:ord_900.steward_approved \
+  '{"gate_id":"7d3c2b1a","decision":"approve"}' --dry-run
+# pre-state: live (awaiting_approval)
+# effects: [Mutate, Io stripe.capture, Send topic.escrow_event]
+# would_deny: E_CONTRACT_VIOLATION (missing approve:escrow.high_value)
+# state_modified: false
+# (dry-run skips ingress gates; `would_deny` reports what the real path would reject)
```

### Hunk 4 — §9 Step D — MCP parity for new verbs

Replace the single-tool MCP example with the 8-tool surface.

```diff
-# 16. MCP transport (`capcli mcp`) mirrors TransportApp compact frames & _meta
-# Request: {"method":"tools/call","params":{"name":"query","arguments":{"view":"buyer_risk_profile","params":{"account_id":"*"},"_sync":{"since":"k7m2p9x1/m3b8x2v9:c8d4e1~f4ac,cacct_1","fields":["blocked","tier"],"budget":60}}}}
-# Result:  {"isError":false,"content":[{"type":"text","text":"=:9a3f02"}],"_meta":{"exit_code":0,"state_modified":false}}
+# 16. MCP transport (`capcli mcp`) — 8 tools 1:1 with verb surface, identical grammar to CLI
+#
+# tools/call → status { "caps": true, "session": "sess_abc123" }
+# result → content[0].text = "session: sess_abc123\ncells (6)\n  escrow_order v2 ... can_invoke 8/9 ..."
+#          _meta = { "exit_code": 0, "state_modified": false }
+#
+# tools/call → inspect { "target": "escrow_order" }
+# result → content[0].text = "escrow_order v2  Escrow saga: high-value gate\n..."
+#
+# tools/call → emit { "target": "escrow_order:ord_900", "fixture": "high_value_parks_at_approval_gate", "dry_run": true }
+# result → content[0].text = "pre-state: reserved (fixture)  →  next: awaiting_approval\neffects: [Mutate, Send topic.escrow_event, Cancel, Send]\nmatch: true  (expect_effects)\nstate_modified: false"
+#          _meta = { "exit_code": 0, "state_modified": false }
+#
+# tools/call → query { "view": "buyer_risk_profile", "params": {"account_id":"*"},
+#                      "_sync": {"since":"k7m2p9x1/m3b8x2v9:c8d4e1~f4ac,cacct_1","fields":["blocked","tier"],"budget":60} }
+# result → content[0].text = "=:9a3f02"
+#          _meta = { "exit_code": 0, "state_modified": false }
+#
+# `init`, `up`, `down` are CLI-only (not registered as MCP tools).
```

---

**Net across all three parts:** zero new primitives, zero `Signal` field changes, zero `Effect` variant changes, zero `capcli.db` table column changes. Schema additions are indexes only (`idx_journal_cell_ingest`, `idx_journal_scope_cell_ingest`) — idempotent boot DDL, no `PRAGMA user_version` bump. `io_outbox.error_code` deferred to v2 alongside rate-bucket persistence. `.doc()` becomes required by the SDK builder (throws); `.summary() ≤ 60` is SDK-enforced with Stage 7 belt-and-suspenders. MCP surface is now 8 tools explicitly enumerated, matching the verb table 1:1. `--dry-run` semantics are explicit (`would_deny` reporting, no budget debit, quarantined/paused allowed, `--fixture` prefetch verbatim, no-fixture live prefetch). `can_invoke` is one pure function (`summarizeCoverage`) with a stated rule. `--for` cross-permit requires `human`. Flag applicability is now stated per target class. `SKILL.md` was already updated in the prior patch set — no change.
