# capcli

Single-node userspace microkernel (`capcli-k` + multi-call default servers + polyglot capability IPC): pure TypeScript `Cell` reducers, explicit capability `Permit`s, transactional execution journal in one SQLite file (`capcli.db`, `bun:sqlite`). Canonical spec: [docs/capcli.architecture.md](docs/capcli.architecture.md). Layout and gate rules: [docs/capcli.project-structure.md](docs/capcli.project-structure.md). Reference system: [docs/capcli.demo.md](docs/capcli.demo.md), `examples/escrow-system/`.

## Packages

Eleven workspace packages, all `1.0.0`, `publishConfig.access: public`, `repository: capcli/capcli`, `files: dist + src` (plus `assets` for governance and surface). Internal `@capcli/*` dependencies are exact-pinned `1.0.0`; Bun links the workspace copies in the monorepo and packed manifests resolve from the registry. The only published script is `prepack`, which rebuilds the package inside the monorepo and is a no-op in an installed tree. No `LICENSE` file exists and no package carries a `license` field; licensing is an owner decision.

| Package | Runtime | Role |
|---|---|---|
| `@capcli/protocol` | Node `>=18`, Bun `>=1.4.4` | Zero-dependency wire/IPC/schema/cell/resource/scenario/system contracts, diagnostic and exit-code SSOT |
| `@capcli/runtime` | Bun `>=1.4.4` | Single-owner IO: filesystem, crypto, HTTP server, TLS, timers, env, sandbox, sockets/pipes |
| `@capcli/sdk` | Node `>=18`, Bun `>=1.4.4` | `cell()`/`resource()`/`scenario()`/`externalView()` builders, `s.*` schema DSL (incl. `s.opaque()`), Eden contracts interfaces, cold-worker runner |
| `@capcli/wire` | Node `>=18`, Bun `>=1.4.4` | Pure transport-injected IPC client/server, cursor/quarantine codecs |
| `@capcli/engine` | Bun `>=1.4.4` | `capcli-k` kernel: `capcli.db` (schema v3), dispatcher, permits, log.snapshot/tail, IPC bus, single server supervisor, `WalMirror` |
| `@capcli/io-server` | Bun `>=1.4.4` | Sole `vault.key` owner, HTTP/SSRF egress, webhooks, `/metrics`, outbox claim/complete |
| `@capcli/sql-view-server` | Bun `>=1.4.4` | Read-only SQLite SQL view pool, sole `Cell.prefetch[]` backend |
| `@capcli/governance` | Bun `>=1.4.4` | Governance lazy-loaded in the daemon on bundle/init verbs, daemon boot governance-free (no gov-server peer): `verify` stages, SQL proof, bundle signing, `apply` matrix, `pending_applies`, `bundle.swap` |
| `@capcli/surface` | Bun `>=1.4.4` | Daemon surface: daemon boot, RPC server, `TransportApp`, default views, `@dyffr` sync cache, `SKILL.md` |
| `@capcli/client` | Bun `>=1.4.4` | Remote client shell: transport CLI, MCP, RPC client, formatters |
| `@capcli/cli` | Bun `>=1.4.4` | Multi-call `capcli` (`__svc io|view|surface`) + `capcli-remote` bins |

Node support is exactly `@capcli/protocol`, `@capcli/sdk`, and `@capcli/wire` (pure, `types: []`, zero `node:*`/`bun:*` imports). Every other package is Bun-only.

Exports per package: `bun` condition → `src/index.ts`; `default` → bundled ESM `dist/index.js`; `types` → `dist/index.d.ts` with NodeNext (`.js`) relative specifiers. `@capcli/sdk` adds a `worker` condition → `dist/worker.wire.js` (slim worker entry). Bins are not library exports; importing a bin file is inert and execution requires the file to be the main module.

Surface materializes `protocol`/`sdk` sources (plus `sdk/GUIDE.md` and `sdk/examples/minimal.cell.ts`) from its shipped `assets/` into the workspace. The assets carry a sha256 `manifest.json`; the manifest hash is embedded in surface code at build time and verified before materialization and at `verify`, with `E_SCHEMA_DRIFT` on any mismatch. Governance ships `assets/ts-lib/` (`lib.*.d.ts` from the exact-pinned `typescript@5.9.3`, with a sha256 `manifest.json` whose hash is likewise embedded in governance code and verified at `verify`). Accidental corruption of assets, manifest, or both fails typed. A local attacker with write access to both the assets and the code carrying the embedded hash is out of scope. `@capcli/surface` declares `@capcli/sdk` because verify staging and surface materialization resolve those installed packages at runtime; the declarations are load-bearing, not import-graph edges.

