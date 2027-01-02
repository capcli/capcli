
# `capcli` — Landing Page Copy

---

`Single binary` · `Zero-trust commitment plane`

# Build agents that can't break promises.

You gave it a sandbox, a shell, and a prompt saying *"don't make mistakes."*  
Give it rules it can't talk its way past.

**`Get started`** · **`Read the docs`**

---

## Governance. Not guesswork.

Let agents think anywhere—without handing them API keys, blind retries, or stale writes.

```text
  PROMPT-AND-PRAY                                   ONE COMMITMENT BINARY
  ────────────────────────────────────────────      ────────────────────────────────────────────
  ┌─────────┐   ┌──────────┐   ┌───────────┐        ┌─────────┐
  │  Agent  │──▶│ .env key │──▶│ External  │        │  Agent  │  (Claude Code · OpenCode ·
  │  loop   │   │ + shell  │   │ API / DB  │        │ (any)   │   Restate · Temporal · Terse)
  └────┬────┘   └──────────┘   └───────────┘        └────┬────┘
       │                                                 │ Permit + taint + fence
       ▼                                                 ▼
  ┌─────────┐   ┌──────────┐   ┌───────────┐        ┌──────────────────────────────────────────┐
  │ Ephem.  │   │ Retries  │   │ Unchecked │        │ capcli                                   │
  │ disk    │   │ on drop  │   │ SQL/reads │        │ vault · outbox · views · approvals · log │
  └─────────┘   └──────────┘   └───────────┘        └──────────────────────────────────────────┘
                                                         │
  • Prompt injection becomes privileged write            ▼
  • Timeout after POST silently charges twice       Committed once. Or stopped cleanly.
  • Sandbox crash divorces disk from DB
```

| `≤ 2 s` target | `100 turns/s` target | `0` secrets in DB | `< 160 MiB` |
|---|---|---|---|
| Cold worker spawn + turn budget (architecture target, unmeasured) | Sustained throughput (architecture target, unmeasured) | Vault lives only in `io-server` | Single static binary |


---

## See it click in four clicks.

Every wallet has a `$500` auto-limit, a sealed Stripe key, and one ledger. Try to break it.

```text
  [ interactive preview: wallet_acme · limit $500 · balance $1,200 · status: idle ]

  [ Spend $50 ]         [ Spend $5,000 ]       [ Kill mid-charge ]     [ Inject webhook ]
  ───────────────       ────────────────       ───────────────────     ──────────────────
  exit 0                exit 6                 exit 6                  exit 1
  committed             waiting for human      ambiguous — frozen      taint rejected
  balance: $1,150       balance: $1,200        no blind retry          require_clean block
  key never exposed     gate g_91 parked       timer paused            zero state change
```

> Press `Kill mid-charge` again. Still frozen. It never asks the model *"hey, did that go through?"*—a human runs `reconcile-io` and the journal remembers every byte.

---

## Start in ten lines.

No rewrite, no migration, no `Cell` boilerplate on day one.

```bash
capcli init --profile minimal && capcli up
echo "$STRIPE_KEY" | capcli permit secret set vault://stripe_sk
capcli init resource stripe --openapi ./stripe.json --ops create_refund
capcli permit grant --scope-key acme --turn-budget 50 --rights "io:stripe.create_refund,approve:stripe.refund"
# grant prints the one-time bearer token once; export it as CAPCLI_PERMIT
capcli mcp
```

Hand `capcli mcp` to your agent. On the first real mistake:

```bash
capcli emit io.stripe.create_refund '{"amount":150000}' --dedup-key rf_1
# exit 6  E_APPROVAL_REQUIRED  gate=g_91

capcli emit io.stripe.create_refund '{"amount":150000}' --dedup-key rf_1
# exit 0  deduplicated=true    (retry never becomes a second charge)

capcli permit approve g_91
# IP-pinned call -> echo leak scan -> committed once -> full journal receipt
```

---

## Three small SDKs. Zero sprawl.

