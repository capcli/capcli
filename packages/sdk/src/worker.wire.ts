import {
  type BuiltCellModule,
  type CellConcurrency,
  type CellManifest,
  type JcsValue,
  assertStrictJcs,
  canonicalizeJcs,
  parseJcsTrusted,
} from "@capcli/protocol";
import { type HandlerFnT, buildHandle, executeWorkerTurnCore } from "./cell-runtime.core.js";
import { sha256HexAdapter } from "./crypto.adapter.js";
import { fail } from "./fail.core.js";
import { readStdinTextAdapter, readWorkerModeArgAdapter, writeStdoutLineAdapter } from "./stdio.adapter.js";
import { type UpcastStep, executeWorkerUpcastCore, finalizeSteps, makeUpcastFrom, runUpcastChain } from "./upcast.core.js";

interface WorkerSchema {
  readonly node: { readonly kind: "primitive"; readonly primitive: "string"; readonly meta: Readonly<Record<string, never>> };
  readonly index: () => WorkerSchema;
  readonly pii: () => WorkerSchema;
  readonly secret: () => WorkerSchema;
  readonly volatile: () => WorkerSchema;
  readonly noise: () => WorkerSchema;
  readonly doc: (text: string) => WorkerSchema;
  readonly optional: () => WorkerSchema;
  readonly nullable: () => WorkerSchema;
}

const workerSchema = (): WorkerSchema =>
  Object.freeze({
    node: Object.freeze({ kind: "primitive" as const, primitive: "string" as const, meta: Object.freeze({}) }),
    index: workerSchema,
    pii: workerSchema,
    secret: workerSchema,
    volatile: workerSchema,
    noise: workerSchema,
    doc: workerSchema,
    optional: workerSchema,
    nullable: workerSchema,
  });

export const s: Readonly<Record<string, () => WorkerSchema>> = Object.freeze({
  string: workerSchema,
  int: workerSchema,
  number: workerSchema,
  boolean: workerSchema,
  enum: workerSchema,
  literal: workerSchema,
  array: workerSchema,
  object: workerSchema,
  ref: workerSchema,
  ioReply: workerSchema,
  optional: workerSchema,
  nullable: workerSchema,
});

interface WorkerStateCfg {
  readonly upcasts: readonly UpcastStep[];
  readonly index: (fields: string | readonly string[]) => WorkerStateCfg;
  readonly upcast: (fromVer: number, schema: WorkerSchema, fn: HandlerFnT) => WorkerStateCfg;
}

interface WorkerMessageInput {
  readonly upcast?: HandlerFnT | undefined;
}

interface WorkerSubscribeInput {
  readonly handle: HandlerFnT;
}

interface WorkerCellState {
  readonly concurrency: CellConcurrency;
  readonly handlers: ReadonlyMap<string, HandlerFnT>;
  readonly subHandlers: ReadonlyMap<string, HandlerFnT>;
  readonly stateUpcasts: readonly UpcastStep[];
  readonly signalUpcasts: ReadonlyMap<string, readonly UpcastStep[]>;
}

const EMPTY_STATE: WorkerCellState = {
  concurrency: Object.freeze({ mode: "stateless" }),
  handlers: new Map(),
  subHandlers: new Map(),
  stateUpcasts: Object.freeze([]),
  signalUpcasts: new Map(),
};

const makeStateCfg = (upcasts: readonly UpcastStep[]): WorkerStateCfg =>
  Object.freeze({
    upcasts,
    index: () => makeStateCfg(upcasts),
    upcast: (fromVer: number, _schema: WorkerSchema, fn: HandlerFnT) =>
      makeStateCfg(Object.freeze([...upcasts, { fromVer, upcast: (v: JcsValue) => assertStrictJcs(Reflect.apply(fn, undefined, [v])) }])),
  });

interface WorkerUpcastStepResult {
  readonly fromVer: number;
  readonly upcast: UpcastStep["upcast"];
  readonly steps?: readonly UpcastStep[] | undefined;
}

const isUpcastStepResult = (v: object): v is WorkerUpcastStepResult =>
  "fromVer" in v && typeof v.fromVer === "number" && "upcast" in v && typeof v.upcast === "function";

const collectSignalUpcasts = (label: string, upcast: HandlerFnT): readonly UpcastStep[] => {
  const finalStep: object = Reflect.apply(upcast, undefined, [Object.freeze({ from: makeUpcastFrom([]) })]);
  if (!isUpcastStepResult(finalStep)) return fail(`invalid upcast builder result for ${label}`);
  return finalizeSteps(finalStep.steps ?? [{ fromVer: finalStep.fromVer, upcast: finalStep.upcast }], label);
};