`@dyffr/*` dependencies are exact-pinned `1.0.0` from the external `@dyffr` scope. Augmentable app contracts live in `@capcli/sdk`; `@dyffr/contracts` is the external transport/codec contract.

`bun run verify:pack` builds, packs every package, checks tarball exports/bin targets, declared bare imports, absence of `workspace:` ranges and `devDependencies`, published scripts, and tarball file modes (`644` files, `755` dirs and bins), and checks `npm pack` manifests carry no `workspace:` ranges. It then smoke-installs the tarballs outside the monorepo: Bun imports all packages, Node imports `@capcli/protocol` + `@capcli/sdk` + `@capcli/wire`, `capcli --version`/`--help` run, installed `init --seed` + `verify` pass, tampered surface assets and co-tampered ts-lib file+manifest fail `E_SCHEMA_DRIFT`, `--version`/`--help` work with `typescript` removed while `verify` fails typed `E_IO_UPSTREAM` naming the missing dependency, a client-only install proves `@capcli/client` pulls in no engine/governance/surface/cli/typescript and no `@dyffr/cli`/`@dyffr/mcp`, and `capcli-remote --help` lists remote verbs only.

## Publishing

`bun run pack:packages` builds every package and writes mode-normalized tarballs to `dist/tarballs/` (staging copies are chmodded `644`/`755` before packing, so tarball modes do not depend on the packer's umask). Publish the tarballs, in dependency order (`protocol`, `runtime`, `sdk`, `wire`, `engine`, `io-server`, `sql-view-server`, `governance`, `surface`, `client`, `cli`): `bun publish dist/tarballs/capcli-<pkg>-1.0.0.tgz`. The tarballs are also safe under `npm publish <tarball>` and `npm pack`: packed manifests carry exact `1.0.0` internal dependencies, no `workspace:` ranges, and no dead scripts. `bun run verify:pack` is the pre-publish gate.

`bun run compile` emits `dist/capcli` (`dist/capcli.exe` on Windows) plus `dist/assets/` (surface sdk/protocol sources, governance `ts-lib`, staged package trees for verify). The compiled binary and its `assets/` directory ship together.

## Binaries

- `capcli` (multi-call): local lifecycle (`init`, `up`, `down`) plus every remote verb; hidden `__svc io|view` server entrypoints plus the typed-error `__svc surface` stub (`capcli up` is the surface; not in public help). Governance lazy-loads in the daemon on bundle/init verbs and daemon boot is governance-free; there is no gov-server peer process.

## Isolation profile

`profile` in `<state>/private/instance.json` is `embedded` (default in `dev`/`sim`) or `isolated` (default in `prod`, so a fresh prod scaffold with `servers: []` still spawns both default peers). Under `embedded`, io, webhook, metrics, vault, and internal view SQL run in the daemon process. Under `isolated`, `capcli up` spawns sandboxed `io` and `sql_view` peer processes (merged with configured `servers[]`, configured entries win) and both are healthy before RPC binds: the io child owns egress, vault operations, webhook ingress, and `/metrics`; the `sql_view` child owns internal view SQL through `query.route`. The daemon runs none of that code in-process, one-shot verbs route to the daemon peers or fail typed naming `capcli up`, and offline `permit secret-set` spawns an ephemeral io-only supervisor. Vault and webhook env reach only the io child. Webhook TLS under `isolated` fails typed at boot (TLS key material never travels through peer env; terminate TLS in front of the webhook addr). On Windows, `isolated` fails typed `E_SANDBOX_UNAVAILABLE` before RPC binds, with no silent embedded fallback. Governance `verify`/scenario stages execute candidate SQL and simulated io in-process against a snapshot DB with a staging vault key and no real secrets; that snapshot execution is the explicit exemption from peer routing. Remote OpenAPI fetch fails typed under `isolated`; use a local spec file or fetch during embedded/bootstrap `init`.
- `capcli-remote`: remote-only entrypoint in `@capcli/cli` over the `@capcli/client` shell (`@capcli/protocol` + `@capcli/runtime` + `@dyffr/contracts`). Remote verbs require an endpoint: `--rpc-addr <endpoint>`, `CAPCLI_ENDPOINT`, or a `.capcli-root` endpoint/profile (`--env <name>` selects `profiles.<name>`). `init` and `up` are rejected; use `capcli`.

Output format is `--format compact|json|human` on all 12 verbs, including `mcp` (where `--format`/`--quiet`/`--no-color` do not alter the MCP protocol stream). There is no `--json` flag. MCP tool `format`/`_sync.format` is honored, and MCP `help: true` pages with `_sync.after`/`_sync.budget`. RPC endpoints are `host:port[/path]`, `http://host:port[/path]`, `https://host:port[/path]`, `unix://<socket-path>`, or `<dir>/<name>.sock`; `ssh://` is unsupported.

## Worker sandbox

Cold worker process per turn; no warm pool. Worker bundle ceiling: `MAX_WORKER_BUNDLE_BYTES = 65536`.

`worker.sandbox: required | cooperative` in instance config; `CAPCLI_WORKER_SANDBOX` is tighten-only (`required` forces required; `cooperative` never loosens a required config). Default: `required` in `prod`, `cooperative` in `dev`/`sim`.

- `required`: Linux `bwrap` / macOS `sandbox-exec`, deny-default profile, canary probe proving filesystem and network denial before spawn. Probe failure or missing isolation tooling refuses the turn with `E_SANDBOX_UNAVAILABLE`. No silent fallback to cooperative.
- `cooperative`: same-uid child process, scrubbed environment, temp cwd (POSIX `0700`), `--smol --no-install`. AST purity checks are hygiene only. Cooperative mode is not isolation.

Descriptor/scenario staged-code execution refuses under `prod`/`required` (`E_SANDBOX_UNAVAILABLE`) until a staged-tree sandbox exists.

## Egress

Engine `Io` and S3 share one pinned transport: DNS resolves and validates once per hop, the connection pins the validated IP (TLS SNI/cert name stays the hostname), proxy environment variables are ignored, `https` → `http` redirect downgrade is refused, and cross-origin redirects carrying a body or auth headers are refused. Endpoints are `https` or loopback; plain `http` to a non-loopback endpoint requires explicit per-endpoint `allowHttp: true`. S3 endpoints follow the same https-or-loopback rule.

## Vault

Backends: `aes256gcm` (AES-256-GCM at rest; the seed config from `capcli init`, which also generates `<state>/private/keys/vault.key`) and `plaintext` (secret files stored as plaintext; the legacy `env_or_host_store` alias rejects typed). Plaintext storage happens only under an explicitly configured `plaintext` backend. `vault.backend` in `<state>/private/instance.json` is validated on `permit secret-set`, `permit secret-reload`, daemon boot, and `apply`, and synced into the stored instance config; an unknown backend is a typed `E_CONTRACT_VIOLATION`, never a plaintext fallback. `CAPCLI_VAULT_BACKEND`, when set, must match the configured backend.

Key material: `CAPCLI_VAULT_KEY` (base64-encoded 32 bytes) or `<state>/private/keys/vault.key` (base64-encoded 32 bytes, 44 base64 chars with optional trailing newline, POSIX mode `0600` or stricter, owner-checked; hex and raw bytes are rejected). Under `aes256gcm`, a missing or empty key is a hard `E_MISSING_SECRET` (exit 6) on secret-set, secret-reload, resolve, and daemon boot; an empty `CAPCLI_VAULT_KEY`, `CAPCLI_VAULT_KEY_PREVIOUS`, or `CAPCLI_VAULT_BACKEND` is an error, never treated as unset. No external KMS integration exists.

Rotation: set `CAPCLI_VAULT_KEY` to the new key and `CAPCLI_VAULT_KEY_PREVIOUS` to the old key, then run `capcli permit secret-reload` (daemon boot does the same for registry refs). Secrets still encrypted under the previous key are re-encrypted under the current key during that reload; rotation is complete when reload succeeds, after which `CAPCLI_VAULT_KEY_PREVIOUS` is removed and the new key alone resolves every secret.

Plaintext secret files under `aes256gcm` reject typed; there is no legacy plaintext migration path.

Env secrets: `CAPCLI_SECRET_V2_<hex of vault path>` takes precedence over the vault file. Under `aes256gcm` an env secret still requires a valid vault key to be present. Env-sourced secrets are audited: a `vault_secret_source` log record with `source: "env"` is emitted once per ref per process, and `permit secret-reload` reports `env_sourced_refs` plus a per-ref `sources` map. An empty env secret value is `E_MISSING_SECRET`.

`vault.check` is served solely by io-server, the sole `vault.key` owner; `apply` resolves every bundle `vault_refs` entry through the daemon supervisor (or the kernel bus when no supervisor is injected) before cutover, and a missing secret fails the apply.

Leak scan covers raw, reversed, separator-split, and encoded secret forms (hex, base64/base64url including offset and whitespace-wrapped forms, URL/form encoding, HTML entities, unicode escapes, UTF-16LE forms) at journal insert, worker stdout/stderr, cell output, and upstream `Io` response ingress. Permit revocation fires on high-confidence matches only; short raw echoes are low-confidence and fail without revoking.

## Bundles

Bundles carry an Ed25519-signed manifest (`bundle.sig.json`, version 2) over cells, views, contracts, registry, and `vault_refs`, with per-file sha256/size. `bundle.sig.json`, its manifest, and each manifest file entry are closed schemas: unknown fields are rejected with `E_CONTRACT_VIOLATION`. Unsigned bundles are rejected by default; `CAPCLI_ALLOW_UNSIGNED_BUNDLE=1` accepts them outside `prod` with an audit record and re-signs on apply, and is refused in `prod`. Any other value, and an empty `CAPCLI_BUNDLE_PUBKEY` or `CAPCLI_BUNDLE_SIGNING_KEY`, is a typed error, never treated as unset.

Trust anchor: `CAPCLI_BUNDLE_PUBKEY` pin (Ed25519 public key, base64 SPKI DER or PEM), else the daemon-side key at `CAPCLI_BUNDLE_SIGNING_KEY` or `<state>/private/keys/bundle-signing.key` (Ed25519 private key, PKCS8 PEM, POSIX mode `0600` or stricter, owner-checked on both sign and verify paths). A missing explicitly-configured signing key, a malformed key, an unpinned signer, and an invalid signature are `E_CONTRACT_VIOLATION` with a remedy naming the key source; signed-file content mismatch against the manifest is `E_SCHEMA_DRIFT`. No PKI or key-custody service exists; key custody is the operator's.

Archive format v2 enforces entry/total/decompressed caps. Legacy v1 archives remain readable at the archive layer; an unsigned bundle inside one is still rejected at the signing layer.

## Views and SQL

`status --caps` carries per-server projections in `CapsResult.servers`: configured servers only, with status, lag, quarantine count, and degraded flag; governance and surface have no server rows. `log.snapshot` in `state` mode reads current cell rows directly; `history` mode reads journal entries.

View SQL is parsed and proven at `verify`; the registry stores canonical SQL emitted from the proven AST, and `apply` re-proves views before cutover. `pending_applies` is root-only (`scope_key = '*'`) under every view id, including user views and CTE/subquery paths. Whole-JSON column projection is denied; JSON access goes through proven `json_extract` paths.

## RPC

Loopback and unix-socket RPC are plaintext by default. Every RPC frame must present its own permit token; a permit in the daemon process environment is never ambient auth for unauthenticated frames. Non-loopback RPC binds require TLS (`--rpc-tls-cert` + `--rpc-tls-key`; `--rpc-tls-ca` adds mTLS client-cert verification) or the explicit `--rpc-allow-plaintext-nonloopback` opt-in, and in both cases an `Authorization: Bearer <permit-token>` header equal to the frame permit token. The shipped client sends that header from `--permit`/`CAPCLI_PERMIT`; for a self-signed daemon certificate it reads the CA from `CAPCLI_RPC_CA` (PEM file), with `CAPCLI_RPC_CERT`/`CAPCLI_RPC_KEY` as the mTLS client identity. Requests with an `Origin` header are rejected; `Host` is validated against the bind, a malformed, absent, or duplicate `Host` is a typed `403`, and absolute-URI request targets are rejected with a typed `403` on RPC, MCP, and webhook/metrics binds.

MCP streamable HTTP (`capcli mcp --mcp-addr`) follows the same bind policy: loopback is plaintext with `Host`/`Origin` validation; non-loopback requires TLS (`CAPCLI_MCP_TLS_CERT` + `CAPCLI_MCP_TLS_KEY`, optional `CAPCLI_MCP_TLS_CA` for mTLS) or the explicit `CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK=1` opt-in, and always `Authorization: Bearer <permit-token>` equal to the configured permit (`--permit`/`CAPCLI_PERMIT`).

The webhook bind is loopback, TLS, or explicit `--rpc-allow-plaintext-nonloopback`; webhook ingress is authenticated by resource signature, with `Host` validated against the bind and `Origin` rejected. `CAPCLI_METRICS_TOKEN` authenticates `/metrics` only — when set, `/metrics` requires `Authorization: Bearer <token>` on any bind; the token does not authorize a non-loopback webhook bind.

## Database, mirror, sync cache

Schema version 3 (`PRAGMA user_version`), Day-1 canonical: boot accepts exactly schema v3 (or a fresh empty database) and asserts a schema fingerprint. Any other `user_version` — older, newer, or foreign tables with `user_version 0` — refuses with `E_SCHEMA_DRIFT`; there are no schema migrations and no pre-migration backups. Opening a database never stamps a version onto an unrecognized schema.

`WalMirror` (`s3://`) ships WAL only up to committed-frame boundaries, records per-chunk sha256 in `head.json`, and writes with fenced conditional PUTs (`If-Match`/`If-None-Match`); a `412` fences the displaced holder. Claim verifies chunk hashes, WAL salt/checksum chain, database integrity, and instance identity before the epoch CAS. WAL salt mismatch on ship triggers a checkpoint resync.

A corrupt surface sync cache is quarantined (renamed aside with `-wal`/`-shm`), rebuilt, and reported as a typed outcome plus a log record. `allowRebuild: false` refuses the rebuild and fails closed.

## Windows

Windows is a supported development and runtime platform: CI runs build, test, lint, `verify:pack`, and compile on `windows-latest` alongside Ubuntu and macOS. All root scripts run through Bun and work from `cmd` and PowerShell; no POSIX shell is required. `.gitattributes` pins LF line endings, so no `core.autocrlf` setting is needed. Developer Mode is not required: install, build, test, and compile need no symlink privilege.

Run `bun run build` before `bun run test` on a fresh clone: tests consume built surface/governance assets, and the test preflight fails with that instruction when the asset manifests are absent. It never builds silently.

Windows has no POSIX file modes. Every `0600`/`0700` in this README and the architecture spec is a POSIX-only claim; on Windows the equivalent restriction on key and state files is an owner-only ACL, and no mode is asserted or checked as `0600`. Tarball modes are still normalized at pack time; `verify:pack` checks exact modes on POSIX and entry types on Windows, where the packer has no POSIX modes to normalize from.

`unix://` RPC endpoints use Windows AF_UNIX sockets (Windows 10 version 1803 and later); keep socket paths short, as AF_UNIX path-length limits apply. Peer-credential authentication (`SO_PEERCRED`) is Linux-only: on Windows, local RPC authentication is the permit token or mTLS, never peer identity. Worker sandbox `required` mode has no Windows isolation backend (Linux `bwrap`, macOS `sandbox-exec`) and refuses with `E_SANDBOX_UNAVAILABLE`; `cooperative` mode is hygiene only, on Windows as elsewhere.

`bun run compile` emits `dist/capcli.exe` plus `dist/assets/`; they ship together.

On Windows, `biome.exe` imports `VCRUNTIME140.dll` from the Microsoft Visual C++ 2015-2022 x64 redistributable. Without it, Windows kills Biome before it prints anything and `bun run lint:biome` exits 53 with no output; that is a missing toolchain runtime, not a lint finding. Check `Test-Path C:\Windows\System32\VCRUNTIME140.dll`; if absent, install it with `winget install Microsoft.VCRedist.2015+.x64` or from https://aka.ms/vs/17/release/vc_redist.x64.exe. If the DLL is present and Biome still dies silently, run `bun install --force` and check antivirus quarantine history for `biome.exe`. The lint wrapper prints this diagnosis itself when Biome dies silently.

## CI and open items

CI runs on `main` and `dev`: gate on Ubuntu (lint, typecheck, audit), cross-OS tests (Ubuntu, macOS, Windows; the Windows test job also runs lint), and cross-OS build with `verify:pack`, compile, reproducibility hash, and binary smoke checks. Gate law: comments are banned everywhere in code and config (gate hard-fails; only shebangs and functional directives survive); a repo-wide file-suffix whitelist is gate-enforced (package `src/` `index.ts` + `*.types/core/adapter/wire.ts`, tests `*.test.ts`, `scripts/` `*.wire.ts`/`*.core.ts`/`*.types.ts`, examples entity-id stems `cells/<id>.ts`/`resources/<id>.ts`/`contracts/views/<id>.ts`/`scenarios/<name>.ts` plus `lib/*.core.ts`, `server/*.wire.ts`, `contracts.d.ts`, `views/*.sql`, `e2e.sh`, assets-src example `*.cell.ts`); SQLite table owners are `*.wire.ts` under the named table-owner rule (local `*.types.ts`/`*.core.ts` only, `@capcli/runtime` only `{ SqliteSession }`, explicit `nowMs`, zero presentation).

Coverage: the `0.90` threshold in `bunfig.toml` is enforced on aggregate functions and lines by `scripts/test.wire.ts`; the per-file table prints in full and the summary line reports how many files sit under the threshold per-file. Test failures and aggregate coverage under `0.90` exit nonzero.
