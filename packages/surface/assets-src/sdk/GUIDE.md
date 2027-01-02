# capcli SDK Guide

Version-locked with the shipped `@capcli/sdk` sources beside this file.
Working example: `examples/minimal.cell.ts` (partitioned + prefetch +
transitions + upcast + golden fixtures), verified in CI.

## Mental model

- A **cell** is a pure sync state machine: `(state, msg, views) -> effects[]`.
- The kernel owns durability, permits, leases, retries, secrets, and IO.
- Handlers never touch FS, network, env, `Date.now`, or `Math.random`.
- Reads go through SQL `views/*.sql`; writes go through `emit` signals.
- `Permit` bounds `scope_key`, `rights`, `taint`, and `turn_budget`.
- Webhook and external-peer input is `untrusted`; `require_clean: true`
  messages reject it.

## Authoring a cell

```ts
import { bind, cell, s } from "@capcli/sdk";

export const { manifest, handle, fixtures } = cell("order")
  .doc("One durable order per order_id")
  .summary("Order")
  .partitioned("order_id")
  .state(s.object({ order_id: s.string(), status: s.enum(["open", "closed"]) }))
  .rights(["view:order_peers"])
  .messages({
    open: {
      schema: s.object({ order_id: s.string() }),
      prefetch: { peers: ["order_peers", { order_id: bind.payload("order_id") }] },
      require_clean: true,
      transitions: [["null", "open"]],
    },
  })
  .handlers({
    open: ({ payload, ctx }) =>
      payload.order_id !== ctx.partition_key
        ? [ctx.fail("partition_key_mismatch")]
        : [ctx.mutate({ order_id: payload.order_id, status: "open" })],
  })
  .fixtures((f) => [
    f.turn({
      name: "open_order", golden: true, state: null, message: "open",
      payload: { order_id: "o1" }, prefetched: { peers: { items: [] } },
      expect_effects: [{ kind: "Mutate" }],
    }),
  ])
  .build();
```

- Export exactly `{ manifest, handle, fixtures }` from `cells/<id>.ts`.
- `.doc()` is mandatory (builder throws if absent); `.summary()` is optional (`≤ 60` chars when present) and feeds `status --caps`, falling back to the first `.doc()` sentence.
- `transitions` lists allowed `[from, to]` status pairs (`"null"` = create).
- State evolution: `.state(schema, (st) => st.upcast(1, v1Schema, fn))`.
  Message evolution: `upcast: (u) => u.from(1, v1Schema, fn)`.
- Golden fixtures lock behavior; retiring one needs approval in prod.

## Schemas (`s.*`)

`s.string() s.int() s.number() s.boolean() s.enum([...]) s.literal(v)`
`s.array(t) s.object({...}) s.ref("cell") s.io_reply(resource, op) s.opaque()`,
modifiers `.optional() .nullable() .index() .pii() .secret() .volatile()`
`.noise() .doc(text) .meta(key, value)`. Objects are closed
(`additional_properties: false`) except bounded `s.opaque()` blobs, which
are banned from SQL projection and `view_fence`; validate opaque payloads
in the handler against a data-defined schema cell. `.meta(k, v)` is static
passthrough into `registry.json` with zero kernel semantics. Cell-level
`.meta(k, v)` tags the manifest (e.g. changefeed `meta_tags` filters).

## Views and prefetch

- SQL views live in `views/<id>.sql`: single SELECT, `-- @cell`, `-- @key`,
  `:scope_key` bind, keyset `LIMIT :limit`. Only SQL `Views` may appear in
  `Cell.prefetch[]`; prefetch rows arrive raw under `views.<slot>.items`.
- External read overlays are declared in `contracts/views/<id>.ts` with
  `externalView(provider, view)` and exposed as `ExternalViews`. They are
  banned from `prefetch[]` and queried as `capcli query <provider>.<view>`.
- Scaffold a workspace with `capcli init --profile <minimal|knowledge-graph|observability>` or `capcli init --template <local-dir>`.
- Installed extension code lives read-only under `<state>/private/extensions/<id>/`; writable state lives under `<state>/private/servers/<id>/`.
- Author extensions with `@capcli/ext-sdk`: `viewExtension(id)` for queryable overlays, `sinkExtension(id)` for forward-only sinks.
- Generated `contracts.d.ts` augments `@capcli/sdk` with six interfaces:
  `CellMessages`, `CellStates`, `TopicMessages`, `IoOperations`, `Views`,
  `ExternalViews`. Never hand-edit it or `SKILL.md`.

