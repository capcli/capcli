import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import type { SourceEntry } from "./ast-shared.core.js";
import { checkContraLocks, checkTsconfigPaths } from "./contra-locks.wire.js";
import { checkLawInSourceFile } from "./law-checks.core.js";
import { checkPureAndPolymorphism } from "./pure-checks.core.js";
import type { GateIssue } from "./types.core.js";

const PROTOCOL_STUB = `
export type JcsValue = string | number | boolean | null | JcsObject | readonly JcsValue[];
export type JcsObject = { readonly [key: string]: JcsValue };
export type IpcMethod = "health" | "repair" | "vault.scan" | "query.route";
export interface IpcRequestMap {
  readonly health: { readonly verbose: boolean };
  readonly repair: { readonly target: string };
  readonly "vault.scan": { readonly text: string };
  readonly "query.route": { readonly view: string };
}
export interface IpcResponseMap {
  readonly health: { readonly ok: boolean };
  readonly repair: { readonly ok: boolean };
  readonly "vault.scan": { readonly hits: number };
  readonly "query.route": { readonly rows: number };
}
`;

const ENGINE_STUB = `
export interface EngineTxn {
  readonly withDb: (fn: (db: unknown) => void) => void;
}
export interface EngineStore {
  readonly txn: EngineTxn;
  readonly close: () => void;
}
export declare function withStoreDb(store: EngineStore, fn: (db: unknown) => void): void;
export declare function inBootTxn(store: EngineStore, fn: (db: unknown) => void): void;
export declare function inImmediateTxn(store: EngineStore, fn: (db: unknown) => void): void;
export declare function withReadonlyViewDb(store: EngineStore, fn: (db: unknown) => void): void;
export declare function assertMirrorSyncVerifiableSync(store: EngineStore): void;
`;

const RUNTIME_STUB = `
export interface SqliteSession {
  readonly exec: (sql: string) => void;
}
export declare function sha256Bytes(bytes: Uint8Array): Uint8Array;
export declare function nowMs(): number;
`;

interface Plant {
  readonly rel: string;
  readonly source: string;
  readonly rule: string;
  readonly hits: number;
}