const buildWorkerModule = (id: string, state: WorkerCellState): BuiltCellModule => {
  const stateUpcasts = finalizeSteps(state.stateUpcasts, "state");
  const allFromVers = [
    ...stateUpcasts.map((step) => step.fromVer),
    ...[...state.signalUpcasts.values()].flatMap((list) => list.map((step) => step.fromVer)),
  ];
  const schemaVer = allFromVers.length === 0 ? 1 : Math.max(...allFromVers) + 1;
  const manifest: CellManifest = Object.freeze({
    id,
    doc: "",
    schema_ver: schemaVer,
    concurrency: state.concurrency,
    retired: false,
    indexes: Object.freeze([]),
    state_schema: null,
    required_rights: Object.freeze([]),
    limits: Object.freeze({}),
    messages: Object.freeze({}),
    subscribes: Object.freeze({}),
  });
  return Object.freeze({
    manifest,
    handle: buildHandle(manifest, new Map([...state.handlers, ...state.subHandlers]), sha256HexAdapter, () => {
      let seq = 0;
      const logs: string[] = [];
      return {
        nextSeq: () => seq++,
        log: (message: string) => void logs.push(message),
        readLogs: () => Object.freeze([...logs]),
      };
    }),
    fixtures: Object.freeze([]),
    upcastState: (fromVer: number, value: JcsValue) => runUpcastChain(stateUpcasts, schemaVer, fromVer, value),
    upcastSignal: (message: string, fromVer: number, value: JcsValue) =>
      runUpcastChain(state.signalUpcasts.get(message) ?? [], schemaVer, fromVer, value),
  });
};

interface WorkerBuilder {
  readonly doc: (text: string) => WorkerBuilder;
  readonly summary: (text: string) => WorkerBuilder;
  readonly supersedes: (cellId: string) => WorkerBuilder;
  readonly retired: () => WorkerBuilder;
  readonly limits: (limits: object) => WorkerBuilder;
  readonly rights: (rights: readonly string[]) => WorkerBuilder;
  readonly partitioned: (partitionBy: string) => WorkerBuilder;
  readonly stateless: () => WorkerBuilder;
  readonly singleton: () => WorkerBuilder;
  readonly state: (schema: WorkerSchema, configure?: HandlerFnT) => WorkerBuilder;
  readonly prefetch: (views: object) => WorkerBuilder;
  readonly messages: (msgs: Readonly<Record<string, WorkerMessageInput>>) => WorkerBuilder;
  readonly handlers: (handlers: Readonly<Record<string, HandlerFnT>>) => WorkerBuilder;
  readonly subscribes: (subs: Readonly<Record<string, WorkerSubscribeInput>>) => WorkerBuilder;
  readonly fixtures: (fn: HandlerFnT) => WorkerBuilder;
  readonly build: () => BuiltCellModule;
}

const makeBuilder = (id: string, state: WorkerCellState): WorkerBuilder => {
  const next = (patch: Partial<WorkerCellState>): WorkerBuilder => makeBuilder(id, { ...state, ...patch });
  const same = (): WorkerBuilder => makeBuilder(id, state);
  return Object.freeze({
    doc: same,
    summary: same,
    supersedes: same,
    retired: same,
    limits: same,
    rights: same,
    partitioned: (partitionBy: string) => next({ concurrency: Object.freeze({ mode: "partitioned", partition_by: partitionBy }) }),
    stateless: () => next({ concurrency: Object.freeze({ mode: "stateless" }) }),
    singleton: () => next({ concurrency: Object.freeze({ mode: "singleton" }) }),
    state: (_schema: WorkerSchema, configure?: HandlerFnT) => {
      const cfg = makeStateCfg(state.stateUpcasts);
      const returned: object | undefined = configure !== undefined ? Reflect.apply(configure, undefined, [cfg]) : cfg;
      const collected = returned !== undefined && "upcasts" in returned && Array.isArray(returned.upcasts) ? returned.upcasts : cfg.upcasts;
      return next({ stateUpcasts: collected });
    },
    prefetch: same,
    messages: (msgs: Readonly<Record<string, WorkerMessageInput>>) => {
      const signalUpcasts = new Map<string, readonly UpcastStep[]>();
      for (const [name, spec] of Object.entries(msgs)) {
        if (spec.upcast !== undefined) signalUpcasts.set(name, collectSignalUpcasts(`${id}.${name}`, spec.upcast));
      }
      return next({ signalUpcasts });
    },
    handlers: (handlers: Readonly<Record<string, HandlerFnT>>) => next({ handlers: new Map(Object.entries(handlers)) }),
    subscribes: (subs: Readonly<Record<string, WorkerSubscribeInput>>) =>
      next({ subHandlers: new Map(Object.entries(subs).map(([topic, spec]) => [topic, spec.handle] as const)) }),
    fixtures: same,
    build: () => buildWorkerModule(id, state),
  });
};

export const int = (value: number): number => value;

export const cell = (id: string): WorkerBuilder => makeBuilder(id, EMPTY_STATE);

export const resource = (id: string): never => fail(`resource ${id} not available in worker bundle`);

export const scenario = (id: string): never => fail(`scenario ${id} not available in worker bundle`);

export function runSerializedTurn(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawInput: string): string {
  const parsed = parseJcsTrusted(rawInput);
  const result = mode === "upcast" ? executeWorkerUpcastCore(cellModule, parsed) : executeWorkerTurnCore(cellModule, parsed);
  return canonicalizeJcs(result);
}

export async function runWorkerProcess(cellModule: BuiltCellModule, mode: "turn" | "upcast", rawStdin: string): Promise<number> {
  await writeStdoutLineAdapter(runSerializedTurn(cellModule, mode, rawStdin));
  return 0;
}

export async function runWorkerEntrypoint(cellModule: BuiltCellModule): Promise<number> {
  const rawStdin = await readStdinTextAdapter();
  return runWorkerProcess(cellModule, readWorkerModeArgAdapter(), rawStdin);
}