## Effects and IO

Handlers return effects only: `ctx.mutate(state)`, `ctx.fail(reason)`,
`ctx.send(target, payload, { deliver_at, reply_to, cancel_key, dedup_key, partition_key })`,
`ctx.io(resource, op, payload, reply_to)`, and `ctx.awaitIo(...)` /
`ctx.awaitSend(...)` in saga handlers with snake_case options
(`reply_to`, `timeout_slot`, `timeout_ms`, `on_timeout`, `timeout_payload`).
Contract fields are `snake_case` everywhere (`ctx.scope_key`, `ctx.corr_id`,
`ctx.partition_key`, fixture `schema_ver` / `expect_effects`); local variables
and method names (`ctx.awaitIo`, `ctx.cancelSelfCorr`) stay `camelCase`. Resources are
declared in `resources/<id>.ts` with `resource()`; the io-server executes
HTTP with vault secrets — cells never see secret values. Mark secret-bearing
reply fields `.secret()` so redaction and leak scans cover them.

## Modules

- A module vendors flat at `modules/<id>/` (same `cells/ views/ resources/
  contracts/views/ lib/ scenarios/` layout) and is declared in
  `system.manifest` `modules[]` with `source: "modules/<id>"`, its canonical
  `sha256`, and `exports`. No module-to-module dependencies.
- Author every module entity with the explicit `<id>__<local>` prefix spelled
  out — cells, views, external-view providers, resources, `topic.<id>__*`,
  `endpoint://<id>__*`, `vault://<id>__*`. Exactly one `__`; there is no AST
  linker or renaming pass.
- `modules[].exports` (`cells`, `views`, `external_views`, `resources`) is the
  sole visibility SSOT: listed = `public`, unlisted = `private`. There is no
  `.visibility()`/`.module()` builder call; `.meta("module", "<id>")` is
  passive CDC `meta_tags` filtering only, with zero auth semantics.
- Inside a module, `ctx.send`/`ctx.io`/`ctx.awaitSend`/`ctx.awaitIo` and
  `s.ref()` targets must be static string literals: dynamic targets fail
  verify with `E_VERIFY_AST`. Root or cross-module
  references to a `private` target fail verify with `E_VERIFY_SCOPE`; runtime
  emits to `private` from outside the module fail `E_CONTRACT_VIOLATION`
  (exit 1), even under wildcard rights.
- Grant public exports by exact right (`emit:<id>__<cell>.<msg>`); namespace
  wildcards like `emit:<id>__*` are rejected. Per-module `lib/` budget:
  300 LOC/file, 1,500 LOC/module. Root `contracts.d.ts` shows public exports
  only; the module-local tier shows the module's full surface.

## Workflow

1. `capcli status --caps` → `capcli inspect <cell>` → `capcli help <verb>`.
2. `capcli init worktree --slice <cell>`; edit `cells/ views/ resources/`.
3. `capcli verify --fast` → `capcli verify` → `capcli apply --intent "<why>"`.
4. Emit with `--dedup-key`, `--if-state <tok>`, `--intent`, `--wait`.
5. Poll reads with `--since <tok>`; on exit 4 refetch and retry fresh.
6. Exit 6 means stop and escalate `op_id`; never guess secrets or approvals.

## Hard bans

- No direct `.capcli/` or SQLite access; no hand-edited generated files.
- No retry loops on `E_PERMISSION_DENIED`; no re-emit on `E_IO_AMBIGUOUS`
  (run `data reconcile-io` first); no external `topic.*`/`io_reply` emits.
- No banned flags (`--force`); follow stdout `> next:` / `! err=` remedies.
- No comments in code or config; only shebangs, functional directives, and SQL `-- @*` view directives survive.
- Filenames: entity-id stems `cells/<id>.ts`, `resources/<id>.ts`,
  `contracts/views/<id>.ts`, `scenarios/<name>.ts`; `lib/*.core.ts`,
  `server/*.wire.ts`, directory-cell `src/*.core.ts` / `fixtures/*.core.ts`,
  `contracts.d.ts`, `views/*.sql`.
