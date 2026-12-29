import {
  CapcliDomainError,
  type ChangefeedBundleChangedEntry,
  type ChangefeedEntry,
  type ChangefeedRowEntry,
  DiagCode,
  type JcsObject,
  type JcsValue,
  type JournalOutcome,
  type QueryRouteResult,
  type SchemaMetaMap,
  type ServerHealth,
  createCapcliError,
  fromEntries,
  isJcsObject,
  matchesMetaTagsCore,
  objectEntries,
  optBool,
  optEnum,
  optInt,
  optStr,
  optStrArr,
  reqStr,
  toJcsValue,
  validateSchemaNode,
} from "@capcli/protocol";
import { handleIpcFrame } from "@capcli/wire";
import type {
  ExtensionHarness,
  ExtensionRunner,
  ExtensionSpec,
  HarnessQueryOptions,
  MemoryTransportOptions,
  MemoryWireTransport,
  PushBundleChangedInput,
  PushRowInput,
  RegistrationRecord,
  TestExtensionOptions,
} from "./ext.types.js";
import { runExtension } from "./runner.wire.js";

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

const metaTagsOf = (value: JcsValue | undefined): SchemaMetaMap | undefined => {
  if (value === undefined) return undefined;
  if (!isJcsObject(value))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "meta_tags must be an object", culprit: "caller" });
  const entries: (readonly [string, string | number | boolean])[] = [];
  for (const [key, item] of objectEntries(value)) {
    if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean")
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `meta_tags.${key} must be a string, number, or boolean`,
        culprit: "caller",
      });
    entries.push([key, item]);
  }
  return fromEntries(entries);
};

interface LogFilter {
  readonly cellTypes: readonly string[] | undefined;
  readonly scopeKeys: readonly string[] | undefined;
  readonly metaTags: SchemaMetaMap | undefined;
}