const PLANTS: readonly Plant[] = [
  {
    rel: "packages/governance/src/a.core.ts",
    source: 'import { nowMs } from "@capcli/runtime";\nexport const t = nowMs;\n',
    rule: "pure-core-no-runtime",
    hits: 1,
  },
  { rel: "packages/governance/src/b.core.ts", source: 'export { nowMs } from "@capcli/runtime";\n', rule: "pure-core-no-runtime", hits: 1 },
  {
    rel: "packages/governance/src/c.core.ts",
    source: 'import { nowMs } from "../../runtime/src/index.js";\nexport const t = nowMs;\n',
    rule: "pure-core-no-runtime",
    hits: 1,
  },
  {
    rel: "packages/governance/src/d.core.ts",
    source: 'export const load = (): Promise<unknown> => import("@capcli/" + "runtime");\n',
    rule: "pure-core-no-runtime",
    hits: 1,
  },
  {
    rel: "packages/runtime/src/e.core.ts",
    source: 'import { nowMs } from "@capcli/runtime";\nexport const t = nowMs;\n',
    rule: "pure-core-no-runtime",
    hits: 0,
  },
  {
    rel: "packages/governance/src/f.wire.ts",
    source: 'import { nowMs } from "@capcli/runtime";\nexport const t = nowMs;\n',
    rule: "pure-core-no-runtime",
    hits: 0,
  },
  {
    rel: "packages/governance/src/g.wire.ts",
    source: 'import { withStoreDb as w } from "@capcli/engine";\nexport const x = w;\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 1,
  },
  {
    rel: "packages/governance/src/h.wire.ts",
    source: 'import * as engine from "@capcli/engine";\nexport const x = engine.withStoreDb;\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 1,
  },
  {
    rel: "packages/governance/src/i.wire.ts",
    source: 'import { withStoreDb } from "@capcli/engine/src/store-txn.wire.js";\nexport const x = withStoreDb;\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 3,
  },
  {
    rel: "packages/governance/src/j.wire.ts",
    source: 'export { inBootTxn } from "@capcli/engine";\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 1,
  },
  {
    rel: "packages/governance/src/k.wire.ts",
    source: 'export const key = "withStore" + "Db";\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 1,
  },
  {
    rel: "packages/governance/src/l.wire.ts",
    source: 'declare const bag: Record<string, unknown>;\nexport const x = bag["armMirror" + "WriteLease"];\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 1,
  },
  {
    rel: "packages/governance/src/m.wire.ts",
    source: 'import type { EngineStore } from "@capcli/engine";\nexport const read = (store: EngineStore): unknown => store.session;\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 1,
  },
  {
    rel: "packages/governance/src/n.wire.ts",
    source: 'import type { EngineStore } from "@capcli/engine";\nexport const read = (renamed: EngineStore): unknown => renamed.txn;\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 1,
  },
  {
    rel: "packages/governance/src/o.wire.ts",
    source: 'import type { EngineStore } from "@capcli/engine";\nexport const read = (store: EngineStore): unknown => store["txn"];\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 1,
  },
  {
    rel: "packages/governance/src/p.wire.ts",
    source:
      'import type { EngineStore } from "@capcli/engine";\nexport const read = (store: EngineStore): unknown => { const { session } = store; return session; };\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 1,
  },
  {
    rel: "packages/governance/src/q.wire.ts",
    source: 'import { inImmediateTxn } from "@capcli/engine";\nexport const x = inImmediateTxn;\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 2,
  },
  {
    rel: "packages/governance/test/q.test.ts",
    source: 'import { inImmediateTxn } from "@capcli/engine";\nexport const x = inImmediateTxn;\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 0,
  },
  {
    rel: "packages/governance/src/r.wire.ts",
    source: 'import { withReadonlyViewDb } from "@capcli/engine";\nexport const x = withReadonlyViewDb;\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 0,
  },
  {
    rel: "packages/governance/src/s.wire.ts",
    source: "export const read = (opts: { readonly session: string }): string => opts.session;\n",
    rule: "no-raw-sqlite-store-leak",
    hits: 0,
  },
  {
    rel: "packages/governance/src/t.wire.ts",
    source: 'import { assertMirrorSyncVerifiableSync } from "@capcli/engine";\nexport const x = assertMirrorSyncVerifiableSync;\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 2,
  },
  {
    rel: "packages/governance/src/u.wire.ts",
    source: 'import { withStoreDb } from "../../engine/src/store-txn.wire.js";\nexport const x = withStoreDb;\n',
    rule: "no-raw-sqlite-store-leak",
    hits: 3,
  },
  {
    rel: "packages/engine/src/va.wire.ts",
    source:
      'import type { IpcMethod, JcsObject, JcsValue } from "@capcli/protocol";\nexport type Cb = (method: IpcMethod, params: JcsObject) => Promise<JcsValue>;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/engine/src/vb.wire.ts",
    source:
      'import type { IpcMethod, JcsObject, JcsValue } from "@capcli/protocol";\nexport interface Handler { handle(method: IpcMethod, params: JcsObject): Promise<JcsValue>; }\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/engine/src/vc.wire.ts",
    source:
      'import type { IpcMethod, JcsObject, JcsValue } from "@capcli/protocol";\nexport interface Handler extends Record<IpcMethod, (params: JcsObject) => Promise<JcsValue>> { readonly tag: string; }\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/io-server/src/vd.wire.ts",
    source:
      'import type { IpcMethod, JcsObject, JcsValue } from "@capcli/protocol";\nexport type Table = Record<IpcMethod, (params: JcsObject) => Promise<JcsValue>>;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/sql-view-server/src/ve.wire.ts",
    source:
      'import type { IpcMethod, JcsObject, JcsValue } from "@capcli/protocol";\nexport type Table = { readonly [M in IpcMethod]: (params: JcsObject) => Promise<JcsValue> };\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/wire/src/vf.wire.ts",
    source:
      'import type { IpcMethod, JcsObject, JcsValue } from "@capcli/protocol";\ntype M2 = IpcMethod;\ntype P2 = JcsObject;\nexport type Cb = (method: M2, params: P2) => Promise<JcsValue>;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/engine/src/vg.wire.ts",
    source:
      'import type { IpcMethod as IM, JcsObject as JO, JcsValue } from "@capcli/protocol";\nexport type Cb = (method: IM, params: JO) => Promise<JcsValue>;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/engine/src/vh.wire.ts",
    source:
      'import type { JcsObject, JcsValue } from "@capcli/protocol";\ntype Sub = "health" | "repair";\nexport type Cb = (method: Sub, params: JcsObject) => Promise<JcsValue>;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/engine/src/vi.wire.ts",
    source:
      'import type { IpcMethod, JcsObject } from "@capcli/protocol";\nexport const register = (cb: (method: IpcMethod, params: JcsObject) => void): void => cb("health", {});\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/engine/src/vj.wire.ts",
    source:
      'import type { JcsObject } from "@capcli/protocol";\nexport const handlers = { health: (params: JcsObject): JcsObject => params, repair: (params: JcsObject): JcsObject => params };\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/engine/src/vk.wire.ts",
    source:
      'import type { JcsObject, JcsValue } from "@capcli/protocol";\nexport interface Registry { readonly [method: string]: (params: JcsObject) => Promise<JcsValue>; }\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/engine/src/vl.wire.ts",
    source:
      'import type { IpcMethod, JcsObject, JcsValue } from "@capcli/protocol";\nexport const handle = (method: IpcMethod, params: JcsObject): JcsValue => params;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/engine/src/vm.wire.ts",
    source:
      'import type { IpcMethod, IpcResponseMap, JcsObject } from "@capcli/protocol";\nexport declare function handle<M extends IpcMethod>(method: M, params: JcsObject): Promise<IpcResponseMap[M]>;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 0,
  },
  {
    rel: "packages/engine/src/vn.wire.ts",
    source:
      'import type { IpcMethod, IpcRequestMap, IpcResponseMap } from "@capcli/protocol";\nexport type Table = { readonly [M in IpcMethod]: (req: IpcRequestMap[M]) => Promise<IpcResponseMap[M]> };\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 0,
  },
  {
    rel: "packages/engine/src/vo.wire.ts",
    source:
      'import type { IpcMethod } from "@capcli/protocol";\nexport declare function rightFor(method: IpcMethod, params: Readonly<Record<string, unknown>>): string | null;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 0,
  },
  {
    rel: "packages/engine/src/vp.wire.ts",
    source:
      'import type { IpcMethod, JcsValue } from "@capcli/protocol";\nexport declare function peerError(method: IpcMethod, error: JcsValue): Error;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 0,
  },
  {
    rel: "packages/engine/src/vq.wire.ts",
    source:
      'import type { JcsObject } from "@capcli/protocol";\nexport type Decoders = Readonly<Record<string, (e: JcsObject) => string>>;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 0,
  },
  {
    rel: "packages/engine/src/vr.wire.ts",
    source:
      'import type { JcsObject, JcsValue } from "@capcli/protocol";\nexport declare function healthOnly(method: "health", params: JcsObject): Promise<JcsValue>;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 0,
  },
  {
    rel: "packages/engine/src/vs.wire.ts",
    source:
      'import type { IpcMethod, JcsObject, JcsValue } from "@capcli/protocol";\nexport type Cb = (method: IpcMethod, params: JcsObject | undefined) => Promise<JcsValue>;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/engine/src/vt.wire.ts",
    source:
      'import type { IpcMethod, JcsValue } from "@capcli/protocol";\nexport type Cb = (method: IpcMethod, params: Record<string, JcsValue>) => Promise<JcsValue>;\n',
    rule: "no-untyped-ipc-dispatch",
    hits: 1,
  },
  {
    rel: "packages/governance/src/wa.wire.ts",
    source: "export const parseRawHttpRequest = (raw: string): string => raw;\n",
    rule: "no-handrolled-http-parser",
    hits: 1,
  },
  {
    rel: "packages/governance/src/wb.wire.ts",
    source: 'export const key = "chunked" + "Body";\n',
    rule: "no-handrolled-http-parser",
    hits: 1,
  },
  {
    rel: "packages/governance/src/wc.wire.ts",
    source: "export const bag = { trailerEnd: 1 };\n",
    rule: "no-handrolled-http-parser",
    hits: 1,
  },
  {
    rel: "packages/engine/src/wd.wire.ts",
    source: "export const parseHead = (raw: string): string => raw;\n",
    rule: "no-handrolled-http-parser",
    hits: 1,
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
      "@capcli/engine": [join(dir, "engine.ts")],
      "@capcli/runtime": [join(dir, "runtime.ts")],
    },
  });
}

