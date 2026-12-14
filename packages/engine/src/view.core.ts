import {
  type JcsObject,
  type RegistryViewEntry,
  UnimplementedError,
  type ViewDefinition,
  type ViewEnvelope,
  type ViewPagination,
} from "@capcli/protocol";

export function buildViewDefinitionCore(_viewId: string, _sql: string, _entry: RegistryViewEntry): ViewDefinition {
  throw new UnimplementedError("view.buildDefinition");
}

export function bindViewScopeParamsCore(_sqlParams: JcsObject, _scopeKey: string, _optionalParams: readonly string[]): JcsObject {
  throw new UnimplementedError("view.bindScopeParams");
}

export function buildViewPaginationCore(
  _rows: readonly JcsObject[],
  _limit: number,
  _keyCol: string,
): { readonly items: readonly JcsObject[]; readonly pagination: ViewPagination } {
  throw new UnimplementedError("view.buildPagination");
}

export function computeViewResultHashCore(
  _items: readonly JcsObject[],
  _pagination: ViewPagination,
  _volatileCols: readonly string[],
): string {
  throw new UnimplementedError("view.computeResultHash");
}

export function assembleViewEnvelopeCore(
  _def: ViewDefinition,
  _items: readonly JcsObject[],
  _pagination: ViewPagination,
  _resultSha256: string,
  _readEpoch: number,
  _staleSnapshot: boolean,
): ViewEnvelope {
  throw new UnimplementedError("view.assembleEnvelope");
}
