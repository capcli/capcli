import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import type { SourceEntry } from "./ast-shared.core.js";
import { checkDedup6Locks } from "./dedup6-locks.core.js";
import { checkDocsAndGateLocks } from "./docs-check.wire.js";
import { renderPackageGraph } from "./package-graph.wire.js";
import { type GateIssue, countLines } from "./types.core.js";

setDefaultTimeout(60000);

const PROTOCOL_STUB = `
export type DiagnosticCode = "E_A" | "E_B";
declare function diagnosticCodes(): readonly DiagnosticCode[];
export const DIAGNOSTIC_CODES: readonly DiagnosticCode[] = diagnosticCodes();
export const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [string, number]>> = Object.freeze({
  E_A: ["a", 1],
  E_B: ["b", 1],
} satisfies Record<DiagnosticCode, readonly [string, number]>);
export declare function decodeIpcFrames(bytes: Uint8Array): unknown;
export declare function encodeIpcFrame(value: unknown): Uint8Array;
export declare function decodeIpcRequestFrame(value: unknown): unknown;
export declare function sha256HexPure(data: string): string;
export declare function encodeBase64Pure(bytes: Uint8Array): string;
export declare function hmacSha256HexPure(key: string, message: string): string;
export interface TransportApp<TInput, TProgress = never> {
  readonly input: TInput;
  readonly progress?: TProgress | undefined;
}
export declare function formatErrLineCore(value: string): string;
export declare function archivePathModule(value: string): string;
export interface RegistryCellEntry {
  readonly id: string;
}
export interface ModuleFields {
  readonly module?: string | undefined;
  readonly visibility?: string | undefined;
}
`;

const RUNTIME_STUB = `
export interface SqliteSession {
  readonly exec: (sql: string) => void;
}
`;

const GOVERNANCE_STUB = `
export interface EntityStampCore {
  readonly module: string;
  readonly visibility: string;
}
export declare function deriveStampCore(index: number): EntityStampCore | undefined;
export declare function applyThing(value: string): string;
`;

const ENGINE_STUB = `
export interface BundleManifestFile {
  readonly path: string;
}
export declare function engineThing(value: string): string;
`;

const SURFACE_STUB = `
export interface VerbResult {
  readonly ok: boolean;
}
`;

const WRAP_STUB = `
import type { SqliteSession } from "@capcli/runtime";
export { sha256HexPure as h } from "@capcli/protocol";
export type Db = SqliteSession;
`;

interface Plant {
  readonly rel: string;
  readonly source: string;
  readonly rule: string;
  readonly hits: number;
}