function plantIssues(): GateIssue[] {
  const dir = mkdtempSync(join(tmpdir(), "capcli-gate-plants-"));
  const protocolPath = writeStub(dir, "protocol.ts", PROTOCOL_STUB);
  writeStub(dir, "engine.ts", ENGINE_STUB);
  writeStub(dir, "runtime.ts", RUNTIME_STUB);
  const plantPaths = PLANTS.map((plant, index) => writeStub(dir, `plant-${index}.ts`, plant.source));
  const program = programFor(dir, [protocolPath, ...plantPaths]);
  const entries: SourceEntry[] = [
    {
      rel: "packages/protocol/src/ipc.types.ts",
      sf: program.getSourceFile(protocolPath) ?? ts.createSourceFile(protocolPath, PROTOCOL_STUB, ts.ScriptTarget.ESNext, true),
    },
  ];
  PLANTS.forEach((plant, index) => {
    const path = plantPaths[index] ?? "";
    const sf = program.getSourceFile(path);
    if (sf !== undefined) entries.push({ rel: plant.rel, sf });
  });
  const issues: GateIssue[] = [];
  checkContraLocks(entries, program.getTypeChecker(), issues);
  return issues;
}

describe("contra gate locks", () => {
  test("every plant fires exactly its rule and every boundary plant stays clean", () => {
    const issues = plantIssues();
    for (const plant of PLANTS) {
      const hits = issues.filter((issue) => issue.file === plant.rel && issue.rule === plant.rule).length;
      expect(`${plant.rel} ${plant.rule} ${hits}`).toBe(`${plant.rel} ${plant.rule} ${plant.hits}`);
    }
  });

  test("tsconfig paths hardcoding node_modules fails in every spelling", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-gate-tsconfig-"));
    mkdirSync(join(dir, "packages", "alpha"), { recursive: true });
    mkdirSync(join(dir, "packages", "beta"), { recursive: true });
    const bad = {
      compilerOptions: {
        paths: {
          a: ["../../node_modules/@dyffr/contracts/dist/index.d.ts"],
          b: ["./node_modules/x"],
          c: ["node_modules/y"],
          d: ["..\\node_modules\\z"],
          e: ["foo/node_modules/bar"],
          f: ["node_modules"],
        },
      },
    };
    writeFileSync(join(dir, "packages", "alpha", "tsconfig.json"), JSON.stringify(bad));
    writeFileSync(
      join(dir, "packages", "beta", "tsconfig.json"),
      JSON.stringify({ compilerOptions: { paths: { "@capcli/protocol": ["../protocol/src/index.ts"] } }, exclude: ["node_modules"] }),
    );
    mkdirSync(join(dir, "extensions", "gamma"), { recursive: true });
    mkdirSync(join(dir, "extensions", "delta"), { recursive: true });
    writeFileSync(
      join(dir, "extensions", "gamma", "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          paths: {
            g: ["../../packages/client/node_modules/@dyffr/contracts/dist/index.d.ts"],
            h: ["..\\..\\node_modules\\@dyffr\\contracts\\dist\\index.d.ts"],
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "extensions", "delta", "tsconfig.json"),
      JSON.stringify({ extends: "../../tsconfig.base.json", compilerOptions: { noEmit: true }, exclude: ["node_modules"] }),
    );
    const issues: GateIssue[] = [];
    checkTsconfigPaths(dir, issues);
    expect(issues.length).toBe(8);
    expect(issues.every((issue) => issue.rule === "no-hardcoded-node-modules-paths")).toBe(true);
    expect(issues.filter((issue) => issue.file === "packages/alpha/tsconfig.json").length).toBe(6);
    expect(issues.filter((issue) => issue.file === "extensions/gamma/tsconfig.json").length).toBe(2);
    expect(issues.filter((issue) => issue.file === "extensions/delta/tsconfig.json").length).toBe(0);
  });

  test("table-owner binding allowlists hold at their boundaries", () => {
    const cases: readonly { rel: string; source: string; hits: number }[] = [
      {
        rel: "packages/engine/src/blob.wire.ts",
        source:
          'import { withStoreDb } from "./store-txn.wire.js";\nimport { sha256Bytes, type SqliteSession } from "@capcli/runtime";\nexport const x = [withStoreDb, sha256Bytes];\nexport type S = SqliteSession;\n',
        hits: 0,
      },
      {
        rel: "packages/engine/src/store-meta.wire.ts",
        source:
          'import { assertMirrorNotFenced, inBootTxn, withStoreDb } from "./store-txn.wire.js";\nexport const x = [assertMirrorNotFenced, inBootTxn, withStoreDb];\n',
        hits: 0,
      },
      {
        rel: "packages/engine/src/blob.wire.ts",
        source: 'import { inImmediateTxn } from "./store-txn.wire.js";\nexport const x = inImmediateTxn;\n',
        hits: 1,
      },
      { rel: "packages/engine/src/blob.wire.ts", source: 'import * as txn from "./store-txn.wire.js";\nexport const x = txn;\n', hits: 1 },
      {
        rel: "packages/engine/src/cell.wire.ts",
        source: 'import { sha256Bytes } from "@capcli/runtime";\nexport const x = sha256Bytes;\n',
        hits: 1,
      },
      { rel: "packages/engine/src/blob.wire.ts", source: 'import { nowMs } from "@capcli/runtime";\nexport const x = nowMs;\n', hits: 1 },
      {
        rel: "packages/governance/src/pending-apply.wire.ts",
        source: 'import { withStoreDb } from "./store-txn.wire.js";\nexport const x = withStoreDb;\n',
        hits: 1,
      },
    ];
    for (const entry of cases) {
      const dir = mkdtempSync(join(tmpdir(), "capcli-gate-law-"));
      writeStub(dir, "protocol.ts", PROTOCOL_STUB);
      writeStub(dir, "engine.ts", ENGINE_STUB);
      writeStub(dir, "runtime.ts", RUNTIME_STUB);
      const path = writeStub(dir, "case.ts", entry.source);
      const program = programFor(dir, [path]);
      const sf = program.getSourceFile(path);
      const issues: GateIssue[] = [];
      if (sf !== undefined) checkLawInSourceFile(sf, entry.rel, program.getTypeChecker(), issues);
      const hits = issues.filter((issue) => issue.rule === "table-owner-import").length;
      expect(`${entry.rel} ${hits}`).toBe(`${entry.rel} ${entry.hits}`);
    }
  });

  test("sealed-store WeakMap registry is the sole module-state exemption", () => {
    const cases: readonly { rel: string; source: string; hits: number }[] = [
      {
        rel: "packages/engine/src/store-txn.wire.ts",
        source: "const internalsByStore = new WeakMap<object, number>();\nexport const x = internalsByStore;\n",
        hits: 0,
      },
      {
        rel: "packages/engine/src/store-txn.wire.ts",
        source:
          "const internalsByStore = new WeakMap<object, number>();\nconst extra = new WeakMap<object, number>();\nexport const x = [internalsByStore, extra];\n",
        hits: 1,
      },
      {
        rel: "packages/engine/src/store-txn.wire.ts",
        source: "const internalsByStore = new Map<object, number>();\nexport const x = internalsByStore;\n",
        hits: 1,
      },
      {
        rel: "packages/engine/src/store-txn.wire.ts",
        source: "const internalsByStore = new WeakSet<object>();\nexport const x = internalsByStore;\n",
        hits: 1,
      },
      {
        rel: "packages/engine/src/store-txn.wire.ts",
        source: "let internalsByStore = new WeakMap<object, number>();\nexport const x = internalsByStore;\n",
        hits: 2,
      },
      {
        rel: "packages/engine/src/other.wire.ts",
        source: "const internalsByStore = new WeakMap<object, number>();\nexport const x = internalsByStore;\n",
        hits: 1,
      },
    ];
    for (const entry of cases) {
      const dir = mkdtempSync(join(tmpdir(), "capcli-gate-pure-"));
      const path = writeStub(dir, "case.ts", entry.source);
      const program = ts.createProgram([path], { strict: true, target: ts.ScriptTarget.ESNext, skipLibCheck: true, types: [] });
      const sf = program.getSourceFile(path);
      const issues: GateIssue[] = [];
      if (sf !== undefined) {
        checkPureAndPolymorphism(
          sf,
          entry.rel,
          { rootDir: dir, checker: program.getTypeChecker(), unionSwitches: new Map(), bagMutations: new Map() },
          issues,
        );
      }
      const hits = issues.filter((issue) => issue.rule === "pure-no-module-state").length;
      expect(`${entry.rel} ${hits}`).toBe(`${entry.rel} ${entry.hits}`);
    }
  });
});
