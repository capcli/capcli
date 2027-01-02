import {
  CapcliDomainError,
  type ChangefeedBundleChangedEntry,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type IpcRequestMap,
  type IpcResponseMap,
  type JcsObject,
  type JcsValue,
  type JournalOutcome,
  type LogSnapshotRequest,
  type LogTailRequest,
  type QueryRouteResult,
  type RepairResponse,
  type SchemaMetaMap,
  type ServerHealth,
  type ServerRegisterRequest,
  type WireTransport,
  createCapcliError,
  isJcsObject,
  matchesMetaTagsCore,
  validateSchemaNode,
} from "@capcli/protocol";
import { type CursorState, createIpcServerRouter } from "@capcli/wire";
import type { ExtensionRunner, ExtensionSpec, QueryCtx, StepResult } from "./ext.types.js";
import { runExtension } from "./runner.wire.js";

export type PushRowInput = Partial<
  Pick<
    ChangefeedRowEntry,
    "cell_type" | "partition_key" | "scope_key" | "taint" | "deleted_at" | "ctx_ts" | "post_state" | "meta" | "schema_ver" | "state_epoch"
  >
> & { readonly outcome?: JournalOutcome | undefined };

export type PushBundleChangedInput = Pick<ChangefeedBundleChangedEntry, "to_sha"> &
  Partial<Pick<ChangefeedBundleChangedEntry, "from_sha" | "direction" | "schema_hash">>;

export type RegistrationRecord = Omit<ServerRegisterRequest, "kind"> & { readonly kind: string };

export interface JournalPushControls {
  readonly pushRows: (rows: readonly PushRowInput[]) => number;
  readonly pushBundleChanged: (change: PushBundleChangedInput) => number;
  readonly expireCursorBefore: (seq: number) => void;
  readonly pushPoison: (row?: PushRowInput) => number;
}

export interface MemoryWireTransport extends WireTransport, JournalPushControls {
  readonly commitSeq: () => number;
  readonly cursorText: () => string | null;
  readonly seedCursor: (text: string | null) => void;
  readonly quarantineLines: () => readonly string[];
  readonly clear_quarantine: () => Promise<void>;
  readonly registrations: () => readonly RegistrationRecord[];
  readonly requestMethods: () => readonly string[];
  readonly serveCount: () => number;
  readonly sleepCalls: () => readonly number[];
  readonly releaseSleepers: () => void;
  readonly gateSnapshot: () => () => void;
  readonly snapshotCalls: () => number;
  readonly tailCalls: () => number;
}

export interface HarnessQueryOptions extends Pick<QueryCtx, "cursor" | "max_taint" | "min_commit_seq"> {
  readonly scope_key?: string | undefined;
  readonly limit?: number | undefined;
}

export interface MemoryTransportOptions {
  readonly manual_sleep?: boolean | undefined;
}

export interface TestExtensionOptions {
  readonly transport?: MemoryWireTransport | undefined;
  readonly manual_sleep?: boolean | undefined;
  readonly auto_poll?: boolean | undefined;
  readonly heartbeat_every_polls?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface ExtensionHarness extends JournalPushControls {
  readonly transport: MemoryWireTransport;
  readonly runner: () => ExtensionRunner;
  readonly step: () => Promise<StepResult>;
  readonly catchUp: () => Promise<StepResult>;
  readonly query: (view: string, params: JcsObject, opts?: HarnessQueryOptions) => Promise<QueryRouteResult>;
  readonly health: () => ServerHealth;
  readonly cursor: () => CursorState;
  readonly checkpointCount: () => number;
  readonly assertNoCrossScopeLeak: (view: string, params: JcsObject, scopeA: string, scopeB: string) => Promise<void>;
  readonly assertTaintWall: (view: string, params: JcsObject, opts?: HarnessQueryOptions) => Promise<void>;
  readonly assertCleanOnlyEvictsOnTaintFlip: (input: {
    readonly view: string;
    readonly params: JcsObject;
    readonly row: PushRowInput;
    readonly untrusted_state?: JcsValue | null | undefined;
  }) => Promise<void>;
  readonly assertCheckpointFired: (min?: number) => void;
  readonly assertQuarantined: (min?: number) => void;
  readonly repair: (opts?: { readonly drop_poison?: boolean | undefined }) => Promise<RepairResponse>;
  readonly simulateCrashAndRebuild: () => Promise<ExtensionRunner>;
  readonly stop: () => Promise<void>;
}

interface JournalItem {
  readonly entry: ChangefeedEntry;
  readonly outcome: JournalOutcome;
}

const assertHarness = (condition: boolean, message: string): void => {
  if (!condition)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `ext-sdk harness assertion failed: ${message}`,
      culprit: "caller",
    });
};

