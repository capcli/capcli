# capcli

Single-node durable state-transition engine: pure TypeScript `Cell` reducers, explicit capability `Permit`s, transactional execution journal in one SQLite file (`capcli.db`, `bun:sqlite`). Canonical spec: [docs/capcli.architecture.md](docs/capcli.architecture.md). Layout and gate rules: [docs/capcli.project-structure.md](docs/capcli.project-structure.md). Reference system: [docs/capcli.demo.md](docs/capcli.demo.md), `examples/escrow-system/`.

## Packages

Eight workspace packages, all `1.0.0`, `publishConfig.access: public`, `repository: capcli/capcli`, `files: dist + src` (plus `assets` for governance and surface), `prepack` = clean + build. No `LICENSE` file exists and no package carries a `license` field; licensing is an owner decision.

| Package | Runtime | Role |
|---|---|---|
| `@capcli/protocol` | Node `>=18`, Bun `>=1.2.15` | Zero-dependency wire/schema/cell/resource/scenario/system contracts, diagnostic and exit-code SSOT |
| `@capcli/contracts` | Node `>=18`, Bun `>=1.2.15` | User-augmentable Eden map interfaces (`CellMessages`, `CellStates`, `TopicMessages`, `IoOperations`, `Views`) |
| `@capcli/sdk` | Bun `>=1.2.15` | `cell()`/`resource()`/`scenario()` builders, `s.*` schema DSL, cold-worker runner |
| `@capcli/client` | Bun `>=1.2.15` | Thin remote client; `capcli-remote` bin |
| `@capcli/engine` | Bun `>=1.2.15` | `capcli.db`, dispatcher, worker sandbox, `Io` egress, vault, `WalMirror` |
| `@capcli/governance` | Bun `>=1.2.15` | `verify` stages, SQL proof, bundle signing, `apply` matrix, `pending_applies` |
| `@capcli/surface` | Bun `>=1.2.15` | Daemon, RPC server, `TransportApp`, default views, `@dyffr` sync cache |
| `@capcli/cli` | Bun `>=1.2.15` | Fat client (local + remote); `capcli` bin |

Node support is exactly `@capcli/protocol` and `@capcli/contracts`. Every other package is Bun-only.

Exports per package: `bun` condition → `src/index.ts`; `default` → bundled ESM `dist/index.js`; `types` → `dist/index.d.ts` with NodeNext (`.js`) relative specifiers. `@capcli/sdk` adds a `worker` condition → `dist/worker.wire.js` (slim worker entry). `@capcli/cli` and `@capcli/client` add `./bin`.

Surface materializes `protocol`/`sdk`/`contracts` sources from its shipped `assets/` into the workspace. Governance ships `assets/ts-lib/` (`lib.*.d.ts` from the exact-pinned `typescript@5.9.3`, with a sha256 `manifest.json`).

`@dyffr/*` dependencies are exact-pinned `1.0.0` from the external `@dyffr` scope. `@capcli/contracts` (augmentable app contracts) and `@dyffr/contracts` (transport/codec contracts) are distinct packages. Scope unification requires an upstream republish.

`bun run verify:pack` packs every package, checks tarball exports/bin targets, declared bare imports, and absence of `workspace:` ranges, then smoke-installs the tarballs outside the monorepo: Bun imports all packages, Node imports `@capcli/protocol` + `@capcli/contracts`, `capcli --version`/`--help` run, and a client-only install proves `capcli-remote` pulls in no engine/governance/surface/typescript.

`bun run compile` emits `dist/capcli` plus `dist/assets/` (surface sdk/protocol/contracts sources, governance `ts-lib`, staged package trees for verify). The compiled binary and its `assets/` directory ship together.

## Binaries

- `capcli` (fat): local lifecycle (`init`, `up`, `down`) plus every remote verb.
- `capcli-remote` (thin): dependencies are `@capcli/protocol` + `@dyffr/{cli,contracts,mcp}` only — no engine, governance, surface, sdk, typescript, or `bun:sqlite` in its install graph. Remote verbs require an endpoint: `--rpc-addr <endpoint>`, `CAPCLI_ENDPOINT`, or a `.capcli-root` endpoint/profile (`--env <name>` selects `profiles.<name>`). `init` and `up` are rejected; use `capcli`.

Output format is `--format compact|json|human`. There is no `--json` flag.

## Worker sandbox

Cold worker process per turn; no warm pool. Worker bundle ceiling: `MAX_WORKER_BUNDLE_BYTES = 65536`.

`worker.sandbox: required | cooperative` in instance config; `CAPCLI_WORKER_SANDBOX` is tighten-only (`required` forces required; `cooperative` never loosens a required config). Default: `required` in `prod`, `cooperative` in `dev`/`sim`.