One mental model—`Permit`, `taint`, `commit_seq`, `journal`—whether you're locking domain rules, projecting graphs, streaming audits, or mounting files.

> *Tab switcher — one code slot, three views:*

#### Tab 1 · Domain Rules (`@capcli/sdk`)
Pure sync state machines on linear phased builders — each step type exposes exactly the next legal methods — with closed schemas and golden fixtures. Zero IO, zero locks, verified offline before prod.

```ts
import { cell, s } from "@capcli/sdk";

export const { manifest, handle, fixtures } = cell("wallet")
  .doc("One balance per wallet_id")
  .summary("Wallet")
  .partitioned("wallet_id")
  .state(s.object({ wallet_id: s.string(), status: s.enum(["active"]), balance: s.int() }))
  .messages({
    spend: { schema: s.object({ wallet_id: s.string(), amount: s.int() }), require_clean: true, transitions: [["active", "active"]] },
  })
  .handlers({
    spend: ({ state, payload, ctx }) =>
      !state || state.balance < payload.amount
        ? [ctx.fail("insufficient_funds")]
        : [ctx.mutate({ ...state, balance: state.balance - payload.amount })],
  })
  .fixtures((f) => [
    f.turn({ name: "spend_50", golden: true, state: { wallet_id: "w1", status: "active", balance: 100 }, message: "spend", payload: { wallet_id: "w1", amount: 50 }, expect_effects: [{ kind: "Mutate" }] }),
  ])
  .build();
```

#### Tab 2 · Extensions (`@capcli/ext-sdk` + `@capcli/wire`)
Typed view overlays and forward-only sinks running as separate pinned processes over pull-only `log.snapshot` + `log.tail`—with taint eviction and rebuild handling built in.

```ts
import { viewExtension, s } from "@capcli/ext-sdk";

export default viewExtension("graph")
  .doc("Impact graph overlay over committed nodes")
  .mode("state")
  .source({ cells: ["node"] })
  .lifecycle({
    open: () => new Map<string, string[]>(),
    on_batch: ({ handle, entries }) => { /* update index from ChangefeedEntry[] */ },
  })
  .views({
    impact: {
      doc: "Downstream node ids",
      key: "id",
      params: s.object({ id: s.string() }),
      row: s.object({ id: s.string() }),
      query: ({ handle, params }) => ({ items: (handle.get(params.id) ?? []).map((id) => ({ id })) }),
    },
  })
  .build();
```

#### Tab 3 · Live Files (`capcli-ext-fs`)
Mount `capcli.db` and `views/*.sql` over loopback NFSv3 so coding agents use `rg`, `jq`, and `sed -i` directly—zero disk copies, zero split-brain on `kill -9`.

```bash
rg '"awaiting_approval"' ./live/wallet/_all.jsonl
sed -i 's/"standard"/"vip"/' ./live/account/acct_9.json   # ESTALE if concurrent write won
cat ./live/.last_error                                    # structured code, remedy, next_command
```

---

## One kernel. Every extension you need.

Keep the core tiny; plug everything else over pinned, pull-only capability IPC.

| Query Overlays | Forward Sinks | Live Filesystems | Polyglot Peers |
|---|---|---|---|
| Graph impact, search, vector indexes (`viewExtension`, `knowledge-graph` profile) | Audit streams, OTel, webhooks, warehouse sync (`sinkExtension`, `observability` profile) | Loopback NFSv3 projection over live state & views (`capcli-ext-fs`) | Any language speaking `@capcli/wire` IPC, pinned by `bin_sha256` |

---

## Built for what actually breaks in production.