interface LogFilter {
  readonly cellTypes: readonly string[] | undefined;
  readonly scopeKeys: readonly string[] | undefined;
  readonly metaTags: SchemaMetaMap | undefined;
}

const logFilterOf = (req: LogSnapshotRequest | LogTailRequest): LogFilter => ({
  cellTypes: req.cell_types,
  scopeKeys: req.scope_keys,
  metaTags: req.meta_tags,
});

type HarnessMethod = "server.register" | "log.snapshot" | "log.tail" | "health";

type HarnessHandlers = {
  readonly [M in HarnessMethod]: (req: IpcRequestMap[M]) => Promise<IpcResponseMap[M]>;
};

const entryMatchesLogFilter = (entry: ChangefeedRowEntry, filter: LogFilter): boolean =>
  (filter.cellTypes === undefined || filter.cellTypes.includes(entry.cell_type)) &&
  (filter.scopeKeys === undefined || filter.scopeKeys.includes(entry.scope_key)) &&
  matchesMetaTagsCore(entry.meta, filter.metaTags);

export function createMemoryWireTransport(options: MemoryTransportOptions = {}): MemoryWireTransport {
  let seq = 0;
  let bundleSha: string | null = null;
  let minRetainedSeq: number | null = null;
  let cursorTextValue: string | null = null;
  let quarantineText = "";
  let serveHandler: ((frame: Uint8Array) => Promise<Uint8Array>) | null = null;
  let serveCalls = 0;
  let snapshotCallCount = 0;
  let tailCallCount = 0;
  let snapshotGate: Promise<void> | null = null;
  const journal: JournalItem[] = [];
  const stateRows = new Map<string, ChangefeedRowEntry>();
  const registrationLog: RegistrationRecord[] = [];
  const methodLog: string[] = [];
  const sleepLog: number[] = [];
  const sleepers: (() => void)[] = [];
  let manualSleep = options.manual_sleep ?? false;

  const postStateOf = (row: PushRowInput): JcsValue | null => {
    if (row.deleted_at !== undefined && row.deleted_at !== null) return null;
    return row.post_state ?? {};
  };

  const rowEntryOf = (row: PushRowInput, rowSeq: number): ChangefeedRowEntry => ({
    kind: "row",
    commit_seq: rowSeq,
    seq: rowSeq,
    state_epoch: row.state_epoch ?? 1,
    schema_ver: row.schema_ver ?? 1,
    cell_type: row.cell_type ?? "cell",
    partition_key: row.partition_key ?? `k${rowSeq}`,
    scope_key: row.scope_key ?? "default",
    taint: row.taint ?? "clean",
    deleted_at: row.deleted_at ?? null,
    ctx_ts: row.ctx_ts ?? rowSeq,
    post_state: postStateOf(row),
    ...(row.meta !== undefined ? { meta: row.meta } : {}),
  });

  const pushRows = (rows: readonly PushRowInput[]): number => {
    for (const row of rows) {
      seq += 1;
      const entry = rowEntryOf(row, seq);
      journal.push({ entry, outcome: row.outcome ?? "committed" });
      stateRows.set(`${entry.cell_type}\u0000${entry.scope_key}\u0000${entry.partition_key}`, entry);
    }
    return seq;
  };

  const pushBundleChanged = (change: PushBundleChangedInput): number => {
    seq += 1;
    const entry: ChangefeedBundleChangedEntry = {
      kind: "bundle_changed",
      commit_seq: seq,
      from_sha: change.from_sha ?? bundleSha,
      to_sha: change.to_sha,
      direction: change.direction ?? "forward",
      schema_hash: change.schema_hash ?? change.to_sha,
    };
    bundleSha = change.to_sha;
    journal.push({ entry, outcome: "committed" });
    return seq;
  };

  const handlers: HarnessHandlers = {
    "server.register": async (req) => {
      const record: RegistrationRecord = { ...req };
      registrationLog.push(record);
      return { registered: true, commit_seq: seq };
    },
    "log.snapshot": async (req) => {
      if (snapshotGate !== null) {
        const gate = snapshotGate;
        snapshotGate = null;
        await gate;
      }
      snapshotCallCount += 1;
      const filter = logFilterOf(req);
      const source: readonly ChangefeedRowEntry[] =
        req.mode === "history"
          ? journal.flatMap((item) => (item.entry.kind === "row" ? [item.entry] : []))
          : [...stateRows.values()].map((entry) => ({ ...entry, commit_seq: seq, seq }));
      const entries = source.filter((entry) => entryMatchesLogFilter(entry, filter));
      return { entries, snapshot_commit_seq: seq, bundle_sha: bundleSha };
    },
    "log.tail": async (req) => {
      tailCallCount += 1;
      if (req.after_seq > 0 && ((minRetainedSeq !== null && req.after_seq < minRetainedSeq - 1) || req.after_seq > seq)) {
        throw createCapcliError({
          code: DiagCode.E_CURSOR_EXPIRED,
          remedy: `log cursor after_seq=${req.after_seq} expired (retained from ${minRetainedSeq ?? "none"}, high_water=${seq}); re-bootstrap via log.snapshot`,
          culprit: "engine",
        });
      }
      const filter = logFilterOf(req);
      const matching = journal.filter((item) => {
        if (item.entry.commit_seq <= req.after_seq) return false;
        if (item.entry.kind === "bundle_changed") return true;
        return (req.outcomes === undefined || req.outcomes.includes(item.outcome)) && entryMatchesLogFilter(item.entry, filter);
      });
      const entries = matching.slice(0, req.limit).map((item) => item.entry);
      const exhausted = matching.length <= req.limit;
      const last = entries[entries.length - 1];
      return {
        entries,
        high_water_commit_seq: exhausted || last === undefined ? seq : last.commit_seq,
      };
    },
    health: async () => ({
      status: "up",
      ok: true,
      high_water_commit_seq: seq,
      lag_commit_seq: 0,
      quarantined_count: 0,
      degraded: false,
      rebuilding: false,
    }),
  };

  const router = createIpcServerRouter(handlers, {
    server_label: "memory transport",
    authorize: (ctx) => {
      methodLog.push(ctx.method);
    },
  });

  const transport: MemoryWireTransport = {
    request: (frame: Uint8Array): Promise<Uint8Array> => router.handleFrame(frame),
    serve: async (handler: (frame: Uint8Array) => Promise<Uint8Array>) => {
      serveCalls += 1;
      serveHandler = handler;
      return {
        stop: async (): Promise<void> => {
          if (serveHandler === handler) serveHandler = null;
        },
      };
    },
    loadCursor: async (): Promise<string | null> => cursorTextValue,
    saveCursorAtomic: async (text: string): Promise<void> => {
      cursorTextValue = text;
    },
    appendQuarantine: async (line: string): Promise<void> => {
      quarantineText += line.endsWith("\n") ? line : `${line}\n`;
    },
    countQuarantine: async (): Promise<number> => quarantineText.split("\n").filter((line) => line.trim().length > 0).length,
    sleep: (ms: number): Promise<void> => {
      sleepLog.push(ms);
      if (!manualSleep) return Promise.resolve();
      return new Promise<void>((resolvePromise) => {
        sleepers.push(resolvePromise);
      });
    },
    pushRows,
    pushBundleChanged,
    expireCursorBefore: (beforeSeq: number): void => {
      minRetainedSeq = beforeSeq;
    },
    pushPoison: (row: PushRowInput = {}): number =>
      pushRows([{ ...row, post_state: { __poison: true, ...(isJcsObject(row.post_state) ? row.post_state : {}) } }]),
    commitSeq: (): number => seq,
    cursorText: (): string | null => cursorTextValue,
    seedCursor: (text: string | null): void => {
      cursorTextValue = text;
    },
    quarantineLines: (): readonly string[] => quarantineText.split("\n").filter((line) => line.trim().length > 0),
    clear_quarantine: async (): Promise<void> => {
      quarantineText = "";
    },
    registrations: (): readonly RegistrationRecord[] => [...registrationLog],
    requestMethods: (): readonly string[] => [...methodLog],
    serveCount: (): number => serveCalls,
    sleepCalls: (): readonly number[] => [...sleepLog],
    releaseSleepers: (): void => {
      manualSleep = false;
      const pending = sleepers.splice(0, sleepers.length);
      for (const release of pending) release();
    },
    gateSnapshot: (): (() => void) => {
      let release: () => void = () => undefined;
      [snapshotGate] = [
        new Promise<void>((resolvePromise) => {
          release = resolvePromise;
        }),
      ];
      return release;
    },
    snapshotCalls: (): number => snapshotCallCount,
    tailCalls: (): number => tailCallCount,
  };
  return Object.freeze(transport);
}