const PLANTS: readonly Plant[] = [
  {
    rel: "packages/engine/src/ipc-renamed.wire.ts",
    source: 'import { decodeIpcFrames as dif } from "@capcli/protocol";\nexport const d = dif;\n',
    rule: "ipc-frame-owner",
    hits: 1,
  },
  {
    rel: "packages/engine/src/ipc-index.wire.ts",
    source: 'import * as p from "@capcli/protocol";\nexport const d = p["decode" + "IpcFrames"];\n',
    rule: "ipc-frame-owner",
    hits: 1,
  },
  {
    rel: "packages/client/src/ipc-wrapped.wire.ts",
    source: 'import { encodeIpcFrame } from "@capcli/protocol";\nconst enc = encodeIpcFrame;\nexport const e = enc;\n',
    rule: "ipc-frame-owner",
    hits: 1,
  },
  {
    rel: "packages/client/src/ipc-destructure.wire.ts",
    source:
      'export const load = async (): Promise<unknown> => {\n  const { decodeIpcRequestFrame: decode } = await import("@capcli/protocol");\n  return decode;\n};\n',
    rule: "ipc-frame-owner",
    hits: 1,
  },
  {
    rel: "packages/wire/src/ipc-clean.wire.ts",
    source: 'import { decodeIpcFrames, encodeIpcFrame } from "@capcli/protocol";\nexport const pair = [decodeIpcFrames, encodeIpcFrame];\n',
    rule: "ipc-frame-owner",
    hits: 0,
  },
  {
    rel: "packages/governance/src/pure-renamed.core.ts",
    source: 'import { sha256HexPure as h } from "@capcli/protocol";\nexport const digest = h;\n',
    rule: "no-pure-crypto",
    hits: 1,
  },
  {
    rel: "packages/surface/src/pure-dynamic.wire.ts",
    source:
      'export const load = async (): Promise<unknown> => {\n  const { encodeBase64Pure: encode } = await import("@capcli/protocol");\n  return encode;\n};\n',
    rule: "no-pure-crypto",
    hits: 1,
  },
  {
    rel: "packages/cli/src/pure-reexport.wire.ts",
    source: 'export { hmacSha256HexPure as h } from "@capcli/protocol";\n',
    rule: "no-pure-crypto",
    hits: 1,
  },
  {
    rel: "packages/governance/src/pure-wrapped.core.ts",
    source: 'import { h } from "@capcli/wrap";\nexport const digest = h;\n',
    rule: "no-pure-crypto",
    hits: 1,
  },
  {
    rel: "packages/engine/src/pure-index.wire.ts",
    source: 'import * as p from "@capcli/protocol";\nexport const digest = p["sha256" + "HexPure"];\n',
    rule: "no-pure-crypto",
    hits: 1,
  },
  {
    rel: "packages/sdk/src/pure-clean.core.ts",
    source: 'import { sha256HexPure } from "@capcli/protocol";\nexport const digest = sha256HexPure;\n',
    rule: "no-pure-crypto",
    hits: 0,
  },
  {
    rel: "packages/engine/src/meta-index.wire.ts",
    source:
      'import { DIAGNOSTIC_CODES, DIAGNOSTIC_META, type DiagnosticCode } from "@capcli/protocol";\nexport const lookup = (code: DiagnosticCode): unknown => DIAGNOSTIC_META[DIAGNOSTIC_CODES.indexOf(code)];\n',
    rule: "diagnostic-meta-closed",
    hits: 2,
  },
  {
    rel: "packages/engine/src/meta-alias-index.wire.ts",
    source:
      'import { DIAGNOSTIC_META } from "@capcli/protocol";\nconst meta = DIAGNOSTIC_META;\nexport const lookup = (codeIndex: number): unknown => meta[codeIndex];\n',
    rule: "diagnostic-meta-closed",
    hits: 1,
  },
  {
    rel: "packages/engine/src/meta-clean.wire.ts",
    source:
      'import { DIAGNOSTIC_META, type DiagnosticCode } from "@capcli/protocol";\nexport const lookup = (code: DiagnosticCode): unknown => DIAGNOSTIC_META[code];\n',
    rule: "diagnostic-meta-closed",
    hits: 0,
  },
  {
    rel: "packages/governance/src/session-alias.wire.ts",
    source:
      'import type { SqliteSession } from "@capcli/runtime";\ntype Session = SqliteSession;\nexport const run = (db: Session): void => db.exec("x");\n',
    rule: "no-raw-sqlite-session",
    hits: 1,
  },
  {
    rel: "packages/governance/src/session-wrapped.wire.ts",
    source: 'import type { Db } from "@capcli/wrap";\nexport const run = (db: Db): void => db.exec("x");\n',
    rule: "no-raw-sqlite-session",
    hits: 1,
  },
  {
    rel: "packages/sql-view-server/src/session-clean.wire.ts",
    source: 'import type { SqliteSession } from "@capcli/runtime";\nexport const run = (db: SqliteSession): void => db.exec("x");\n',
    rule: "no-raw-sqlite-session",
    hits: 0,
  },
  {
    rel: "packages/surface/src/sync-cache.wire.ts",
    source: 'import type { SqliteSession } from "@capcli/runtime";\nexport const run = (db: SqliteSession): void => db.exec("x");\n',
    rule: "no-raw-sqlite-session",
    hits: 0,
  },
  {
    rel: "packages/client/src/derived-export.core.ts",
    source: "declare function parseIt(value: string): number;\nexport type Parsed = ReturnType<typeof parseIt>;\n",
    rule: "no-derived-type-operator",
    hits: 1,
  },
  {
    rel: "packages/engine/src/derived-local.wire.ts",
    source:
      "declare function runIt(value: string, count: number): void;\nexport const first = (value: Parameters<typeof runIt>[0]): string => value;\n",
    rule: "no-derived-type-operator",
    hits: 1,
  },
  {
    rel: "packages/surface/src/derived-nested.wire.ts",
    source:
      "declare function loadIt(): Promise<number>;\nexport const load = async (): Promise<Awaited<ReturnType<typeof loadIt>>> => 1;\n",
    rule: "no-derived-type-operator",
    hits: 2,
  },
  {
    rel: "packages/engine/src/derived-alias.core.ts",
    source: "declare function parseIt(value: string): number;\ntype Rt<T> = ReturnType<T>;\nexport type Parsed = Rt<typeof parseIt>;\n",
    rule: "no-derived-type-operator",
    hits: 2,
  },
  {
    rel: "packages/client/src/derived-qualified.core.ts",
    source: "declare function parseIt(value: string): number;\nexport type Parsed = globalThis.ReturnType<typeof parseIt>;\n",
    rule: "no-derived-type-operator",
    hits: 1,
  },
  {
    rel: "extensions/capcli-ext-fs/src/derived-ext.core.ts",
    source: "export const load = async (value: Awaited<Promise<string>>): Promise<string> => value;\n",
    rule: "no-derived-type-operator",
    hits: 1,
  },
  {
    rel: "packages/client/src/derived-clean.core.ts",
    source: 'export const label = "ReturnType";\nexport interface Holder {\n  readonly ReturnType: string;\n}\n',
    rule: "no-derived-type-operator",
    hits: 0,
  },
  {
    rel: "packages/client/src/transport-app.types.ts",
    source:
      'import type { TransportApp as ProtocolTransportApp } from "@capcli/protocol";\nexport type TransportApp = ProtocolTransportApp<string, number>;\n',
    rule: "no-passthrough-alias",
    hits: 1,
  },
  {
    rel: "packages/surface/src/transport-chain.types.ts",
    source:
      'import type { TransportApp as ProtocolTransportApp } from "@capcli/protocol";\ntype LocalApp = ProtocolTransportApp<string>;\nexport type App = LocalApp;\n',
    rule: "no-passthrough-alias",
    hits: 1,
  },
  {
    rel: "packages/governance/src/index.ts",
    source: 'export { archivePathModule } from "@capcli/protocol";\nexport type { BundleManifestFile } from "@capcli/engine";\n',
    rule: "no-passthrough-alias",
    hits: 2,
  },
  {
    rel: "packages/client/src/format-reexport.wire.ts",
    source: 'import { formatErrLineCore } from "@capcli/protocol";\nexport { formatErrLineCore };\n',
    rule: "no-passthrough-alias",
    hits: 1,
  },
  {
    rel: "packages/client/src/format-alias.wire.ts",
    source: 'import { formatErrLineCore } from "@capcli/protocol";\nexport const fmt = formatErrLineCore;\n',
    rule: "no-passthrough-alias",
    hits: 1,
  },
  {
    rel: "packages/client/src/format-bind.wire.ts",
    source: 'import { formatErrLineCore } from "@capcli/protocol";\nconst fmt = formatErrLineCore;\nexport const bound = fmt.bind(null);\n',
    rule: "no-passthrough-alias",
    hits: 1,
  },
  {
    rel: "packages/surface/src/index.ts",
    source: 'export * from "@capcli/protocol";\n',
    rule: "no-passthrough-alias",
    hits: 1,
  },
  {
    rel: "packages/client/src/relative-cross.wire.ts",
    source: 'export { formatErrLineCore } from "../../protocol/src/index.js";\n',
    rule: "no-passthrough-alias",
    hits: 1,
  },
  {
    rel: "packages/governance/src/own-index-clean.ts",
    source: 'export { applyThing } from "./apply.wire.js";\nexport type { LocalThing } from "./local.types.js";\n',
    rule: "no-passthrough-alias",
    hits: 0,
  },
  {
    rel: "packages/client/src/derivation-clean.types.ts",
    source:
      'import type { TransportApp } from "@capcli/protocol";\nexport type Narrowed = Omit<TransportApp<string>, "input"> & { readonly extra: string };\nexport type Picked = Pick<TransportApp<string>, "input">;\nexport type PartialApp = Partial<TransportApp<string>>;\nexport type Choice = { readonly kind: "a" } | { readonly kind: "b" };\ninterface Shape<T> {\n  readonly value: T;\n}\nexport type LocalShape = Shape<string>;\n',
    rule: "no-passthrough-alias",
    hits: 0,
  },
  {
    rel: "packages/surface/src/empty-interface.types.ts",
    source: 'import type { TransportApp } from "@capcli/protocol";\nexport interface App extends TransportApp<string> {}\n',
    rule: "no-passthrough-alias",
    hits: 1,
  },
  {
    rel: "packages/surface/src/extended-interface.types.ts",
    source:
      'import type { TransportApp } from "@capcli/protocol";\nexport interface App extends TransportApp<string> {\n  readonly extra: string;\n}\n',
    rule: "no-passthrough-alias",
    hits: 0,
  },
  {
    rel: "packages/client/src/import-type-alias.types.ts",
    source: 'export type App = import("@capcli/protocol").TransportApp<string>;\n',
    rule: "no-passthrough-alias",
    hits: 1,
  },
  {
    rel: "packages/client/src/namespace-alias.types.ts",
    source: 'import type * as proto from "@capcli/protocol";\nexport type App = proto.TransportApp<string>;\n',
    rule: "no-passthrough-alias",
    hits: 1,
  },
  {
    rel: "packages/protocol/src/diag-record.core.ts",
    source:
      'import type { DiagnosticCode } from "@capcli/protocol";\ndeclare function diagnosticRecord(build: (code: DiagnosticCode, index: number) => unknown): unknown;\nexport const record = diagnosticRecord;\n',
    rule: "diagnostic-meta-closed",
    hits: 1,
  },
  {
    rel: "packages/protocol/src/diagnostics.core.ts",
    source:
      'import type { DiagnosticCode } from "@capcli/protocol";\ndeclare function buildRecord(build: (c: DiagnosticCode, n: number) => unknown): unknown;\ndeclare function swapped(index: number, code: DiagnosticCode): unknown;\nexport const pair = [buildRecord, swapped];\n',
    rule: "diagnostic-meta-closed",
    hits: 2,
  },
  {
    rel: "packages/engine/src/codes-index.wire.ts",
    source: 'import { DIAGNOSTIC_CODES } from "@capcli/protocol";\nexport const at = (i: number): unknown => DIAGNOSTIC_CODES[i];\n',
    rule: "diagnostic-meta-closed",
    hits: 1,
  },
  {
    rel: "packages/engine/src/codes-indexof.wire.ts",
    source:
      'import { DIAGNOSTIC_CODES, type DiagnosticCode } from "@capcli/protocol";\nexport const at = (code: DiagnosticCode): number => DIAGNOSTIC_CODES.indexOf(code);\n',
    rule: "diagnostic-meta-closed",
    hits: 1,
  },
  {
    rel: "packages/engine/src/meta-object-index.wire.ts",
    source:
      'import { DIAGNOSTIC_META } from "@capcli/protocol";\nexport const first = Object.values(DIAGNOSTIC_META)[0];\nexport const keyAt = (index: number): unknown => Object.keys(DIAGNOSTIC_META)[index];\n',
    rule: "diagnostic-meta-closed",
    hits: 2,
  },
  {
    rel: "packages/engine/src/codes-foreach.wire.ts",
    source:
      'import { DIAGNOSTIC_CODES } from "@capcli/protocol";\nexport const run = (): void => {\n  DIAGNOSTIC_CODES.forEach((code, index) => [code, index]);\n};\n',
    rule: "diagnostic-meta-closed",
    hits: 1,
  },
  {
    rel: "packages/engine/src/codes-entries.wire.ts",
    source:
      'import { DIAGNOSTIC_CODES } from "@capcli/protocol";\nexport const run = (): unknown[] => {\n  const out: unknown[] = [];\n  for (const [index, code] of DIAGNOSTIC_CODES.entries()) out.push([index, code]);\n  return out;\n};\n',
    rule: "diagnostic-meta-closed",
    hits: 2,
  },
  {
    rel: "packages/engine/src/meta-namespace-index.wire.ts",
    source:
      'import * as proto from "@capcli/protocol";\nexport const first = proto.DIAGNOSTIC_META[0];\nexport const at = (idx: number): unknown => proto["DIAGNOSTIC_META"][idx];\n',
    rule: "diagnostic-meta-closed",
    hits: 2,
  },
  {
    rel: "packages/engine/src/meta-keyed-clean.wire.ts",
    source:
      'import { DIAGNOSTIC_CODES, DIAGNOSTIC_META, type DiagnosticCode } from "@capcli/protocol";\nexport const lookup = (code: DiagnosticCode): unknown => DIAGNOSTIC_META[code];\nexport const keys = Object.keys(DIAGNOSTIC_META);\nexport const run = (): void => {\n  DIAGNOSTIC_CODES.forEach((code) => code);\n};\n',
    rule: "diagnostic-meta-closed",
    hits: 0,
  },
  {
    rel: "packages/engine/src/stamp-intersection.core.ts",
    source: 'import type { ModuleFields } from "@capcli/protocol";\nexport type Entry = { readonly id: string } & ModuleFields;\n',
    rule: "module-stamp-ssot",
    hits: 1,
  },
  {
    rel: "packages/governance/src/stamp-renamed.wire.ts",
    source: 'import { deriveStampCore as derive } from "@capcli/governance";\nexport const run = derive;\n',
    rule: "module-stamp-ssot",
    hits: 1,
  },
  {
    rel: "packages/governance/src/stamp-member.wire.ts",
    source: 'import * as gov from "@capcli/governance";\nexport const run = gov["derive" + "StampCore"];\n',
    rule: "module-stamp-ssot",
    hits: 1,
  },
  {
    rel: "packages/governance/src/stamp-shape.core.ts",
    source: "export interface StampShape {\n  readonly module: string;\n  readonly visibility: string;\n}\n",
    rule: "module-stamp-ssot",
    hits: 1,
  },
  {
    rel: "packages/protocol/src/stored-inline.types.ts",
    source: "export type RegistryCellEntry = {\n  readonly id: string;\n  readonly module?: string | undefined;\n};\n",
    rule: "module-stamp-ssot",
    hits: 1,
  },
  {
    rel: "packages/governance/src/cell-module-read.core.ts",
    source:
      'import type { RegistryCellEntry } from "@capcli/protocol";\nexport const ownerOf = (cell: RegistryCellEntry): string => cell.module ?? "external";\n',
    rule: "module-stamp-ssot",
    hits: 1,
  },
  {
    rel: "packages/governance/src/cell-module-destructure.core.ts",
    source:
      'import type { RegistryCellEntry } from "@capcli/protocol";\nexport const ownerOf = (cell: RegistryCellEntry): unknown => {\n  const { module } = cell;\n  return module;\n};\n',
    rule: "module-stamp-ssot",
    hits: 1,
  },
  {
    rel: "packages/governance/src/stamp-decl.wire.ts",
    source: "declare function stampLoadedCells(): void;\nexport const run = stampLoadedCells;\n",
    rule: "module-stamp-ssot",
    hits: 1,
  },
  {
    rel: "packages/surface/src/module-opts-clean.core.ts",
    source:
      "interface Opts {\n  readonly module?: string | undefined;\n}\ninterface Descriptor {\n  readonly module: string;\n}\nexport const fromOpts = (opts: Opts): string | undefined => opts.module;\nexport const fromDescriptor = (descriptor: Descriptor): string => descriptor.module;\n",
    rule: "module-stamp-ssot",
    hits: 0,
  },
  {
    rel: "packages/governance/src/apply.wire.ts",
    source:
      "export interface ApplySeam {\n  readonly vaultCheck?: (() => Promise<void>) | undefined;\n}\nexport interface ApplyHooks {\n  readonly vaultCheck?: (() => Promise<void>) | undefined;\n}\nexport const run = (seam: ApplySeam): ApplySeam => seam;\n",
    rule: "no-seam-interface",
    hits: 3,
  },
  {
    rel: "packages/governance/src/bundle-seam.wire.ts",
    source: "export interface BundleSeam {\n  readonly check?: (() => void) | undefined;\n}\n",
    rule: "no-seam-interface",
    hits: 1,
  },
  {
    rel: "packages/surface/src/vault-input-clean.wire.ts",
    source: "export interface BundleInput {\n  readonly vaultCheck: () => Promise<void>;\n}\n",
    rule: "no-seam-interface",
    hits: 0,
  },
  {
    rel: "packages/engine/src/wrapper-arrow.core.ts",
    source:
      "declare function inner(value: string, count: number): string;\nexport const outer = (renamed: string, total: number): string => inner(renamed, total);\n",
    rule: "no-passthrough-function",
    hits: 1,
  },
  {
    rel: "packages/engine/src/wrapper-function.wire.ts",
    source:
      "declare function inner(value: string): Promise<string>;\nexport async function outer(value: string): Promise<string> {\n  return await inner(value);\n}\n",
    rule: "no-passthrough-function",
    hits: 1,
  },
  {
    rel: "packages/engine/src/wrapper-rest.core.ts",
    source:
      "declare function inner(...values: string[]): number;\nexport const outer = (...values: string[]): number => inner(...values);\n",
    rule: "no-passthrough-function",
    hits: 1,
  },
  {
    rel: "packages/engine/src/wrapper-export-spec.core.ts",
    source: "declare function inner(value: string): string;\nconst outer = (value: string): string => inner(value);\nexport { outer };\n",
    rule: "no-passthrough-function",
    hits: 1,
  },
  {
    rel: "packages/client/src/wrapper-namespace.wire.ts",
    source: 'import * as proto from "@capcli/protocol";\nexport const fmt = (value: string): string => proto.formatErrLineCore(value);\n',
    rule: "no-passthrough-function",
    hits: 1,
  },
  {
    rel: "packages/engine/src/wrapper-void.core.ts",
    source: "declare function inner(value: string): void;\nexport function outer(value: string): void {\n  inner(value);\n}\n",
    rule: "no-passthrough-function",
    hits: 1,
  },
  {
    rel: "packages/engine/src/wrapper-clean.core.ts",
    source:
      "declare function inner(value: string, count: number): string;\ninterface Deps {\n  readonly run: (value: string) => string;\n}\nexport const addsArg = (value: string): string => inner(value, 1);\nexport const transforms = (value: string): string => inner(value.trim(), 1);\nexport const viaDeps = (deps: Deps, value: string): string => deps.run(value);\nexport const reorders = (value: string, count: number): string => inner(count, value);\n",
    rule: "no-passthrough-function",
    hits: 0,
  },
  {
    rel: "extensions/capcli-ext-fs/src/refbox-release.wire.ts",
    source:
      "let release = (): void => {};\nexport const arm = (next: () => void): void => {\n  release = next;\n};\nexport const current = (): (() => void) => release;\n",
    rule: "mutable-ref-box",
    hits: 1,
  },
  {
    rel: "packages/engine/src/refbox-noop.wire.ts",
    source: "let callback = () => undefined;\ncallback = () => 1;\nexport const current = callback;\n",
    rule: "mutable-ref-box",
    hits: 1,
  },
  {
    rel: "packages/surface/src/refbox-auth.wire.ts",
    source: 'export function run(authRef: { permitId?: string | undefined }): void {\n  authRef.permitId = "p1";\n}\n',
    rule: "mutable-ref-box",
    hits: 1,
  },
  {
    rel: "packages/surface/src/refbox-renamed.wire.ts",
    source: 'export function run(out: { id?: string | undefined }): void {\n  out.id = "p1";\n}\n',
    rule: "mutable-ref-box",
    hits: 1,
  },
  {
    rel: "packages/surface/src/refbox-decl.wire.ts",
    source: "const authRef: { permitId?: string | undefined } = {};\nexport const current = authRef;\n",
    rule: "mutable-ref-box",
    hits: 1,
  },
  {
    rel: "packages/surface/src/refbox-clean.wire.ts",
    source:
      "const noop = (): void => {};\nexport const run = (opts: { timeout?: number | undefined }): number | undefined => opts.timeout;\nexport const current = noop;\nexport const readBox = (box: { readonly permitId?: string | undefined }): string | undefined => box.permitId;\n",
    rule: "mutable-ref-box",
    hits: 0,
  },
  {
    rel: "packages/runtime/src/fs.adapter.ts",
    source: 'import { existsSync } from "node:fs";\nexport const pathExists = (path: string): boolean => existsSync(path);\n',
    rule: "no-passthrough-function",
    hits: 0,
  },
  {
    rel: "packages/engine/src/prose-canonical.wire.ts",
    source: 'export const high = (reason: string): boolean => reason.includes("confidence=high");\n',
    rule: "no-prose-scraping",
    hits: 1,
  },
  {
    rel: "packages/engine/src/prose-concat.wire.ts",
    source: 'export const at = (remedy: string): number => remedy.indexOf("confi" + "dence=");\n',
    rule: "no-prose-scraping",
    hits: 1,
  },
  {
    rel: "packages/engine/src/prose-const-key.wire.ts",
    source: 'const KEY = "confidence=";\nexport const parts = (message: string): string[] => message.split(KEY);\n',
    rule: "no-prose-scraping",
    hits: 1,
  },
  {
    rel: "packages/engine/src/prose-template.wire.ts",
    source: "export const hit = (reason: string, level: string): boolean => reason.startsWith(`confidence=${level}`);\n",
    rule: "no-prose-scraping",
    hits: 1,
  },
  {
    rel: "packages/engine/src/prose-regex.wire.ts",
    source: "export const parse = (reason: string): unknown => /confidence=(high|low)/.exec(reason);\n",
    rule: "no-prose-scraping",
    hits: 1,
  },
  {
    rel: "packages/engine/src/prose-regexp-ctor.wire.ts",
    source: 'export const parse = (reason: string): unknown => new RegExp("confidence=(\\\\w+)").exec(reason);\n',
    rule: "no-prose-scraping",
    hits: 1,
  },
  {
    rel: "packages/engine/src/prose-of-reason.wire.ts",
    source: "export const secretLeakConfidenceOfReasonCore = (reason: string): string => reason;\n",
    rule: "no-prose-scraping",
    hits: 1,
  },
  {
    rel: "packages/engine/src/prose-of-reason-member.wire.ts",
    source: 'declare const registry: Record<string, unknown>;\nexport const parse = registry["secretLeak" + "ConfidenceOfReasonCore"];\n',
    rule: "no-prose-scraping",
    hits: 1,
  },
  {
    rel: "packages/surface/src/prose-machine-fact.wire.ts",
    source: 'export const stale = (outcome: { readonly reason: string }): boolean => outcome.reason.includes("epoch=3");\n',
    rule: "no-prose-scraping",
    hits: 1,
  },
  {
    rel: "packages/engine/src/prose-producer-clean.wire.ts",
    source:
      'export const remedyOf = (confidence: string): string => `vault secret detected in payload (confidence=${confidence} kind=raw)`;\nexport const fixture = { reason: "vault secret detected in payload (confidence=high kind=raw)" };\n',
    rule: "no-prose-scraping",
    hits: 0,
  },
  {
    rel: "packages/client/src/prose-legit-clean.core.ts",
    source:
      'export const fmt = (token: string): boolean => token.startsWith("--format=");\nexport const pair = (url: string): boolean => url.includes("a=b");\nexport const named = (remedy: string): boolean => remedy.includes("unknown");\nexport const relabel = (remedy: string): string => remedy.replace(/^permit/, "x");\nexport const corrupt = (reason: string): boolean => reason.startsWith("corrupt:");\nexport const typed = (err: { readonly leak_confidence: string }): boolean => err.leak_confidence === "high";\n',
    rule: "no-prose-scraping",
    hits: 0,
  },
  {
    rel: "packages/engine/src/derived-instance.wire.ts",
    source: "declare class Box {\n  readonly value: string;\n}\nexport type BoxValue = InstanceType<typeof Box>;\n",
    rule: "no-derived-type-operator",
    hits: 1,
  },
  {
    rel: "packages/engine/src/derived-ctor-params.wire.ts",
    source: "declare class Box {\n  constructor(value: string);\n}\nexport type BoxArgs = ConstructorParameters<typeof Box>;\n",
    rule: "no-derived-type-operator",
    hits: 1,
  },
  {
    rel: "packages/sdk/src/derived-noinfer-clean.core.ts",
    source: "export interface Holder<T> {\n  readonly value: NoInfer<T>;\n}\n",
    rule: "no-derived-type-operator",
    hits: 0,
  },
  {
    rel: "packages/protocol/src/module-resolution.core.ts",
    source:
      "export interface ModuleResolution {\n  readonly module?: string | undefined;\n  readonly visibility?: string | undefined;\n}\n",
    rule: "module-stamp-ssot",
    hits: 0,
  },
];