| Use Case | What `capcli` Locks Down |
|---|---|
| **Payments & refunds** | `at_most_once` flush before egress, `E_IO_AMBIGUOUS` freeze, human approval caps |
| **Autonomous ops & deploys** | 9 offline `verify` gates, Semantic Risk Cards, `pending_applies` cutover hold |
| **Webhook & inbox agents** | `taint: untrusted`, `require_clean` transitions, signature & replay verification |
| **Multi-tenant SaaS** | `:scope_key` SQL views proven isolated offline against A/B fixtures |
| **Multi-agent swarms** | Shared `turn_budget`, flat `root → leaf` revoke, `E_THRASH_COOLDOWN` circuit breaker |
| **Custom indexes & sinks** | Built-in `knowledge-graph`, `observability`, and `minimal` profiles ready on `init` |

---

## Run it your way.

**Local / Dev** — One command, `embedded` profile, deterministic fake-clock scenarios with simulated `429`s and post-egress timeouts. Zero cloud needed.

**Self-hosted / Prod** — Single binary with `isolated` OS sandboxing (`bwrap` / `sandbox-exec`), `0600` key checks on POSIX (on Windows the operator owns the NTFS ACLs on `<state>/private/`; capcli sets and verifies no ACL), Ed25519-signed bundles, and optional S3 `WalMirror` failover over pinned HTTPS with SigV4.

**Remote control** — Thin `capcli-remote` client over authenticated RPC for operators and CI—zero local DB state, full token cages.

---

## A small, purpose-built kernel.

One binary owns the ledger, the outbox, the permits, and the journal; under `isolated` the vault/egress and view peers run as confined child processes of that binary. Extensions run outside it over pull-only IPC.

```text
                       ┌────────────── capcli (single binary) ──────────────┐
  CLI / MCP / HTTP ───▶│  surface  (token cage · @dyffr deltas · SKILL.md)  │
  ext-sdk / wire   ◀──▶│  capcli-k (permits · taint · cells · outbox · log) │
  capcli-ext-fs    ◀──▶│  sql-view-server (read-only · :scope_key · views)  │
                       │  io-server (sole vault · IP-pinned egress · leaks) │
                       └─────────────────────────┬──────────────────────────┘
                                                 ▼
                         capcli.db  (SQLite WAL · journal · blobs · snaps)
                                                 │ (optional)
                                                 ▼
                                 S3 WalMirror (If-Match 412 fencing)
```

- **5 primitives:** `Cell`, `Signal`, `Effect`, `Permit`, `View` · **5 effects:** `Mutate`, `Send`, `Cancel`, `Io`, `Fail`.
- **5 exit codes:** `0` ok · `1` denied/invalid · `4` stale/CAS · `5` internal/leak · `6` waiting/approval/ambiguous.
- **9 verify gates:** `ast_purity`, `compile`, `determinism`, `resources`, `view_proof`, `view_isolation`, `snapshot`, `scenarios`, `surface_golden`.
- **Built for agent context:** `SKILL.md ≤ 500` tok · `L1 200` · `L2 150` · `L3 500` · `JSON 16 KB`.
- **One owner per mechanism:** `@capcli/protocol` is the single module resolver and default-views owner; `engine` owns runtime-snapshot, bundle-trust, and staged-load; `__svc io|view` carries zero `governance` and zero `typescript`; registry cells and `bundle.schema` carry no module/visibility stamps (`modules[].exports` alone decides, resolved at read time); the client has one canonical invocation (`transport.args` wire args + `cli_args` cli-only flags + headers); SQL views prove through one proof shape (`{ entry, cell_type_refs }` + protocol `buildViewDefinition`); apply commits directly with no seam or pending pass-through layer.

---

## Drop `capcli` beneath the stack you already use.

Keep your harness. Keep your runtime. Keep your models. Commit through `capcli`.

| Agent Harnesses | Execution Runtimes | External World |
|---|---|---|
| Claude Code · OpenCode · Pi · LangGraph · Vercel AI SDK · Custom loops | Restate Durable Actors · Temporal · Terse · Cloudflare DOs · Modal · E2B | Stripe · GitHub · Slack · Webhooks · OpenAPI · POSIX (`capcli-ext-fs`) |