- `required`: Linux `bwrap` / macOS `sandbox-exec`, deny-default profile, canary probe proving filesystem and network denial before spawn. Probe failure or missing isolation tooling refuses the turn with `E_SANDBOX_UNAVAILABLE`. No silent fallback to cooperative.
- `cooperative`: same-uid child process, scrubbed environment, temp cwd (`0700`), `--smol --no-install`. AST purity checks are hygiene only. Cooperative mode is not isolation.

Descriptor/scenario staged-code execution refuses under `prod`/`required` (`E_SANDBOX_UNAVAILABLE`) until a staged-tree sandbox exists.

## Egress

Engine `Io` and S3 share one pinned transport: DNS resolves and validates once per hop, the connection pins the validated IP (TLS SNI/cert name stays the hostname), proxy environment variables are ignored, `https` → `http` redirect downgrade is refused, and cross-origin redirects carrying a body or auth headers are refused. Endpoints are `https` or loopback; plain `http` to a non-loopback endpoint requires explicit per-endpoint `allowHttp: true`. S3 endpoints follow the same https-or-loopback rule.

## Vault

Backends: `env_or_host_store` and `aes256gcm` (AES-256-GCM at rest). Key material: `CAPCLI_VAULT_KEY` (base64, 32 bytes) or `<state>/private/keys/vault.key` (`0600`, owner-checked). `CAPCLI_VAULT_KEY_PREVIOUS` enables previous-key rotation reads. Plaintext vault files migrate to encrypted form on first read under `aes256gcm`. An encrypted secret without its key is a hard error (`E_MISSING_SECRET`). No external KMS integration exists.

Leak scan covers raw and encoded secret forms (hex, base64/base64url including offset forms, URL/form encoding, HTML entities, UTF-16LE forms). Permit revocation fires on high-confidence matches only.

## Bundles

Bundles carry an Ed25519-signed manifest (`bundle.sig.json`, version 2) over cells, views, contracts, registry, and `vault_refs`, with per-file sha256/size. Unsigned bundles are rejected by default; `CAPCLI_ALLOW_UNSIGNED_BUNDLE=1` accepts them with an audit record and re-signs on apply. Trust anchor: `CAPCLI_BUNDLE_PUBKEY` pin, else the key at `CAPCLI_BUNDLE_SIGNING_KEY` or `<state>/private/keys/bundle-signing.key`. No PKI or key-custody service exists; key custody is the operator's.

Archive format v2 enforces entry/total/decompressed caps. Legacy v1 archives remain readable at the archive layer; an unsigned bundle inside one is still rejected at the signing layer.

## Views and SQL

View SQL is parsed and proven at `verify`; the registry stores canonical SQL emitted from the proven AST, and `apply` re-proves views before cutover. `pending_applies` is root-only (`scope_key = '*'`) under every view id, including user views and CTE/subquery paths. Whole-JSON column projection is denied; JSON access goes through proven `json_extract` paths.

## RPC

Loopback and unix-socket RPC are plaintext by default. Non-loopback binds require TLS (`--rpc-tls-cert` + `--rpc-tls-key`; `--rpc-tls-ca` adds mTLS client-cert verification) plus a bearer token, or the explicit `--rpc-allow-plaintext-nonloopback` opt-in. Requests with an `Origin` header are rejected; `Host` is validated against the bind. Webhook and `/metrics` binds follow the same rule: loopback, or bearer-authenticated (`CAPCLI_METRICS_TOKEN` for `/metrics`).

## Database, mirror, sync cache

Schema version 2 (`PRAGMA user_version`). Migrations run as ordered steps with a pre-migration backup (`VACUUM INTO`), and boot asserts a schema fingerprint. Foreign databases (tables with `user_version 0`), future schemas, and downgrades refuse with `E_SCHEMA_DRIFT`. Opening a database never stamps a version onto an unrecognized schema.

`WalMirror` (`s3://`) ships WAL only up to committed-frame boundaries, records per-chunk sha256 in `head.json`, and writes with fenced conditional PUTs (`If-Match`/`If-None-Match`); a `412` fences the displaced holder. Claim verifies chunk hashes, WAL salt/checksum chain, database integrity, and instance identity before the epoch CAS. WAL salt mismatch on ship triggers a checkpoint resync.

A corrupt surface sync cache is quarantined (renamed aside with `-wal`/`-shm`), rebuilt, and reported as a typed outcome plus a log record. `allowRebuild: false` refuses the rebuild and fails closed.

## CI and open items

CI runs on `main` and `dev`: gate (lint, typecheck, audit), cross-OS tests (Ubuntu, macOS), and build with `verify:pack`, compile, reproducibility hash, and binary smoke checks.

Open: the `0.90` coverage threshold in `bunfig.toml` is red. It stays at `0.90`; closing it needs in-process integration tests for surface/engine. No green claim covers coverage.