export async function testExtension(spec: ExtensionSpec<string, unknown>, options: TestExtensionOptions = {}): Promise<ExtensionHarness> {
  const transport = options.transport ?? createMemoryWireTransport({ manual_sleep: options.manual_sleep });
  const poisonSeqs = new Set<number>();
  let checkpoints = 0;
  const wrapped: ExtensionSpec<string, unknown> = {
    ...spec,
    lifecycle: {
      ...spec.lifecycle,
      on_batch: async (arg) => {
        for (const entry of arg.entries) {
          if (poisonSeqs.has(entry.commit_seq))
            throw createCapcliError({
              code: DiagCode.E_IO_UPSTREAM,
              remedy: `poison entry at commit_seq ${entry.commit_seq}`,
              culprit: "engine",
            });
        }
        await spec.lifecycle.on_batch(arg);
      },
      ...(spec.lifecycle.on_checkpoint !== undefined
        ? {
            on_checkpoint: async (arg: Parameters<NonNullable<typeof spec.lifecycle.on_checkpoint>>[0]): Promise<void> => {
              checkpoints += 1;
              await spec.lifecycle.on_checkpoint?.(arg);
            },
          }
        : {}),
    },
  };
  const startRunner = (): Promise<ExtensionRunner> =>
    runExtension(wrapped, {
      transport,
      auto_poll: options.auto_poll ?? false,
      ...(options.heartbeat_every_polls !== undefined ? { heartbeat_every_polls: options.heartbeat_every_polls } : {}),
      now: options.now ?? ((): number => 0),
      clear_quarantine: transport.clear_quarantine,
    });
  let runner = await startRunner();

  const viewDefOf = (view: string) => (spec.kind === "view" && Object.hasOwn(spec.views, view) ? spec.views[view] : undefined);

  const assertSchemaValid = (schema: Parameters<typeof validateSchemaNode>[0], value: JcsValue, label: string): void => {
    const errs = validateSchemaNode(schema, value);
    assertHarness(errs.length === 0, `${label} invalid: ${errs.join("; ")}`);
  };

  const assertQueryParams = (view: string, params: JcsObject): void => {
    const def = viewDefOf(view);
    if (def !== undefined) assertSchemaValid(def.params, params, `query ${spec.id}.${view} params`);
  };

  const assertQueryRows = (view: string, result: QueryRouteResult): void => {
    assertHarness(!("result_sha256" in result) && !("view_sha256" in result), `query ${spec.id}.${view} must not return result/view sha`);
    const def = viewDefOf(view);
    if (def === undefined) return;
    for (const [index, item] of result.items.entries()) assertSchemaValid(def.row, item, `query ${spec.id}.${view} row ${index}`);
  };

  const query = async (view: string, params: JcsObject, opts: HarnessQueryOptions = {}): Promise<QueryRouteResult> => {
    assertQueryParams(view, params);
    const result = await runner.query({
      provider: spec.id,
      view,
      scope_key: opts.scope_key ?? spec.source.scopes[0] ?? "default",
      params,
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
      ...(opts.max_taint !== undefined ? { max_taint: opts.max_taint } : {}),
      ...(opts.min_commit_seq !== undefined ? { min_commit_seq: opts.min_commit_seq } : {}),
    });
    assertQueryRows(view, result);
    return result;
  };

  const assertTaintRejected = (err: unknown, message: string): void => {
    const code = err instanceof CapcliDomainError ? err.diagnostic.code : undefined;
    assertHarness(code === DiagCode.E_TAINT_REJECTED, message);
  };

  const harness: ExtensionHarness = {
    transport,
    runner: (): ExtensionRunner => runner,
    pushRows: (rows) => transport.pushRows(rows),
    pushBundleChanged: (change) => transport.pushBundleChanged(change),
    expireCursorBefore: (beforeSeq) => transport.expireCursorBefore(beforeSeq),
    pushPoison: (row: PushRowInput = {}): number => {
      const poisonSeq = transport.pushRows([row]);
      poisonSeqs.add(poisonSeq);
      return poisonSeq;
    },
    step: () => runner.step(),
    catchUp: () => runner.catchUp(),
    query,
    health: () => runner.health(),
    cursor: () => runner.cursor(),
    checkpointCount: (): number => checkpoints,
    assertNoCrossScopeLeak: async (view, params, scopeA, scopeB): Promise<void> => {
      const a = await query(view, params, { scope_key: scopeA });
      const b = await query(view, params, { scope_key: scopeB });
      const bKeys = new Set(b.items.map((item) => JSON.stringify(item)));
      const leaked = a.items.filter((item) => bKeys.has(JSON.stringify(item)));
      assertHarness(
        leaked.length === 0,
        `view ${spec.id}.${view} leaked ${leaked.length} identical rows across scopes ${scopeA}/${scopeB}`,
      );
    },
    assertTaintWall: async (view, params, opts = {}): Promise<void> => {
      try {
        const result = await query(view, params, { ...opts, max_taint: "clean" });
        assertHarness(result.taint === "clean", `view ${spec.id}.${view} returned untrusted taint above max_taint clean`);
      } catch (err) {
        assertTaintRejected(err, `view ${spec.id}.${view} taint wall failed with ${String(err)}`);
      }
    },
    assertCleanOnlyEvictsOnTaintFlip: async (input): Promise<void> => {
      const partition_key = input.row.partition_key ?? "flip-key";
      transport.pushRows([{ ...input.row, partition_key: partition_key, taint: "clean" }]);
      await runner.catchUp();
      const before = await query(input.view, input.params);
      assertHarness(
        before.items.some((item) => Object.values(item).includes(partition_key)),
        `view ${spec.id}.${input.view} did not contain clean row ${partition_key} before taint flip`,
      );
      transport.pushRows([
        {
          ...input.row,
          partition_key: partition_key,
          taint: "untrusted",
          post_state: input.untrusted_state ?? input.row.post_state ?? {},
        },
      ]);
      await runner.catchUp();
      let after: QueryRouteResult | null = null;
      try {
        after = await query(input.view, input.params);
      } catch (err) {
        assertTaintRejected(err, `taint flip query failed with ${String(err)}`);
        return;
      }
      assertHarness(
        !after.items.some((item) => Object.values(item).includes(partition_key)),
        `view ${spec.id}.${input.view} still contains ${partition_key} after clean to untrusted flip`,
      );
    },
    assertCheckpointFired: (min = 1): void => {
      assertHarness(checkpoints >= min, `expected at least ${min} checkpoint(s), saw ${checkpoints}`);
    },
    assertQuarantined: (min = 1): void => {
      assertHarness(
        runner.health().quarantined_count !== undefined && (runner.health().quarantined_count ?? 0) >= min,
        `expected at least ${min} quarantined, saw ${runner.health().quarantined_count ?? 0}`,
      );
      assertHarness(
        transport.quarantineLines().length >= min,
        `expected at least ${min} quarantine line(s), saw ${transport.quarantineLines().length}`,
      );
    },
    repair: (opts) => runner.repair(opts),
    simulateCrashAndRebuild: async (): Promise<ExtensionRunner> => {
      runner = await startRunner();
      if (spec.kind === "view") await runner.repair();
      return runner;
    },
    stop: () => runner.stop(),
  };
  return Object.freeze(harness);
}