function writeStub(dir: string, name: string, source: string): string {
  const path = join(dir, name);
  writeFileSync(path, source);
  return path;
}

function programFor(dir: string, files: readonly string[]): ts.Program {
  return ts.createProgram(files, {
    strict: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    types: [],
    paths: {
      "@capcli/protocol": [join(dir, "protocol.ts")],
      "@capcli/runtime": [join(dir, "runtime.ts")],
      "@capcli/wrap": [join(dir, "wrap.ts")],
      "@capcli/governance": [join(dir, "governance.ts")],
      "@capcli/engine": [join(dir, "engine.ts")],
      "@capcli/surface": [join(dir, "surface.ts")],
    },
  });
}

function plantIssues(): GateIssue[] {
  const dir = mkdtempSync(join(tmpdir(), "capcli-dedup6-plants-"));
  const protocolPath = writeStub(dir, "protocol.ts", PROTOCOL_STUB);
  writeStub(dir, "runtime.ts", RUNTIME_STUB);
  writeStub(dir, "wrap.ts", WRAP_STUB);
  writeStub(dir, "governance.ts", GOVERNANCE_STUB);
  writeStub(dir, "engine.ts", ENGINE_STUB);
  writeStub(dir, "surface.ts", SURFACE_STUB);
  const plantPaths = PLANTS.map((plant, index) => writeStub(dir, `plant-${index}.ts`, plant.source));
  const program = programFor(dir, [protocolPath, ...plantPaths]);
  const entries: SourceEntry[] = [
    {
      rel: "packages/protocol/src/diagnostics.core.ts",
      sf: program.getSourceFile(protocolPath) ?? ts.createSourceFile(protocolPath, PROTOCOL_STUB, ts.ScriptTarget.ESNext, true),
    },
  ];
  PLANTS.forEach((plant, index) => {
    const path = plantPaths[index] ?? "";
    const sf = program.getSourceFile(path);
    if (sf !== undefined) entries.push({ rel: plant.rel, sf });
  });
  const issues: GateIssue[] = [];
  checkDedup6Locks(entries, program.getTypeChecker(), issues);
  return issues;
}

