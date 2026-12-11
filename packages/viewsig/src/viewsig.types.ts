export interface DyffrViewSig {
  readonly fieldsSig: string;
  readonly cutKey?: string | undefined;
}

export type DyffrTokenKind = "baseline" | "view" | "delta";

export interface DyffrParsedToken {
  readonly raw: string;
  readonly kind: DyffrTokenKind;
  readonly scope?: string | undefined;
  readonly state?: string | undefined;
  readonly cas?: string | undefined;
  readonly viewSig?: DyffrViewSig | undefined;
}

export interface DyffrFieldsRegistry {
  readonly viewId: string;
  readonly fields: readonly string[];
  readonly encodeFields: (fields: readonly string[]) => string;
  readonly decodeFields: (fieldsSig: string) => readonly string[] | undefined;
}

export interface DyffrVisibilityOptions {
  readonly targetKey: string;
  readonly fieldsRegistry: DyffrFieldsRegistry;
  readonly requestedFields?: readonly string[] | undefined;
}
