import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import type { SourceEntry } from "./ast-shared.core.js";
import { checkDedup6Locks } from "./dedup6-locks.core.js";
import { checkDocsAndGateLocks } from "./docs-check.wire.js";
import { renderPackageGraph } from "./package-graph.wire.js";
import { type GateIssue, countLines } from "./types.core.js";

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
`;

const RUNTIME_STUB = `
export interface SqliteSession {
  readonly exec: (sql: string) => void;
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
    hits: 1,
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
    },
  });
}

function plantIssues(): GateIssue[] {
  const dir = mkdtempSync(join(tmpdir(), "capcli-dedup6-plants-"));
  const protocolPath = writeStub(dir, "protocol.ts", PROTOCOL_STUB);
  writeStub(dir, "runtime.ts", RUNTIME_STUB);
  writeStub(dir, "wrap.ts", WRAP_STUB);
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