function metaDeclIssues(source: string): GateIssue[] {
  const dir = mkdtempSync(join(tmpdir(), "capcli-dedup6-meta-"));
  const path = writeStub(dir, "diagnostics.ts", source);
  const program = programFor(dir, [path]);
  const sf = program.getSourceFile(path);
  const issues: GateIssue[] = [];
  if (sf !== undefined) checkDedup6Locks([{ rel: "packages/protocol/src/diagnostics.core.ts", sf }], program.getTypeChecker(), issues);
  return issues.filter((issue) => issue.rule === "diagnostic-meta-closed");
}

describe("dedup-6 gate locks", () => {
  test("every evasive plant fires exactly its rule and every owner plant stays clean", () => {
    const issues = plantIssues();
    for (const plant of PLANTS) {
      const hits = issues.filter((issue) => issue.file === plant.rel && issue.rule === plant.rule).length;
      expect(`${plant.rel} ${plant.rule} ${hits}`).toBe(`${plant.rel} ${plant.rule} ${plant.hits}`);
    }
  });

  test("DIAGNOSTIC_META array and open-record declarations fail closed", () => {
    const arrayForm = metaDeclIssues('export type DiagnosticCode = "E_A";\nexport const DIAGNOSTIC_META = [["a", 1]];\n');
    expect(arrayForm.length).toBe(1);
    const openForm = metaDeclIssues(
      'export type DiagnosticCode = "E_A";\nexport const DIAGNOSTIC_META = { E_A: ["a", 1] } satisfies Record<string, readonly [string, number]>;\n',
    );
    expect(openForm.length).toBe(1);
    const closedForm = metaDeclIssues(PROTOCOL_STUB);
    expect(closedForm.length).toBe(0);
    const literalCodes = metaDeclIssues(
      'export type DiagnosticCode = "E_A";\nexport const DIAGNOSTIC_CODES: readonly DiagnosticCode[] = ["E_A"];\nexport const DIAGNOSTIC_META: Readonly<Record<DiagnosticCode, readonly [string, number]>> = Object.freeze({ E_A: ["a", 1] } satisfies Record<DiagnosticCode, readonly [string, number]>);\n',
    );
    expect(literalCodes.length).toBe(1);
  });

  test("size ceilings ignore generated-marker spoofs and exempt only declaration files", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-dedup6-size-"));
    const stubPath = writeStub(dir, "stub.ts", "export const x = 1;\n");
    const program = programFor(dir, [stubPath]);
    const big = (lines: number, marker: string): string => `${marker}\n${"export const filler = 1;\n".repeat(lines - 1)}`;
    const entries: SourceEntry[] = [
      {
        rel: "packages/engine/src/spoof.wire.ts",
        sf: ts.createSourceFile("spoof.ts", big(601, 'export const generated = "generated";'), ts.ScriptTarget.ESNext, true),
      },
      {
        rel: "packages/engine/src/warn.wire.ts",
        sf: ts.createSourceFile("warn.ts", big(450, "export const a = 1;"), ts.ScriptTarget.ESNext, true),
      },
      {
        rel: "packages/engine/src/contracts.d.ts",
        sf: ts.createSourceFile("contracts.d.ts", big(700, "export declare const a: number;"), ts.ScriptTarget.ESNext, true),
      },
      {
        rel: "packages/protocol/src/one.core.ts",
        sf: ts.createSourceFile("one.ts", big(4000, "export const a = 1;"), ts.ScriptTarget.ESNext, true),
      },
      {
        rel: "packages/protocol/src/two.core.ts",
        sf: ts.createSourceFile("two.ts", big(3001, "export const b = 1;"), ts.ScriptTarget.ESNext, true),
      },
    ];
    const issues: GateIssue[] = [];
    checkDedup6Locks(entries, program.getTypeChecker(), issues);
    const spoof = issues.filter((issue) => issue.file === "packages/engine/src/spoof.wire.ts" && issue.rule === "file-size-ceiling");
    expect(spoof.length).toBe(1);
    const warn = issues.filter((issue) => issue.file === "packages/engine/src/warn.wire.ts");
    expect(warn.length).toBe(1);
    expect(warn[0]?.severity).toBe("warn");
    expect(issues.filter((issue) => issue.file.endsWith(".d.ts")).length).toBe(0);
    const cap = issues.filter((issue) => issue.rule === "package-size-ceiling");
    expect(cap.length).toBe(1);
    expect(cap[0]?.message).toContain("7001 LOC");
  });

  test("svc closure isolation catches direct, transitive, folded, and missing-entry forms", () => {
    const scenarios: readonly { readonly name: string; readonly files: readonly (readonly [string, string])[]; readonly hits: number }[] = [
      {
        name: "direct-governance",
        files: [["packages/cli/src/svc.wire.ts", 'import { applyThing } from "@capcli/governance";\nexport const run = applyThing;\n']],
        hits: 1,
      },
      {
        name: "transitive-engine-reexport",
        files: [
          ["packages/cli/src/svc.wire.ts", 'import { engineThing } from "@capcli/engine";\nexport const run = engineThing;\n'],
          ["packages/engine/src/index.ts", 'export { applyThing } from "@capcli/governance";\n'],
        ],
        hits: 1,
      },
      {
        name: "transitive-relative-typescript",
        files: [
          ["packages/cli/src/svc.wire.ts", 'import { helper } from "./svc-helper.wire.js";\nexport const run = helper;\n'],
          ["packages/cli/src/svc-helper.wire.ts", 'import ts from "typescript";\nexport const helper = ts;\n'],
        ],
        hits: 1,
      },
      {
        name: "folded-dynamic-surface",
        files: [["packages/cli/src/svc.wire.ts", 'export const load = (): Promise<unknown> => import("@capcli/" + "surface");\n']],
        hits: 1,
      },
      {
        name: "relative-governance-path",
        files: [
          ["packages/cli/src/svc.wire.ts", 'import { thing } from "../../governance/src/thing.wire.js";\nexport const run = thing;\n'],
          ["packages/governance/src/thing.wire.ts", "export const thing = 1;\n"],
        ],
        hits: 1,
      },
      {
        name: "clean-closure",
        files: [
          [
            "packages/cli/src/svc.wire.ts",
            'import { engineThing } from "@capcli/engine";\nimport { formatErrLineCore } from "@capcli/protocol";\nexport const run = [engineThing, formatErrLineCore];\n',
          ],
          ["packages/engine/src/index.ts", 'export { engineThing } from "./thing.wire.js";\n'],
          [
            "packages/engine/src/thing.wire.ts",
            'import { formatErrLineCore } from "@capcli/protocol";\nexport const engineThing = formatErrLineCore;\n',
          ],
        ],
        hits: 0,
      },
      {
        name: "missing-svc",
        files: [["packages/cli/src/index.ts", 'export { thing } from "./thing.wire.js";\n']],
        hits: 1,
      },
    ];
    for (const scenario of scenarios) {
      const dir = mkdtempSync(join(tmpdir(), "capcli-dedup6-svc-"));
      const protocolPath = writeStub(dir, "protocol.ts", PROTOCOL_STUB);
      writeStub(dir, "runtime.ts", RUNTIME_STUB);
      writeStub(dir, "wrap.ts", WRAP_STUB);
      writeStub(dir, "governance.ts", GOVERNANCE_STUB);
      writeStub(dir, "engine.ts", ENGINE_STUB);
      writeStub(dir, "surface.ts", SURFACE_STUB);
      const paths = scenario.files.map(([, source], index) => writeStub(dir, `svc-${index}.ts`, source));
      const program = programFor(dir, [protocolPath, ...paths]);
      const entries: SourceEntry[] = [
        {
          rel: "packages/protocol/src/diagnostics.core.ts",
          sf: program.getSourceFile(protocolPath) ?? ts.createSourceFile(protocolPath, PROTOCOL_STUB, ts.ScriptTarget.ESNext, true),
        },
      ];
      scenario.files.forEach(([rel], index) => {
        const sf = program.getSourceFile(paths[index] ?? "");
        if (sf !== undefined) entries.push({ rel, sf });
      });
      const issues: GateIssue[] = [];
      checkDedup6Locks(entries, program.getTypeChecker(), issues);
      const hits = issues.filter((issue) => issue.rule === "svc-isolation").length;
      expect(`${scenario.name} ${hits}`).toBe(`${scenario.name} ${scenario.hits}`);
    }
  });

  test("daemon boot closure stays governance-free statically and allows lazy bundle/init import", () => {
    const daemon = "packages/surface/src/daemon.wire.ts";
    const control = "packages/surface/src/daemon-control.wire.ts";
    const channel = "packages/cli/src/channel.wire.ts";
    const clean: readonly (readonly [string, string])[] = [
      [daemon, 'import { engineThing } from "@capcli/engine";\nexport const boot = engineThing;\n'],
      [control, 'import { boot } from "./daemon.wire.js";\nexport const run = boot;\n'],
      [channel, 'export const load = (): Promise<unknown> => import("./svc.wire.js");\n'],
      ["packages/engine/src/index.ts", 'export { engineThing } from "./thing.wire.js";\n'],
      ["packages/engine/src/thing.wire.ts", "export const engineThing = 1;\n"],
    ];
    const scenarios: readonly { readonly name: string; readonly files: readonly (readonly [string, string])[]; readonly hits: number }[] = [
      { name: "clean-boot", files: clean, hits: 0 },
      {
        name: "lazy-bundle-init-governance",
        files: [
          [daemon, 'export const verbs = (): Promise<unknown>[] => [import("./bundle.wire.js"), import("./init.wire.js")];\n'],
          [control, "export const run = 1;\n"],
          [channel, "export const load = 1;\n"],
          ["packages/surface/src/bundle.wire.ts", 'import { applyThing } from "@capcli/governance";\nexport const bundle = applyThing;\n'],
          ["packages/surface/src/init.wire.ts", 'import { applyThing } from "@capcli/governance";\nexport const init = applyThing;\n'],
        ],
        hits: 0,
      },
      {
        name: "type-only-governance",
        files: [
          [daemon, 'import type { EntityStampCore } from "@capcli/governance";\nexport type Stamp = EntityStampCore;\n'],
          [control, 'import { type EntityStampCore } from "@capcli/governance";\nexport type Stamp = EntityStampCore;\n'],
          [channel, 'export type { EntityStampCore } from "@capcli/governance";\n'],
        ],
        hits: 0,
      },
      {
        name: "direct-governance",
        files: [
          [daemon, 'import { applyThing } from "@capcli/governance";\nexport const boot = applyThing;\n'],
          [control, "export const run = 1;\n"],
          [channel, "export const load = 1;\n"],
        ],
        hits: 1,
      },
      {
        name: "transitive-engine-reexport",
        files: [...clean.slice(0, 3), ["packages/engine/src/index.ts", 'export { applyThing } from "@capcli/governance";\n']],
        hits: 1,
      },
      {
        name: "relative-governance-path",
        files: [
          [daemon, "export const boot = 1;\n"],
          [control, 'import { thing } from "../../governance/src/thing.wire.js";\nexport const run = thing;\n'],
          [channel, "export const load = 1;\n"],
          ["packages/governance/src/thing.wire.ts", "export const thing = 1;\n"],
        ],
        hits: 1,
      },
      {
        name: "require-governance",
        files: [
          [daemon, "export const boot = 1;\n"],
          [control, "export const run = 1;\n"],
          [channel, 'declare function require(spec: string): unknown;\nexport const gov = require("@capcli/" + "governance");\n'],
        ],
        hits: 1,
      },
      {
        name: "mixed-type-and-value-governance",
        files: [
          [
            daemon,
            'import { applyThing, type EntityStampCore } from "@capcli/governance";\nexport const boot: EntityStampCore | typeof applyThing = applyThing;\n',
          ],
          [control, "export const run = 1;\n"],
          [channel, "export const load = 1;\n"],
        ],
        hits: 1,
      },
      {
        name: "missing-daemon-root",
        files: [
          [control, "export const run = 1;\n"],
          [channel, "export const load = 1;\n"],
        ],
        hits: 1,
      },
    ];
    for (const scenario of scenarios) {
      const dir = mkdtempSync(join(tmpdir(), "capcli-dedup6-daemon-"));
      const protocolPath = writeStub(dir, "protocol.ts", PROTOCOL_STUB);
      writeStub(dir, "runtime.ts", RUNTIME_STUB);
      writeStub(dir, "wrap.ts", WRAP_STUB);
      writeStub(dir, "governance.ts", GOVERNANCE_STUB);
      writeStub(dir, "engine.ts", ENGINE_STUB);
      writeStub(dir, "surface.ts", SURFACE_STUB);
      const paths = scenario.files.map(([, source], index) => writeStub(dir, `daemon-${index}.ts`, source));
      const program = programFor(dir, [protocolPath, ...paths]);
      const entries: SourceEntry[] = [
        {
          rel: "packages/protocol/src/diagnostics.core.ts",
          sf: program.getSourceFile(protocolPath) ?? ts.createSourceFile(protocolPath, PROTOCOL_STUB, ts.ScriptTarget.ESNext, true),
        },
      ];
      scenario.files.forEach(([rel], index) => {
        const sf = program.getSourceFile(paths[index] ?? "");
        if (sf !== undefined) entries.push({ rel, sf });
      });
      const issues: GateIssue[] = [];
      checkDedup6Locks(entries, program.getTypeChecker(), issues);
      const hits = issues.filter((issue) => issue.rule === "daemon-governance-closure").length;
      expect(`${scenario.name} ${hits}`).toBe(`${scenario.name} ${scenario.hits}`);
    }
  });

  test("ci workflow lock forbids test/build needing gate in every needs form", () => {
    const variants: readonly { readonly name: string; readonly workflow: string; readonly hits: number }[] = [
      {
        name: "independent",
        workflow:
          "jobs:\n  gate:\n    runs-on: ubuntu-latest\n  test:\n    runs-on: ubuntu-latest\n  build:\n    needs: test\n    runs-on: ubuntu-latest\n",
        hits: 0,
      },
      {
        name: "inline-scalar",
        workflow:
          "jobs:\n  gate:\n    runs-on: ubuntu-latest\n  test:\n    needs: gate\n    runs-on: ubuntu-latest\n  build:\n    runs-on: ubuntu-latest\n",
        hits: 1,
      },
      {
        name: "inline-list",
        workflow:
          'jobs:\n  gate:\n    runs-on: ubuntu-latest\n  test:\n    runs-on: ubuntu-latest\n  build:\n    needs: [test, "gate"]\n    runs-on: ubuntu-latest\n',
        hits: 1,
      },
      {
        name: "block-list",
        workflow:
          "jobs:\n  gate:\n    runs-on: ubuntu-latest\n  test:\n    needs:\n      - gate\n    runs-on: ubuntu-latest\n  build:\n    needs:\n      - 'gate'\n    runs-on: ubuntu-latest\n",
        hits: 2,
      },
      {
        name: "missing-gate-job",
        workflow: "jobs:\n  test:\n    runs-on: ubuntu-latest\n  build:\n    runs-on: ubuntu-latest\n",
        hits: 1,
      },
    ];
    const wireTypes = ts.createSourceFile(
      "wire.types.ts",
      "export interface SignalRecord { readonly id: string; }\n",
      ts.ScriptTarget.ESNext,
      true,
    );
    const engineTypes = ts.createSourceFile(
      "engine.types.ts",
      "export interface RuntimeMetaRow { readonly id: 1; }\n",
      ts.ScriptTarget.ESNext,
      true,
    );
    const programSfs = new Map<string, ts.SourceFile>([
      ["packages/protocol/src/wire.types.ts", wireTypes],
      ["packages/protocol/src/engine.types.ts", engineTypes],
    ]);
    for (const variant of variants) {
      const root = mkdtempSync(join(tmpdir(), "capcli-dedup6-ci-"));
      mkdirSync(join(root, "docs"), { recursive: true });
      mkdirSync(join(root, "scripts", "gate"), { recursive: true });
      mkdirSync(join(root, ".github", "workflows"), { recursive: true });
      writeFileSync(join(root, ".github", "workflows", "ci.yml"), variant.workflow);
      const issues: GateIssue[] = [];
      checkDocsAndGateLocks(root, programSfs, issues);
      const hits = issues.filter((issue) => issue.rule === "ci-needs-lock").length;
      expect(`${variant.name} ${hits}`).toBe(`${variant.name} ${variant.hits}`);
    }
  });

  test("docs-check hard-fails cited paths in every quoting and schema drift", () => {
    const root = mkdtempSync(join(tmpdir(), "capcli-dedup6-docs-"));
    mkdirSync(join(root, "docs"), { recursive: true });
    mkdirSync(join(root, "scripts", "gate"), { recursive: true });
    mkdirSync(join(root, "packages", "protocol", "src"), { recursive: true });
    writeFileSync(join(root, "packages", "protocol", "src", "real.core.ts"), "export const x = 1;\n");
    writeFileSync(
      join(root, "docs", "a.md"),
      [
        "`packages/protocol/src/real.core.ts`",
        "`packages/protocol/src/gone.core.ts`",
        "'packages/engine/src/gone.wire.ts'",
        '"packages/client/src/gone.core.ts"',
        "[x](packages/wire/src/gone.wire.ts)",
        "bare packages/sdk/src/gone.core.ts here",
        "**17 fields, frozen (`SignalRecord`):**",
        "| `signals` | `(id, target, status)` |",
        "| `runtime_meta` | `(id, instance_id, write_seq)` |",
        "",
      ].join("\n"),
    );
    const wireTypes = ts.createSourceFile(
      "wire.types.ts",
      "export interface SignalRecord { readonly id: string; readonly target: string; readonly partition_key: string | null; }\n",
      ts.ScriptTarget.ESNext,
      true,
    );
    const engineTypes = ts.createSourceFile(
      "engine.types.ts",
      "export interface RuntimeMetaRow { readonly id: 1; readonly instance_id: string; readonly write_seq: number; readonly heartbeat_ts: number; }\n",
      ts.ScriptTarget.ESNext,
      true,
    );
    const programSfs = new Map<string, ts.SourceFile>([
      ["packages/protocol/src/wire.types.ts", wireTypes],
      ["packages/protocol/src/engine.types.ts", engineTypes],
    ]);
    const issues: GateIssue[] = [];
    checkDocsAndGateLocks(root, programSfs, issues);
    expect(issues.filter((issue) => issue.rule === "docs-ghost-ref").length).toBe(5);
    expect(issues.filter((issue) => issue.rule === "docs-schema-drift").length).toBe(3);
  });

  test("package-graph rendering is deterministic with exact line counts", () => {
    const root = join(import.meta.dir, "..", "..");
    const first = renderPackageGraph(root);
    const second = renderPackageGraph(root);
    expect(first).toBe(second);
    const srcDir = join(root, "packages", "protocol", "src");
    const expected = readdirSync(srcDir)
      .filter((name) => name.endsWith(".ts"))
      .reduce((sum, name) => sum + countLines(readFileSync(join(srcDir, name), "utf8")), 0);
    expect(first).toContain("| `@capcli/protocol` (`packages/protocol`) | — |");
    expect(first).toContain(`| ${expected} |`);
  });
});
