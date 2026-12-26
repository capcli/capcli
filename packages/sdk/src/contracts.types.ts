/**
 * Module-augmentation contracts for a generated app surface.
 *
 * A workspace augments these interfaces (via a generated `contracts.d.ts`
 * declaring `declare module "@capcli/sdk"`) to give the cell DSL precise
 * message, state, topic, IO, and view maps. Unaugmented, each interface
 * carries only the `_unaugmented` marker and the builder falls back to
 * untyped maps. The marker is never a real key: resolution strips it.
 */
export interface CellMessages {
  readonly _unaugmented?: true | undefined;
}

export interface CellStates {
  readonly _unaugmented?: true | undefined;
}

export interface TopicMessages {
  readonly _unaugmented?: true | undefined;
}

export interface IoOperations {
  readonly _unaugmented?: true | undefined;
}

export interface Views {
  readonly _unaugmented?: true | undefined;
}

/** Polyglot provider views keyed `<provider>.<view>`; strictly disjoint from SQL `Views`, banned from prefetch. */
export interface ExternalViews {
  readonly _unaugmented?: true | undefined;
}