const logFilterOf = (params: JcsObject): LogFilter => ({
  cellTypes: optStrArr(params, "cell_types"),
  scopeKeys: optStrArr(params, "scope_keys"),
  metaTags: metaTagsOf(params["meta_tags"]),
});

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
  let manualSleep = options.manualSleep ?? false;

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

  const snapshotResult = (params: JcsObject): JcsValue => {
    snapshotCallCount += 1;
    const mode = optEnum(params, "mode", ["state", "history"]) ?? "state";
    const filter = logFilterOf(params);
    const source: readonly ChangefeedRowEntry[] =
      mode === "history"
        ? journal.flatMap((item) => (item.entry.kind === "row" ? [item.entry] : []))
        : [...stateRows.values()].map((entry) => ({ ...entry, commit_seq: seq, seq }));
    const entries = source.filter((entry) => entryMatchesLogFilter(entry, filter));
    return toJcsValue({ entries, snapshot_commit_seq: seq, bundle_sha: bundleSha });
  };

  const tailResult = (params: JcsObject): JcsValue => {
    tailCallCount += 1;
    const afterSeq = optInt(params, "after_seq", { min: 0 }) ?? 0;
    const limit = optInt(params, "limit", { min: 1 }) ?? 100;
    if (afterSeq > 0 && ((minRetainedSeq !== null && afterSeq < minRetainedSeq - 1) || afterSeq > seq)) {
      throw createCapcliError({
        code: DiagCode.E_CURSOR_EXPIRED,
        remedy: `log cursor after_seq=${afterSeq} expired (retained from ${minRetainedSeq ?? "none"}, high_water=${seq}); re-bootstrap via log.snapshot`,
        culprit: "engine",
      });
    }
    const filter = logFilterOf(params);
    const outcomes = optStrArr(params, "outcomes");
    const matching = journal.filter((item) => {
      if (item.entry.commit_seq <= afterSeq) return false;
      if (item.entry.kind === "bundle_changed") return true;
      return (outcomes === undefined || outcomes.includes(item.outcome)) && entryMatchesLogFilter(item.entry, filter);
    });
    const entries = matching.slice(0, limit).map((item) => item.entry);
    const exhausted = matching.length <= limit;
    const last = entries[entries.length - 1];
    return toJcsValue({
      entries,
      high_water_commit_seq: exhausted || last === undefined ? seq : last.commit_seq,
    });
  };

  const dispatch = async (method: string, params: JcsObject): Promise<JcsValue> => {
    methodLog.push(method);
    if (method === "server.register") {
      const healthRaw = params["health"];
      const views = optStrArr(params, "views");
      const record: RegistrationRecord = {
        id: reqStr(params, "id"),
        kind: reqStr(params, "kind"),
        ...(views !== undefined ? { views } : {}),
        ...(isJcsObject(healthRaw) ? { health: healthOf(healthRaw) } : {}),
      };
      registrationLog.push(record);
      return toJcsValue({ registered: true, commit_seq: seq });
    }
    if (method === "log.snapshot") {
      if (snapshotGate !== null) {
        const gate = snapshotGate;
        snapshotGate = null;
        await gate;
      }
      return snapshotResult(params);
    }
    if (method === "log.tail") return tailResult(params);
    if (method === "health") return toJcsValue({ ok: true, high_water_commit_seq: seq });
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `memory transport does not serve ${method}`,
      culprit: "caller",
    });
  };

  const transport: MemoryWireTransport = {
    request: (frame: Uint8Array): Promise<Uint8Array> => handleIpcFrame(frame, (request) => dispatch(request.method, request.params)),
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
    clearQuarantine: async (): Promise<void> => {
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

const healthOf = (raw: JcsObject): ServerHealth => {
  const id = optStr(raw, "id");
  const lag = optInt(raw, "lag_commit_seq", { min: 0 });
  const quarantined = optInt(raw, "quarantined_count", { min: 0 });
  const degraded = optBool(raw, "degraded");
  const rebuilding = optBool(raw, "rebuilding");
  return {
    ...(id !== undefined ? { id } : {}),
    ok: optBool(raw, "ok") ?? false,
    high_water_commit_seq: optInt(raw, "high_water_commit_seq", { min: 0 }) ?? 0,
    ...(lag !== undefined ? { lag_commit_seq: lag } : {}),
    ...(quarantined !== undefined ? { quarantined_count: quarantined } : {}),
    ...(degraded !== undefined ? { degraded } : {}),
    ...(rebuilding !== undefined ? { rebuilding } : {}),
  };
};

export async function testExtension(spec: ExtensionSpec<string, unknown>, options: TestExtensionOptions = {}): Promise<ExtensionHarness> {
  const transport = options.transport ?? createMemoryWireTransport({ manualSleep: options.manualSleep });
  const poisonSeqs = new Set<number>();
  let checkpoints = 0;
  const wrapped: ExtensionSpec<string, unknown> = {
    ...spec,
    lifecycle: {
      ...spec.lifecycle,
      onBatch: async (arg) => {
        for (const entry of arg.entries) {
          if (poisonSeqs.has(entry.commit_seq))
            throw createCapcliError({
              code: DiagCode.E_IO_UPSTREAM,
              remedy: `poison entry at commit_seq ${entry.commit_seq}`,
              culprit: "engine",
            });
        }
        await spec.lifecycle.onBatch(arg);
      },
      ...(spec.lifecycle.onCheckpoint !== undefined
        ? {
            onCheckpoint: async (arg: Parameters<NonNullable<typeof spec.lifecycle.onCheckpoint>>[0]): Promise<void> => {
              checkpoints += 1;
              await spec.lifecycle.onCheckpoint?.(arg);
            },
          }
        : {}),
    },
  };
  const startRunner = (): Promise<ExtensionRunner> =>
    runExtension(wrapped, {
      transport,
      autoPoll: options.autoPoll ?? false,
      ...(options.heartbeatEveryPolls !== undefined ? { heartbeatEveryPolls: options.heartbeatEveryPolls } : {}),
      now: options.now ?? ((): number => 0),
      clearQuarantine: transport.clearQuarantine,
    });
  let runner = await startRunner();

  const viewDefOf = (view: string) => (spec.kind === "view" ? spec.views[view] : undefined);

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
      const partitionKey = input.row.partition_key ?? "flip-key";
      transport.pushRows([{ ...input.row, partition_key: partitionKey, taint: "clean" }]);
      await runner.catchUp();
      const before = await query(input.view, input.params);
      assertHarness(
        before.items.some((item) => Object.values(item).includes(partitionKey)),
        `view ${spec.id}.${input.view} did not contain clean row ${partitionKey} before taint flip`,
      );
      transport.pushRows([
        {
          ...input.row,
          partition_key: partitionKey,
          taint: "untrusted",
          post_state: input.untrustedState ?? input.row.post_state ?? {},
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
        !after.items.some((item) => Object.values(item).includes(partitionKey)),
        `view ${spec.id}.${input.view} still contains ${partitionKey} after clean to untrusted flip`,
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
