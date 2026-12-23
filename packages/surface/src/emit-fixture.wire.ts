import {
  CapcliDomainError,
  DiagCode,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryJson,
  createCapcliError,
  fromEntries,
  isJcsObject,
  objectEntries,
  parseCellRef,
  parseSignalTarget,
  resolveCellPartitionKey,
} from "@capcli/protocol";

export interface ResolvedFixtureTarget {
  readonly effectiveTarget: string;
  readonly cellId: string;
  readonly cellEntry: RegistryCellEntry;
  readonly fixture: RegistryFixtureEntry;
}

export function resolveFixtureTarget(registry: RegistryJson, rawTarget: string, fixtureName: string): ResolvedFixtureTarget {
  let cellId: string;
  let msgHint: string;
  let explicitKey: string | undefined;
  try {
    const parsed = parseSignalTarget(rawTarget);
    if (parsed.kind !== "cell")
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid fixture target ${rawTarget}` });
    cellId = parsed.cellId;
    msgHint = parsed.msgName;
    explicitKey = parsed.partitionKey;
  } catch (err) {
    if (!(err instanceof CapcliDomainError)) throw err;
    const ref = parseCellRef(rawTarget);
    cellId = ref.cellId;
    msgHint = "";
    explicitKey = ref.partitionKey;
  }
  const cellEntry = registry.cells[cellId];
  if (cellEntry === undefined) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown cell ${cellId}` });
  const fixture = cellEntry.fixtures.find((f) => f.name === fixtureName);
  if (fixture === undefined)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown fixture ${fixtureName} on ${cellId}` });
  if (msgHint.length > 0 && msgHint !== fixture.message) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `target message ${msgHint} mismatches fixture ${fixture.message}`,
    });
  }
  const partitionKey = resolveCellPartitionKey(cellEntry.concurrency, isJcsObject(fixture.payload) ? fixture.payload : {}, explicitKey);
  const effectiveTarget =
    partitionKey === "_stateless" || partitionKey === "_singleton"
      ? `${cellId}.${fixture.message}`
      : `${cellId}:${partitionKey}.${fixture.message}`;
  return { effectiveTarget, cellId, cellEntry, fixture };
}

export function fixtureViewIds(fixResolved: ResolvedFixtureTarget): Readonly<Record<string, string>> {
  const bindings = {
    ...(fixResolved.cellEntry.prefetch ?? {}),
    ...(fixResolved.cellEntry.messages[fixResolved.fixture.message]?.prefetch ?? {}),
  };
  return fromEntries(objectEntries(bindings).map(([slot, binding]) => [slot, binding.view_id]));
}