When an action parks at `exit 6`, your Restate Actor, Temporal Workflow, or coding loop sleeps at zero compute—then wakes cleanly when reality settles.

---

## Observe everything. Override nothing blindly.

```bash
capcli status --caps --attention
capcli inspect corr_rf_1
capcli inspect session:cli_9
capcli data reconcile-io io_91 --resolution fail
```

No `--force`. No `--override-budget`. No `--force-prod`. The parser rejects them (`E_BANNED_FLAG`).

---

## FAQ

<details>
<summary><strong>How is <code>capcli</code> different from Restate, Temporal, or Terse?</strong></summary>

They host and replay execution—keeping agent loops, containers, and workflows alive across crashes. `capcli` owns the commitment layer underneath: monotonic `taint` walls, `require_clean` transitions, `--if-state` / `ESTALE` fencing, explicit `E_IO_AMBIGUOUS` halts, offline AST + SQL tenant-isolation proofs, signed cutovers, and pluggable read/sink/POSIX extensions. Use them to think; use `capcli` to commit.

</details>

<details>
<summary><strong>Is <code>capcli</code> a durable actor runtime?</strong></summary>

Structurally, yes—every `Cell` has unique identity, durable state, a serialized mailbox, message passing, timers, and lock-free SQL views. Practically, it is the strictest subset: pure synchronous reducers returning `Effect[]`, zero inline IO, one shared relational DB, and server-side capability enforcement.

</details>

<details>
<summary><strong>Do I have to write <code>Cell</code>s or extensions on day one?</strong></summary>

No. Start as an API firewall via `mcp` or CLI. Add `Cell`s (`@capcli/sdk`) when you want proven domain rules; add overlays, sinks, or filesystems (`@capcli/ext-sdk`, `@capcli/wire`, `capcli-ext-fs`) when you want custom read models, exports, or POSIX workflows.

</details>

<details>
<summary><strong>What is the difference between <code>views/*.sql</code> and <code>@capcli/ext-sdk</code>?</strong></summary>

`views/*.sql` run inside `sql-view-server` against `capcli.db` and are the only views allowed in `Cell.prefetch[]`. Extensions (`viewExtension` / `sinkExtension`) run out-of-process over pull-only `log.snapshot` + `log.tail` for graph indexes, search, OTel/audit sinks, and external projections.

</details>

<details>
<summary><strong>Does it need Postgres, Redis, or Kafka?</strong></summary>

No. v1 uses one embedded SQLite WAL database (`capcli.db`, schema v4 canonical) storing state, journal, outbox, snapshots, and content-addressed blobs.

</details>

<details>
<summary><strong>Is v1 clustered or single-node?</strong></summary>

Single-node standalone. Configuring `topology_mode: "sharded"` fails loudly. Optional S3 `WalMirror` handles single-active-writer failover with `If-Match` `412` fencing.

</details>

<details>
<summary><strong>What are the honest security limits?</strong></summary>

- `embedded` profile and `cooperative` workers are dev/sim hygiene only—use `isolated` (`bwrap` / `sandbox-exec`) in prod.
- On Windows, `isolated` fails closed (`E_SANDBOX_UNAVAILABLE`) with no silent downgrade.
- AST purity checks are static hygiene; real authority lives solely in server-side `Permit`s.
- Vault leak scanning is accidental-leak DLP over enumerated raw/encoded forms, not an adversarial wall — transformed secrets (Caesar/XOR/gzip) bypass it; containment is the worker sandbox + `taint` + `Permit`.
- JavaScript cannot zeroize immutable strings in RAM—secrets stay out of `capcli.db` and worker `stdin`, encrypted at rest via `vault.key` (POSIX `0600`; operator-owned NTFS ACLs on Windows), with no fake zeroization claim.
- Cold worker per turn bounds throughput by `workers / (spawn + turn)`. Measure on target hardware.

</details>

---

# Something governed running this afternoon.

**`Start with 10 lines`** · **`Explore SDKs & extensions`** · **`Read the docs`**

---

